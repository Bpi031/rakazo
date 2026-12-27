import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type { Actor, HospitalAction, HospitalDoctor } from "@rakazo/contracts";
import { hospitalActions, hospitalPositionSenior } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { missingForMonth } from "./contact-list/absence.js";
import { repeatFrom } from "./contact-list/monthly.js";
import { passwordReviewKeys, revokeDoctorAccount } from "./doctor-account.js";
import { plannedLeave } from "./hospital-planned.js";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { doctorsForMonth, HospitalError } from "./hospital-store.js";

export function guard(
  ok: unknown,
  message = "Access denied",
  status: 400 | 403 | 404 | 409 = 403,
): asserts ok {
  if (!ok) throw new HospitalError(message, status);
}
export function checkRevision(state: HospitalState, revision: number) {
  guard(state.revision === revision, "Records changed. Refresh and review before saving.", 409);
}
function pair(left: string, right: string) {
  return [left, right].sort().join(":");
}
function normal(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}
function matchKeys(d: HospitalDoctor) {
  return new Set([
    `code:${d.corpId}`,
    ...[d.name, ...d.aliases]
      .map(normal)
      .filter(Boolean)
      .map((n) => `name:${n}`),
  ]);
}
function evidence(left: HospitalDoctor, right: HospitalDoctor) {
  const keys = matchKeys(left);
  const shared = [...matchKeys(right)].filter((k) => keys.has(k)).sort();
  return (
    pair(left.id, right.id) +
    ":" +
    createHash("sha256").update(JSON.stringify(shared)).digest("hex")
  );
}
export function duplicatePairs(state: HospitalState) {
  const distinct = new Set(state.separate);
  const lookup = new Map<string, HospitalDoctor[]>();
  const result: [string, string][] = [];
  for (const d of state.doctors) {
    // A retired claim still blocks registration by Corp ID. Names alone only matter for active profiles.
    const keys = d.active ? matchKeys(d) : [`code:${d.corpId}`];
    const seen = new Set<string>();
    for (const key of keys) {
      const group = lookup.get(key) ?? [];
      for (const other of group) {
        if (
          !seen.has(other.id) &&
          (d.active || other.active) &&
          (d.corpId === other.corpId ||
            (!distinct.has(evidence(d, other)) && !distinct.has(pair(d.id, other.id))))
        )
          result.push([other.id, d.id]);
        seen.add(other.id);
      }
      group.push(d);
      lookup.set(key, group);
    }
  }
  return result;
}
export async function accessFor(store: HospitalStore, state: HospitalState, actor: Actor) {
  try {
    const member = await memberScope(store.tx as PrismaClient, actor.userId, actor.spaceId);
    const admin = managerRole(member.role);
    const role = state.roles[actor.userId];
    return {
      admin,
      canManageDirectory: admin || role === "manager",
      canEdit: admin || role === "maintainer" || role === "manager",
      canReview: admin || role === "approver" || role === "manager",
      canProxy: admin || role === "approver" || role === "manager" || role === "secretary",
      canSchedule: admin || role === "roster" || role === "manager",
      canPublish: admin || role === "secretary",
      canDownload: admin || role === "roster",
    };
  } catch (err) {
    if (err instanceof TeamMembershipError)
      throw new HospitalError("Space membership required", 403);
    throw err;
  }
}
export type HospitalRights = Awaited<ReturnType<typeof accessFor>>;
export async function directoryAction(
  store: HospitalStore,
  state: HospitalState,
  actor: Actor,
  rights: HospitalRights,
  action: HospitalAction,
  input: unknown,
) {
  const { canEdit, canSchedule, admin } = rights;
  const { spaceId, userId } = actor;
  if (action === "directory") {
    guard(canSchedule || canEdit);
    const { month } = hospitalActions.directory.parse(input);
    const doctors = doctorsForMonth(state, month);
    const visible = canEdit ? doctors : doctors.filter((d) => d.verified && d.active);
    const visibleIds = new Set(visible.map((d) => d.id));
    const members = admin
      ? await store.tx.spaceMember.findMany({
          where: { spaceId },
          select: {
            userId: true,
            member: { select: { role: true, user: { select: { name: true } } } },
          },
        })
      : [];
    return {
      spaceId,
      revision: state.revision,
      ...(state.pastGuests && {
        archivedDoctorIds: state.pastGuests
          .filter((p) => visibleIds.has(p.doctor.id))
          .map((p) => p.doctor.id),
      }),
      doctors: canEdit ? doctors : visible.map((d) => ({ ...d, email: "" })),
      plannedLeave: Object.fromEntries(
        doctors
          .filter((d) => d.verified && d.active)
          .map((d) => [d.id, plannedLeave(state, d.id, month)]),
      ),
      monthly: Object.fromEntries(
        Object.entries(state.months[month] ?? {}).filter(([id]) => visibleIds.has(id)),
      ),
      duplicates: canEdit ? duplicatePairs(state) : [],
      canEdit,
      canSchedule,
      canManageDirectory: rights.canManageDirectory,
      passwordReviewKeys: rights.canManageDirectory
        ? await passwordReviewKeys(store, state.doctors)
        : undefined,
      missingDoctors: rights.canManageDirectory ? await missingForMonth(store, state, month) : [],
      repeatFrom: rights.canManageDirectory ? await repeatFrom(store, state, month) : undefined,
      members: members
        .filter((m) => !managerRole(m.member.role))
        .map((m) => ({
          userId: m.userId,
          name: m.member.user.name,
          role: state.roles[m.userId] ?? "none",
        })),
    };
  }
  let detail = "";
  // Anchor old, pair-only decisions before an edit can change the matching fields.
  if (action === "saveDoctor" || action === "resolve") {
    const byId = new Map(state.doctors.map((d) => [d.id, d]));
    state.separate = state.separate.flatMap((key) => {
      const [a, b, signature] = key.split(":");
      if (signature) return [key];
      const left = byId.get(a!),
        right = byId.get(b!);
      return left && right && left.corpId !== right.corpId ? [evidence(left, right)] : [];
    });
  }
  if (action === "saveMonth") {
    guard(canSchedule);
    const { revision, month, doctorId, fields, base, explicitParticipation } =
      hospitalActions.saveMonth.parse(input);
    const before = state.months[month]?.[doctorId] ?? null;
    if (base === undefined) checkRevision(state, revision);
    else
      guard(
        isDeepStrictEqual(before, base),
        "This monthly roster changed. Refresh to compare your edits.",
        409,
      );
    const doctor = state.doctors.find((d) => d.id === doctorId);
    guard(doctor?.verified && doctor.active, "Choose a verified doctor", 400);
    guard(
      doctorsForMonth(state, month).some((d) => d.id === doctorId),
      "This registration is not available for the selected month. Refresh the directory.",
      409,
    );
    // Older tabs send a default In even when the manager only edited Team.
    guard(
      before?.participation || fields.participation !== "In" || explicitParticipation,
      "Refresh this page before confirming monthly participation.",
      409,
    );
    state.months[month] ??= {};
    state.months[month][doctorId] = fields;
    detail = JSON.stringify({ month, doctorId, before, after: fields });
  } else if (action === "access") {
    guard(admin);
    const data = hospitalActions.access.parse(input);
    checkRevision(state, data.revision);
    guard(
      await store.tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId, userId: data.userId } },
      }),
    );
    detail = JSON.stringify({
      userId: data.userId,
      before: state.roles[data.userId] ?? "none",
      after: data.role,
    });
    state.roles[data.userId] = data.role;
  } else if (action === "saveDoctor") {
    guard(canEdit);
    const { doctor, revision, base } = hospitalActions.saveDoctor.parse(input);
    const existing = state.doctors.find((d) => d.id === doctor.id);
    guard(!doctor.id || existing, "Unknown doctor", 404);
    if (doctor.rotating === undefined && existing?.rotating) doctor.rotating = true;
    guard(rights.canManageDirectory || !!existing?.rotating === !!doctor.rotating);
    if (!base) checkRevision(state, revision);
    else
      guard(
        existing && isDeepStrictEqual(existing, base),
        "This profile changed. Refresh to compare your edits.",
        409,
      );
    doctor.senior = hospitalPositionSenior(doctor.position) ?? doctor.senior;
    guard(
      !existing?.verified || (doctor.verified && existing.corpId === doctor.corpId),
      "A verified Corp ID cannot be changed",
      409,
    );
    guard(
      !state.doctors.some(
        (d) =>
          d.id !== doctor.id &&
          ((d.verified && doctor.verified && d.corpId === doctor.corpId) ||
            (doctor.email && doctor.email === d.email)),
      ),
      "This Corp ID or email already belongs to a doctor. Review possible duplicates.",
      409,
    );
    const before = existing ? { ...existing } : null;
    if (existing) {
      if (
        existing.email !== doctor.email ||
        existing.corpId !== doctor.corpId ||
        !doctor.active ||
        !!existing.rotating !== !!doctor.rotating
      ) {
        delete state.bindings[doctor.id];
        await revokeDoctorAccount(store, doctor.id);
      }
      Object.assign(existing, doctor);
    } else {
      doctor.id = randomUUID();
      state.doctors.push(doctor);
    }
    detail = JSON.stringify({ doctorId: doctor.id, before, after: doctor });
  } else if (action === "resolve") {
    guard(canEdit);
    const { keep, other, merge, revision } = hospitalActions.resolve.parse(input);
    checkRevision(state, revision);
    const target = state.doctors.find((d) => d.id === keep && d.active);
    const source = state.doctors.find((d) => d.id === other);
    guard(target && source && target !== source, "Choose an active profile to keep", 400);
    guard(
      source.active ||
        (merge && !source.verified && target.verified && source.corpId === target.corpId),
      "Only an unverified inactive claim with the same Corp ID can be merged.",
      409,
    );
    detail = JSON.stringify({ merge, keep, other });
    if (!merge) {
      guard(
        target.corpId !== source.corpId,
        "Correct the duplicate Corp ID before marking these as different people.",
        409,
      );
      const signature = evidence(target, source);
      const prefix = pair(keep, other);
      state.separate = state.separate.filter((s) => s !== prefix && !s.startsWith(`${prefix}:`));
      state.separate.push(signature);
      detail = JSON.stringify({ merge, keep, other, signature });
    } else {
      guard(
        !source.email || !target.email || source.email === target.email,
        "Review both sign-in addresses and clear the obsolete one before merging.",
        409,
      );
      guard(!source.verified || target.verified, "Keep the verified record", 409);
      guard(
        !(source.verified && target.verified && source.corpId !== target.corpId),
        "Two different verified Corp IDs cannot be merged",
        409,
      );
      for (const month of Object.values(state.months)) {
        if (month[other]) {
          guard(
            !month[keep] || JSON.stringify(month[keep]) === JSON.stringify(month[other]),
            "Reconcile the monthly assignments before merging.",
            409,
          );
          month[keep] = month[other];
          delete month[other];
        }
      }
      target.aliases = [...new Set([...target.aliases, source.name, ...source.aliases])].filter(
        (n) => n !== target.name,
      );
      if (!target.email && source.email) {
        await revokeDoctorAccount(store, target.id);
        target.email = source.email;
      }
      await revokeDoctorAccount(store, other);
      delete state.bindings[other];
      for (const request of state.requests) if (request.doctorId === other) request.doctorId = keep;
      state.doctors = state.doctors.filter((d) => d.id !== other);
      state.separate = state.separate.filter((s) => !s.split(":").includes(other));
      detail = JSON.stringify({ merge, keep, source });
    }
  } else throw new HospitalError("Unknown action", 404);
  await store.save(state, userId, action, detail);
  return { ok: true };
}
