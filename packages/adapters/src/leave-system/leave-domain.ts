import { createHash, randomUUID } from "node:crypto";
import type { HospitalAction, HospitalDoctor, LeaveEntry, LeaveRequest } from "@rakazo/contracts";
import {
  additionalLeaveReasonsSchema,
  checkLeaveDecisions,
  checkLeaveRequests,
  firstLeaveStart,
  hospitalActions,
  latestLeave,
  leaveDateRange,
  leaveDayPart,
  withinLeaveDeadline,
} from "@rakazo/contracts";
import { z } from "zod";
import { hospitalGuard as guard } from "../contact-list/hospital-access.js";
import type { HospitalState, HospitalStore } from "../contact-list/hospital-store.js";
import { doctorsForMonth } from "../contact-list/hospital-store.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function leaveReviewState(
  state: HospitalState,
  selected?: ReadonlySet<string>,
  includeProposals = false,
) {
  const checks = Object.fromEntries(
    checkLeaveDecisions(state.doctors, state.requests, state.settings, selected, state.months),
  );
  const targets = state.requests.filter((request) => !selected || selected.has(request.id));
  // A competing request can span the whole target month without starting or
  // ending in it. Rank once across the workspace, then return only visible rows.
  const proposalChecks = includeProposals
    ? Object.fromEntries(
        checkLeaveRequests(state.doctors, state.requests, state.settings, state.months),
      )
    : {};
  const rulesVersion = digest(state.settings);
  const reviewTokens = Object.fromEntries(
    targets.flatMap((request) => {
      const entry = latestLeave(request);
      if (entry?.status !== "pending") return [];
      return [
        [
          request.id,
          digest({
            id: request.id,
            version: entry.version,
            rulesVersion,
            warnings: checks[request.id] ?? [],
            doctor: state.doctors.find((doctor) => doctor.id === request.doctorId),
            proposal: entry,
          }),
        ],
      ];
    }),
  );
  return { checks, proposalChecks, rulesVersion, reviewTokens };
}
const receipt = z.object({
  payload: z.string(),
  requestId: z.string(),
  version: z.number().int().positive().optional(),
});
// Keep optional tags apart from the legacy strict request schema. An older API
// instance can still read or write requests during a rollout without losing tags.
const leaveReasonsKey = "leave-additional-reasons";
const leaveReasonsRecord = z.record(z.string(), z.record(z.string(), additionalLeaveReasonsSchema));

export async function withReasons(store: HospitalStore, requests: LeaveRequest[]) {
  if (!requests.length) return requests;
  const reasons = await store.get(leaveReasonsKey, leaveReasonsRecord);
  if (!reasons) return requests;
  return requests.map((request) => {
    if (!reasons[request.id]) return request;
    return {
      ...request,
      versions: request.versions.map((version) => {
        const additionalReasons = reasons[request.id]?.[String(version.version)];
        return additionalReasons?.length ? { ...version, additionalReasons } : version;
      }),
    };
  });
}
function applicationContent(entry: LeaveEntry) {
  return {
    type: entry.type,
    start: entry.start,
    end: entry.end,
    startHalf: entry.startHalf,
    endHalf: entry.endHalf,
    excludedDates: [...(entry.excludedDates ?? [])].sort(),
    notes: entry.notes,
  };
}

function submit(
  state: HospitalState,
  doctor: HospitalDoctor,
  entry: Omit<LeaveEntry, "additionalReasons">,
  requestId?: string,
  expectedVersion?: number,
) {
  const request: LeaveRequest | undefined = requestId
    ? state.requests.find((r) => r.id === requestId && r.doctorId === doctor.id)
    : { id: randomUUID(), doctorId: doctor.id, versions: [] };
  guard(request, "Unknown request", 404);
  guard(
    requestId || leaveDateRange(entry.start, entry.end).some((day) => leaveDayPart(entry, day)),
    "Select at least one day",
    400,
  );
  const last = latestLeave(request);
  guard(
    !requestId || last?.version === expectedVersion,
    "The request has changed. Refresh before editing.",
    409,
  );
  if (last?.status === "pending") {
    last.status = "declined";
    last.reason = "Replaced by a newer submission";
    last.reviewedAt = new Date().toISOString();
  }
  const version = request.versions.length + 1;
  request.versions.push({
    ...entry,
    version,
    status: "pending",
    submittedAt: new Date().toISOString(),
  });
  if (!requestId) state.requests.push(request);
  return { requestId: request.id, version };
}

function overlap(left: LeaveEntry, right: LeaveEntry) {
  if (right.start > left.end || left.start > right.end) return false;
  return leaveDateRange(left.start, left.end).some((date) => {
    const a = leaveDayPart(left, date),
      b = leaveDayPart(right, date);
    return a && b && (a === b || a === "FULL" || b === "FULL");
  });
}

// A request can outlive its author's roster membership. Keep its author visible
// without offering an expired Guest as a target for a new application.
function leaveDoctors(state: HospitalState, month: string, requests: LeaveRequest[]) {
  const doctors = doctorsForMonth(state, month);
  const ids = new Set(requests.map((r) => r.doctorId));
  if (!state.pastGuests) return doctors;
  const archived = new Set(state.pastGuests.map((p) => p.doctor.id));
  const visible = new Set(doctors.map((d) => d.id));
  const extra = state.pastGuests.filter((p) => ids.has(p.doctor.id) && !visible.has(p.doctor.id));
  return [...doctors, ...extra.map((p) => p.doctor)].map((doctor) =>
    archived.has(doctor.id) ? { ...doctor, active: false } : doctor,
  );
}

export async function leaveAction(
  store: HospitalStore,
  state: HospitalState,
  actorId: string,
  action: HospitalAction,
  input: unknown,
  doctor?: HospitalDoctor,
) {
  let detail = "";
  if (action === "mine" || action === "apply") {
    guard(doctor?.active);
    if (action === "mine")
      return {
        firstStart: firstLeaveStart(state.settings.deadlineDay),
        doctor,
        requests: await withReasons(
          store,
          state.requests.filter((r) => r.doctorId === doctor.id),
        ),
      };
    const data = hospitalActions.apply.parse(input);
    await saveApplication(store, state, actorId, action, data, doctor);
    return { ok: true };
  } else if (action === "proxy") {
    const data = hospitalActions.proxy.parse(input);
    const person = proxyLeaveDoctor(state, data);
    await saveApplication(store, state, actorId, action, data, person);
    return { ok: true };
  } else if (action === "review") {
    detail = stageLeaveReview(state, input);
  } else if (action === "settings") {
    const data = hospitalActions.settings.parse(input);
    guard(
      data.rulesVersion === digest(state.settings),
      "Rules changed in another session. Refresh them before saving.",
      409,
    );
    detail = JSON.stringify({ before: state.settings, after: data.settings });
    state.settings = data.settings;
  } else {
    guard(action === "leave");
    const { month } = hospitalActions.leave.parse(input);
    const requests = state.requests.filter((request) =>
      [latestLeave(request), latestLeave(request, true)].some(
        (entry) => entry && entry.start.slice(0, 7) <= month && entry.end.slice(0, 7) >= month,
      ),
    );
    const ids = new Set(requests.map((request) => request.id));
    const context = leaveReviewState(state, ids, true);
    const onlyVisible = <T>(values: Record<string, T>) =>
      Object.fromEntries(Object.entries(values).filter(([id]) => ids.has(id)));
    return {
      doctors: leaveDoctors(state, month, requests),
      requests: await withReasons(store, requests),
      settings: state.settings,
      spaceId: store.spaceId,
      rulesVersion: context.rulesVersion,
      checks: onlyVisible(context.checks),
      proposalChecks: onlyVisible(context.proposalChecks),
      reviewTokens: onlyVisible(context.reviewTokens),
    };
  }
  await store.save(state, actorId, action, detail);
  return { ok: true };
}

export async function saveApplication(
  store: HospitalStore,
  state: HospitalState,
  actorId: string,
  action: "apply" | "proxy",
  data: { entry: LeaveEntry; requestId?: string; expectedVersion?: number; operationId: string },
  doctor: HospitalDoctor,
  sessionRequests?: ReadonlySet<string>,
) {
  const key = `leave-operation:${digest([actorId, data.operationId])}`;
  const { additionalReasons, ...entry } = data.entry;
  const payload = digest({
    action,
    doctorId: doctor.id,
    entry: {
      ...applicationContent(entry),
      ...(additionalReasons?.length ? { additionalReasons: [...additionalReasons].sort() } : {}),
    },
    requestId: data.requestId,
    expectedVersion: data.expectedVersion,
  });
  const prior = await store.get(key, receipt);
  if (prior) {
    guard(
      prior.payload === payload,
      "This submission was already used. Refresh before starting a different request.",
      409,
    );
    // Legacy receipts lack a version. A retry acknowledges success but never grants access.
    return { requestId: prior.requestId, version: prior.version, replayed: true as const };
  }
  const { requestId, version } = stageLeaveApplication(
    state,
    action,
    data,
    doctor,
    sessionRequests,
  );
  await store.save(state, actorId, action, requestId);
  await saveLeaveReasons(store, [{ requestId, version, additionalReasons }]);
  await store.put(key, { payload, requestId, version });
  return { requestId, version, replayed: false as const };
}

export function proxyLeaveDoctor(
  state: HospitalState,
  data: { corpId: string; doctorId?: string; entry: LeaveEntry },
) {
  const matches = state.doctors.filter((d) => d.verified && d.active && d.corpId === data.corpId);
  const person = matches[0];
  guard(person && matches.length === 1, "Choose a verified doctor", 400);
  // Older clients send only Corp ID. That is no longer an identity after re-enrolment.
  const reused = state.pastGuests?.some((p) => p.doctor.corpId === data.corpId);
  guard(
    data.doctorId ? data.doctorId === person.id : !reused,
    "Doctor registration changed. Refresh and select the current doctor.",
    409,
  );
  if (reused) {
    guard(
      doctorsForMonth(state, data.entry.start.slice(0, 7)).some((d) => d.id === person.id),
      "This registration is not active for the selected month.",
      409,
    );
  }
  return person;
}

export function stageLeaveReview(state: HospitalState, input: unknown) {
  const { id, version, decision, reason, reviewToken } = hospitalActions.review.parse(input);
  const request = state.requests.find((r) => r.id === id);
  guard(request, "Request not found", 404);
  const last = latestLeave(request);
  guard(
    last?.version === version && last.status === "pending",
    "Already reviewed or superseded. Refresh this page.",
    409,
  );
  const context = leaveReviewState(state, new Set([id]));
  guard(
    context.reviewTokens[id] === reviewToken,
    "The request, rules or warnings changed. Refresh this review before deciding.",
    409,
  );
  if (decision === "approved") {
    const warnings = context.checks[id] ?? [];
    guard(
      !warnings.length || !!reason.trim(),
      "Give a reason when approving despite warnings.",
      400,
    );
    guard(
      state.doctors.some((d) => d.id === request.doctorId && d.verified && d.active),
      "Verify this doctor in the directory before approving leave.",
      409,
    );
    for (const other of state.requests) {
      if (other.id === id || other.doctorId !== request.doctorId) continue;
      const current = latestLeave(other, true);
      guard(
        !current || !overlap(current, last),
        "Overlaps approved leave. Check the dates or amend the existing request.",
        409,
      );
    }
    last.decisionWarnings = warnings;
    last.decisionRulesVersion = context.rulesVersion;
  }
  last.status = decision;
  last.reviewedAt = new Date().toISOString();
  last.reason = reason;
  return JSON.stringify({
    id,
    version,
    decision,
    reason,
    warnings: last.decisionWarnings,
    rulesVersion: last.decisionRulesVersion,
  });
}

export function stageLeaveApplication(
  state: HospitalState,
  action: "apply" | "proxy",
  data: { entry: LeaveEntry; requestId?: string; expectedVersion?: number },
  doctor: HospitalDoctor,
  sessionRequests?: ReadonlySet<string>,
) {
  const { additionalReasons: _additionalReasons, ...entry } = data.entry;
  if (action === "apply" && state.settings.deadlineDay) {
    const first = firstLeaveStart(state.settings.deadlineDay);
    const request =
      data.requestId &&
      state.requests.find((r) => r.id === data.requestId && r.doctorId === doctor.id);
    const latest = request && latestLeave(request);
    const previous = request
      ? latest && latest.status === "pending"
        ? latest
        : latestLeave(request, true)
      : undefined;
    guard(
      withinLeaveDeadline(entry, first, previous),
      `New leave must start on or after ${first}. Ask your manager for an exception.`,
      400,
    );
  }
  if (!data.requestId)
    guard(
      !state.requests.some(
        (request) =>
          request.doctorId === doctor.id &&
          // A duplicate warning must not disclose another guest session's applications.
          (!sessionRequests || sessionRequests.has(request.id)) &&
          (() => {
            const candidates = [latestLeave(request), latestLeave(request, true)];
            return candidates.some(
              (current) =>
                current &&
                current.status !== "declined" &&
                digest(applicationContent(current)) === digest(applicationContent(data.entry)),
            );
          })(),
      ),
      "An identical application already exists. Review it before submitting again.",
      409,
    );
  return submit(state, doctor, entry, data.requestId, data.expectedVersion);
}

export function usesLeaveSystem(state: HospitalState, month: string) {
  if (state.settings.wardLeaveFrom && month >= state.settings.wardLeaveFrom) return true;
  return state.requests.some((request) =>
    request.versions.some(
      (version) => version.start.slice(0, 7) <= month && version.end.slice(0, 7) >= month,
    ),
  );
}

export async function saveLeaveReasons(
  store: HospitalStore,
  entries: {
    requestId: string;
    version: number;
    additionalReasons?: LeaveEntry["additionalReasons"];
  }[],
) {
  const tagged = entries.filter((entry) => entry.additionalReasons?.length);
  if (!tagged.length) return;
  const reasons = (await store.get(leaveReasonsKey, leaveReasonsRecord)) ?? {};
  for (const { requestId, version, additionalReasons } of tagged)
    reasons[requestId] = { ...reasons[requestId], [String(version)]: additionalReasons! };
  await store.put(leaveReasonsKey, reasons);
}
