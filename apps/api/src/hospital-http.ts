import type { Actor, HospitalAction } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { contentEncryptionOf, runAsTenant, ToolQuestionAnswerError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import { monthlyDutyRequests } from "./call-requests.js";
import { missingForMonth, requireReviewedContacts } from "./contact-list/absence.js";
import { contactAction } from "./contact-list/proposals.js";
import { DoctorLoginLimited, resetDoctorPassword } from "./doctor-account.js";
import type { LoginEffects } from "./hospital-auth.js";
import { doctorAction } from "./hospital-auth.js";
import { accessFor, directoryAction, duplicatePairs, guard } from "./hospital-directory.js";
import { hospitalGeneration, hospitalInstallation } from "./hospital-installation.js";
import { leaveAction } from "./hospital-leave.js";
import { hospitalLoginBrowser } from "./hospital-login-browser.js";
import { approvedLeaveView } from "./hospital-planned.js";
import { doctorsForMonth, HospitalError, HospitalStore } from "./hospital-store.js";
import { wardAction } from "./hospital-ward.js";
import { requestClientIp } from "./http/client-ip.js";
import type { WebOrigins } from "./web-origins.js";
import { isAllowedWebOrigin } from "./web-origins.js";

export function mountHospital(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    events?: Pick<ThreadEvents, "notify">;
    actor: (req: Request) => Promise<Actor | null>;
    secret: string;
  },
  origins: WebOrigins,
) {
  app.post("/api/hospital/:action", bodyLimit({ maxSize: 23 * 1024 * 1024 }), async (c) => {
    c.header("cache-control", "no-store");
    if (
      !isAllowedWebOrigin(c.req.header("origin"), origins) ||
      c.req.header("content-type")?.split(";")[0] !== "application/json"
    )
      return c.json({ error: "Same-origin JSON required" }, 403);
    const name = c.req.param("action");
    if (!Object.hasOwn(hospitalActions, name)) return c.json({ error: "Not found" }, 404);
    const action = name as HospitalAction;
    if (
      (action === "confirmContacts" || action === "chatContacts") &&
      c.req.header("authorization")
    )
      return c.json({ error: "Use the manager's browser session for review." }, 403);
    try {
      const input = hospitalActions[action].parse(await c.req.json());
      const actor = "spaceId" in input ? null : await deps.actor(c.req.raw);
      const spaceId = "spaceId" in input ? input.spaceId : actor?.spaceId;
      if (!spaceId) return c.json({ error: "Sign in required" }, 401);
      const token = /^Bearer ([a-f0-9]{64})$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
      const effects: LoginEffects = {};
      const browser = action === "doctorLogin" ? hospitalLoginBrowser(c) : undefined;
      let notify: (() => Promise<void>) | undefined;
      const execute = async () => {
        if (action === "chatContacts" || (action === "confirmContacts" && "requestId" in input))
          await contentEncryptionOf(deps.prisma)?.ring.all(spaceId);
        return deps.prisma.$transaction(
          async (tx) => {
            const store = new HospitalStore(tx, spaceId, deps.secret);
            await store.lock();
            guard(
              await tx.space.findFirst({
                where: { id: spaceId, deletingAt: null },
                select: { id: true },
              }),
              "Workspace unavailable",
              404,
            );
            if (action === "appStatus" || action === "installApp" || action === "uninstallApp") {
              if (!actor) throw new HospitalError("Sign in required", 401);
              return hospitalInstallation(store, actor, action);
            }
            guard(await hospitalGeneration(store), "Hospital Workflows is unavailable", 404);
            if (!actor)
              return doctorAction(
                store,
                action,
                input,
                deps.secret,
                token,
                browser ? { ip: requestClientIp(c) ?? "shared", browserId: browser.id } : undefined,
                effects,
              );
            const state = await store.read();
            const rights = await accessFor(store, state, actor);
            if (action === "resetDoctorPassword") {
              guard(rights.canManageDirectory);
              return resetDoctorPassword(
                store,
                state,
                actor.userId,
                hospitalActions.resetDoctorPassword.parse(input),
              );
            }
            if (
              action === "prepareContacts" ||
              action === "repeatContacts" ||
              action === "confirmContacts" ||
              action === "chatContacts" ||
              action === "resolveAbsent"
            ) {
              guard(rights.canManageDirectory);
              return contactAction(store, state, actor, action, input, (threadId, seq) => {
                const events = deps.events;
                if (events)
                  notify = async () => {
                    await events.notify(threadId, seq);
                  };
              });
            }
            if (action === "permissions")
              return {
                directory: rights.canEdit || rights.canSchedule,
                leave: rights.canReview || rights.canProxy,
                plannedLeave: rights.canSchedule,
                canProxy: rights.canProxy,
                canReview: rights.canReview,
                ward: rights.canPublish || rights.canDownload,
              };
            if (action === "supplement") {
              guard(rights.canSchedule, "Roster manager access required");
              const { month } = hospitalActions.supplement.parse(input);
              requireReviewedContacts(await missingForMonth(store, state, month), month);
              // Directory and leave live in state. Duty writers share the same Space lock.
              const roster = doctorsForMonth(state, month);
              const requests = await monthlyDutyRequests(store, state, month);
              const doctors = roster
                .filter((d) => rights.canEdit || (d.active && d.verified))
                .map(({ id, corpId, name, position, active, verified }) => ({
                  id,
                  corpId,
                  name,
                  position,
                  active,
                  verified,
                }));
              const monthly = Object.fromEntries(
                Object.entries(state.months[month] ?? {}).map(
                  ([id, { team, priority, participation }]) => [
                    id,
                    { team, priority, participation },
                  ],
                ),
              );
              return {
                directory: { spaceId, doctors, monthly },
                leave: { spaceId, entries: approvedLeaveView(state, spaceId, month).entries },
                duty: {
                  spaceId,
                  month,
                  requests: requests.map(({ corpId, date, kind, identity }) => ({
                    corpId,
                    date,
                    kind,
                    identity,
                  })),
                },
              };
            }
            if (action === "plannedLeave") {
              guard(rights.canSchedule, "Roster manager access required");
              const { month } = hospitalActions.plannedLeave.parse(input);
              return approvedLeaveView(state, spaceId, month);
            }
            if (["ward", "publish", "download"].includes(action))
              return wardAction(store, state, actor.userId, rights, action, input);
            if (action === "proxyDoctors") {
              guard(rights.canProxy);
              return {
                doctors: state.doctors
                  .filter((d) => d.verified && d.active)
                  .map(({ id, corpId, name }) => ({ id, corpId, name })),
              };
            }
            if (["leave", "review", "settings", "proxy"].includes(action)) {
              if (action === "proxy") {
                guard(rights.canProxy);
                if (!rights.canReview) {
                  const data = hospitalActions.proxy.parse(input);
                  guard(
                    !data.requestId && !data.expectedVersion,
                    "Only an approver can amend another person's request.",
                  );
                }
              } else guard(rights.canReview, "Leave approver access required");
              const result = await leaveAction(store, state, actor.userId, action, input);
              if ("doctors" in result && result.doctors)
                return {
                  ...result,
                  canEdit: rights.canEdit,
                  duplicateCount: duplicatePairs(state).length,
                  doctors: rights.canEdit
                    ? result.doctors
                    : result.doctors.map((d) => ({ ...d, email: "" })),
                };
              return result;
            }
            return directoryAction(store, state, actor, rights, action, input);
          },
          { timeout: 20000 },
        );
      };
      const result = actor ? await runAsTenant(actor, execute) : await execute();
      if (notify) await bestEffort("contact review notification", notify());
      if (effects.failed) {
        browser?.remember();
        throw effects.failed;
      }
      if (effects.token) c.header("x-leave-session", effects.token);
      return c.json(result);
    } catch (error) {
      if (error instanceof ToolQuestionAnswerError) return c.json({ error: error.message }, 409);
      if (error instanceof DoctorLoginLimited)
        c.header("retry-after", String(error.retryAfterSeconds));
      if (error instanceof HospitalError) return c.json({ error: error.message }, error.status);
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: "Check the form fields and try again." }, 400);
      return c.json({ error: "Could not complete this operation. Please retry." }, 500);
    }
  });
}
