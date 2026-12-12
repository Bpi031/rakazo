import { randomUUID } from "node:crypto";
import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type { Actor, HospitalAction, HospitalDoctor, MonthlyDoctor } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { plannedLeave } from "./hospital-planned.js";
import type { HospitalState, HospitalStore } from "./hospital-store.js";
import { HospitalError } from "./hospital-store.js";

export const defaultMonth: MonthlyDoctor = {
  team: "",
  priority: "",
  eligibleCall: "",
  participation: "In",
};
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
export function duplicatePairs(state: HospitalState) {
  const doctors = state.doctors.filter((d) => d.active);
  const distinct = new Set(state.separate);
  const lookup = new Map<string, HospitalDoctor[]>();
  const result: [string, string][] = [];
  for (const d of doctors) {
    const keys = new Set([
      `code:${d.corpId}`,
      ...[d.name, ...d.aliases]
        .map(normal)
        .filter(Boolean)
        .map((n) => `name:${n}`),
    ]);
    const seen = new Set<string>();
    for (const key of keys) {
      const group = lookup.get(key) ?? [];
      for (const other of group) {
        if (!seen.has(other.id) && !distinct.has(pair(d.id, other.id)))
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
      canEdit: admin || role === "maintainer" || role === "manager",
      canReview: admin || role === "approver" || role === "manager",
      canSchedule: admin || role === "roster",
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
      doctors: canEdit
        ? state.doctors
        : state.doctors.filter((d) => d.verified && d.active).map((d) => ({ ...d, email: "" })),
      plannedLeave: Object.fromEntries(
        state.doctors
          .filter((d) => d.verified && d.active)
          .map((d) => [d.id, plannedLeave(state, d.id, month)]),
      ),
      monthly: state.months[month] ?? {},
      duplicates: canEdit ? duplicatePairs(state) : [],
      canEdit,
      canSchedule,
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
  if (action === "saveMonth") {
    guard(canSchedule);
    const { revision, month, doctorId, fields } = hospitalActions.saveMonth.parse(input);
    checkRevision(state, revision);
    guard(
      state.doctors.some((d) => d.id === doctorId && d.verified && d.active),
      "Choose a verified doctor",
      400,
    );
    state.months[month] ??= {};
    state.months[month][doctorId] = fields;
    detail = `${month}:${doctorId}`;
  } else if (action === "access") {
    guard(admin);
    const data = hospitalActions.access.parse(input);
    checkRevision(state, data.revision);
    guard(
      await store.tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId, userId: data.userId } },
      }),
    );
    state.roles[data.userId] = data.role;
    detail = `${data.userId}:${data.role}`;
  } else if (action === "saveDoctor") {
    guard(canEdit);
    const { doctor, revision } = hospitalActions.saveDoctor.parse(input);
    checkRevision(state, revision);
    const existing = state.doctors.find((d) => d.id === doctor.id);
    guard(!doctor.id || existing, "Unknown doctor", 404);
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
    if (existing) {
      if (existing.email !== doctor.email || existing.corpId !== doctor.corpId || !doctor.active)
        delete state.bindings[doctor.id];
      Object.assign(existing, doctor);
    } else {
      doctor.id = randomUUID();
      state.doctors.push(doctor);
    }
    detail = doctor.id;
  } else if (action === "resolve") {
    guard(canEdit);
    const { keep, other, merge, revision } = hospitalActions.resolve.parse(input);
    checkRevision(state, revision);
    const target = state.doctors.find((d) => d.id === keep && d.active);
    const source = state.doctors.find((d) => d.id === other && d.active);
    guard(target && source && target !== source, "Choose two different active records", 400);
    detail = JSON.stringify({ merge, keep, other });
    if (!merge) {
      if (!state.separate.includes(pair(keep, other))) state.separate.push(pair(keep, other));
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
      if (!target.email) target.email = source.email;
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
