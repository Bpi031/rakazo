import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import type { Actor, HospitalAction } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import type { LoginEffects } from "./hospital-auth.js";
import { doctorAction } from "./hospital-auth.js";
import { accessFor, directoryAction, duplicatePairs, guard } from "./hospital-directory.js";
import { hospitalGeneration, hospitalInstallation } from "./hospital-installation.js";
import { leaveAction } from "./hospital-leave.js";
import { approvedLeaveView } from "./hospital-planned.js";
import { HospitalError, HospitalStore } from "./hospital-store.js";
import { wardAction } from "./hospital-ward.js";
import { requestClientIp } from "./http/client-ip.js";
import type { WebOrigins } from "./web-origins.js";
import { isAllowedWebOrigin } from "./web-origins.js";

export function mountHospital(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    actor: (req: Request) => Promise<Actor | null>;
    email?: TransactionalEmailProvider;
    domain?: string;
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
    try {
      const input = hospitalActions[action].parse(await c.req.json());
      const actor = "spaceId" in input ? null : await deps.actor(c.req.raw);
      const spaceId = "spaceId" in input ? input.spaceId : actor?.spaceId;
      if (!spaceId) return c.json({ error: "Sign in required" }, 401);
      const token = /^Bearer ([a-f0-9]{64})$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
      const effects: LoginEffects = {};
      const result = await deps.prisma.$transaction(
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
              deps,
              token,
              requestClientIp(c) ?? "shared",
              effects,
            );
          const state = await store.read();
          const rights = await accessFor(store, state, actor);
          if (action === "permissions")
            return {
              directory: rights.canEdit || rights.canSchedule,
              leave: rights.canReview || rights.canProxy,
              plannedLeave: rights.canSchedule,
              canProxy: rights.canProxy,
              canReview: rights.canReview,
              ward: rights.canPublish || rights.canDownload,
            };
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
            if ("doctors" in result)
              return {
                ...result,
                canEdit: rights.canEdit,
                duplicateCount: duplicatePairs(state).length,
                doctors: rights.canEdit
                  ? state.doctors
                  : state.doctors.map((d) => ({ ...d, email: "" })),
              };
            return result;
          }
          return directoryAction(store, state, actor, rights, action, input);
        },
        { timeout: 20000 },
      );
      if (effects.failed) throw effects.failed;
      if (effects.send)
        try {
          await effects.send();
        } catch {
          throw new HospitalError("Email delivery failed. Try again in one minute.", 503);
        }
      if (effects.token) c.header("x-leave-session", effects.token);
      return c.json(result);
    } catch (error) {
      if (error instanceof HospitalError) return c.json({ error: error.message }, error.status);
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: "Check the form fields and try again." }, 400);
      return c.json({ error: "Could not complete this operation. Please retry." }, 500);
    }
  });
}
