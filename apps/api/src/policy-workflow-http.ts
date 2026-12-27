import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PolicyWorkflow } from "@rakazo/adapters";
import {
  deliveryResumeInput,
  policyOwnerDecision,
  queueRosterCard,
  RosterBusyError,
  RosterRulesPendingError,
  rosterDelegationRequest,
  rosterPreferenceRequest,
  rosterRunRequest,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { isTerminal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import type { Hono } from "hono";
import type { z } from "zod";
import { assertTeachingSendAllowed } from "./bots/taught-skills.js";
import { isAllowedWebOrigin } from "./web-origins.js";

type RunRequest = z.infer<typeof rosterRunRequest>;
type DeliveryRequest = z.infer<typeof deliveryResumeInput>;
export type RosterRecovery = {
  offer: (
    actor: Actor,
    key: Pick<DeliveryRequest, "botId" | "reviewId" | "digest">,
  ) => Promise<{ offer: string; missing: readonly string[] } | undefined>;
  resume: (actor: Actor, input: DeliveryRequest) => Promise<{ status: "unavailable" | "recorded" }>;
  retirement?: (
    actor: Actor,
    key: Pick<DeliveryRequest, "botId" | "reviewId" | "digest">,
  ) => Promise<
    { offer: string; reason: "expired" | "superseded"; missingCount: number } | undefined
  >;
  retire?: (
    actor: Actor,
    input: DeliveryRequest,
  ) => Promise<{ status: "unavailable" | "recorded" }>;
};

export function rosterRunDispatch(
  service: Pick<PolicyWorkflow, "prepareRosterRun">,
  {
    prisma,
    jobs,
    ownedRerunReady,
  }: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    ownedRerunReady?: (scope: {
      spaceId: string;
      userId: string;
      botId: string;
      computerId: string;
      reviewDigest: string;
    }) => boolean;
  },
) {
  return async (actor: Actor, input: RunRequest) => {
    const approval = await service.prepareRosterRun(actor, input);
    if (
      !approval.computerId ||
      !ownedRerunReady?.({
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: input.botId,
        computerId: approval.computerId,
        reviewDigest: input.digest,
      })
    )
      throw new RosterUnavailableError();
    await assertTeachingSendAllowed(prisma, actor.spaceId, input.botId);
    const { run, waiting, replay } = await queueRosterCard(prisma, actor, input, approval);
    const alreadyEnded = isTerminal(run.status);
    if (!replay) await wakeRun(jobs, run.id);
    return {
      id: input.id,
      digest: input.digest,
      status: "approved",
      requestId: input.requestId,
      queued: !alreadyEnded,
      alreadyEnded,
      waiting,
    };
  };
}

class RosterUnavailableError extends Error {
  constructor() {
    super("This roster host is not accepting new runs.");
  }
}

export function mountPolicyWorkflow(
  app: Hono,
  deps: {
    service: Pick<PolicyWorkflow, "get" | "decide"> &
      Partial<Pick<PolicyWorkflow, "setPreference">>;
    actor: (request: Request) => Promise<Actor | null>;
    requestRun?: (actor: Actor, input: RunRequest) => Promise<unknown>;
    requestDelegation?: PolicyWorkflow["setDelegation"];
    rosterRecovery?: RosterRecovery;
    webOrigin: string;
    additionalWebOrigins?: readonly string[];
  },
) {
  const attempts = new Map<string, { at: number; count: number }>();
  app.all("/api/policy-workflow/*", async (c) => {
    c.header("cache-control", "no-store");
    const actor = await deps.actor(c.req.raw);
    if (!actor) return c.json({ error: "Sign in required" }, 401);
    try {
      const route = new URL(c.req.url).pathname.slice("/api/policy-workflow/".length);
      if (c.req.method === "GET" && route.startsWith("review/"))
        return c.json(
          await runAsTenant(actor, async () => {
            const id = route.slice(7);
            const review = await (deps.requestDelegation
              ? deps.service.get(actor, id, true)
              : deps.service.get(actor, id));
            const key = { reviewId: review.id, botId: review.botId, digest: review.digest };
            const recovery = deps.rosterRecovery;
            if (review.approvalMode === "manager_chat" || !recovery) return review;
            const retirement = await recovery.retirement?.(actor, key).catch(() => undefined);
            if (retirement) return { ...review, draftRetirement: retirement };
            if (review.status !== "approved" || ("historical" in review && review.historical))
              return review;
            const offer = await recovery.offer(actor, key).catch(() => undefined);
            return offer
              ? {
                  ...review,
                  draftDelivery: { offer: offer.offer, missingCount: offer.missing.length },
                }
              : review;
          }),
        );
      if (
        ![
          "decide",
          "run",
          "preference",
          "delegation",
          "resume-delivery",
          "retire-delivery",
        ].includes(route) ||
        c.req.method !== "POST"
      )
        return c.json({ error: "Not found" }, 404);
      if (route === "run" && !deps.requestRun) return c.json({ error: "Not found" }, 404);
      if (route === "delegation" && !deps.requestDelegation)
        return c.json({ error: "Not found" }, 404);
      const recovery = deps.rosterRecovery;
      if (route === "resume-delivery" && !recovery) return c.json({ error: "Not found" }, 404);
      if (route === "retire-delivery" && !recovery?.retire)
        return c.json({ error: "Not found" }, 404);
      if (
        !isAllowedWebOrigin(c.req.header("origin"), deps) ||
        c.req.header("authorization") ||
        !c.req.header("cookie") ||
        !c.req.header("content-type")?.startsWith("application/json")
      )
        return c.json({ error: "Same-origin browser session required" }, 403);
      const now = Date.now();
      for (const [key, value] of attempts) if (now - value.at > 60_000) attempts.delete(key);
      const old = attempts.get(actor.userId);
      if ((old?.count ?? 0) >= 5 || (!old && attempts.size >= 1000))
        return c.json({ error: "Confirmation rate limit reached" }, 429);
      attempts.set(actor.userId, { at: old?.at ?? now, count: (old?.count ?? 0) + 1 });
      const reader = c.req.raw.body?.getReader();
      if (!reader) return c.json({ error: "JSON required" }, 400);
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 4096) {
            await reader.cancel();
            return c.json({ error: "Decision too large" }, 413);
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const deliveryAction =
        route === "resume-delivery"
          ? recovery?.resume
          : route === "retire-delivery"
            ? recovery?.retire
            : undefined;
      if (deliveryAction) {
        const input = deliveryResumeInput.parse(body);
        const result = await runAsTenant(actor, () => deliveryAction(actor, input));
        if (result.status === "recorded")
          return c.json({ status: "recorded", requestId: input.requestId });
        return c.json({ error: "Draft delivery has changed. Refresh to check." }, 409);
      }
      if (route === "delegation" && deps.requestDelegation) {
        const input = rosterDelegationRequest.parse(body);
        return c.json(await runAsTenant(actor, () => deps.requestDelegation!(actor, input)));
      }
      if (route === "preference") {
        if (!deps.service.setPreference) return c.json({ error: "Not found" }, 404);
        const input = rosterPreferenceRequest.parse(body);
        return c.json(await runAsTenant(actor, () => deps.service.setPreference!(actor, input)));
      }
      const requestRun = deps.requestRun;
      if (route === "run" && requestRun) {
        const input = rosterRunRequest.parse(body);
        if (input.approve?.delegation && !deps.requestDelegation)
          return c.json({ error: "Conversational roster reruns are unavailable." }, 409);
        return c.json(await runAsTenant(actor, () => requestRun(actor, input)));
      }
      const input = policyOwnerDecision.parse(body);
      if (input.delegation && !deps.requestDelegation)
        return c.json({ error: "Conversational roster reruns are unavailable." }, 409);
      return c.json(
        await runAsTenant(actor, () =>
          input.delegation
            ? deps.service.decide(actor, input.id, input.digest, input.decision, input.delegation)
            : deps.service.decide(actor, input.id, input.digest, input.decision),
        ),
      );
    } catch (error) {
      if (error instanceof RosterUnavailableError)
        return c.json({ code: "ROSTER_RUNTIME_UNAVAILABLE", error: error.message }, 409);
      if (error instanceof RosterRulesPendingError)
        return c.json(
          {
            code: "ROSTER_RULES_PENDING",
            error: "Resolve outstanding rule changes before running this roster.",
          },
          409,
        );
      if (error instanceof RosterBusyError)
        return c.json(
          { code: "ROSTER_BUSY", error: "Another request or a watched job is active." },
          409,
        );
      return c.json(
        {
          error: /\/(resume|retire)-delivery$/u.test(new URL(c.req.url).pathname)
            ? "Draft delivery has changed. Refresh to check."
            : new URL(c.req.url).pathname.endsWith("/run")
              ? "Run request not confirmed. Check the existing run and refresh the policy before retrying."
              : "Policy decision not confirmed. Refresh the review; check manager ownership, source/input changes and expiry. No solve started.",
        },
        409,
      );
    }
  });
}
