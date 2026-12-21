import type { Actor, HospitalAction } from "@rakazo/contracts";
import { hospitalActions } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ZodError } from "zod";
import { accessFor, directoryAction, guard } from "./hospital-directory.js";
import { HospitalError, HospitalStore } from "./hospital-store.js";
import type { WebOrigins } from "./web-origins.js";
import { isAllowedWebOrigin } from "./web-origins.js";

export function mountHospital(
  app: Hono,
  deps: {
    prisma: PrismaClient;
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
    try {
      const input = hospitalActions[action].parse(await c.req.json());
      const actor = await deps.actor(c.req.raw);
      if (!actor) return c.json({ error: "Sign in required" }, 401);
      const { spaceId } = actor;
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
          const state = await store.read();
          const rights = await accessFor(store, state, actor);
          if (action === "permissions")
            return {
              directory: rights.canEdit || rights.canSchedule,
              leave: false,
              plannedLeave: false,
              canProxy: false,
              canReview: false,
              ward: false,
            };
          return directoryAction(store, state, actor, rights, action, input);
        },
        { timeout: 20000 },
      );
      return c.json(result);
    } catch (error) {
      if (error instanceof HospitalError) return c.json({ error: error.message }, error.status);
      if (error instanceof ZodError || error instanceof SyntaxError)
        return c.json({ error: "Check the form fields and try again." }, 400);
      return c.json({ error: "Could not complete this operation. Please retry." }, 500);
    }
  });
}
