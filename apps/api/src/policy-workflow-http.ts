import { createHash } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { PolicyWorkflow } from "@rakazo/adapters";
import {
  deliveryResumeInput,
  policyOwnerDecision,
  rosterDelegationRequest,
  rosterLaunchSlotOccupied,
  rosterPreferenceRequest,
  rosterRunRequest,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  isTerminal,
  OWNED_ROSTER_RUN_SUFFIX,
  ROSTER_RUN_NONCE_PREFIX,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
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
    events,
    jobs,
    ownedRerunReady,
    ownsRosterBoundary,
  }: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "sendUserMessage">;
    jobs: JobPublisher;
    ownedRerunReady?: (scope: {
      spaceId: string;
      userId: string;
      botId: string;
      computerId: string;
      reviewDigest: string;
    }) => boolean;
    ownsRosterBoundary?: (scope: {
      spaceId: string;
      userId: string;
      botId: string;
      computerId: string;
    }) => boolean;
  },
) {
  return async (actor: Actor, input: RunRequest) => {
    const approval = await service.prepareRosterRun(actor, input);
    const bot = await prisma.bot.findFirstOrThrow({
      where: {
        id: input.botId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        computerId: approval.computerId,
        archivedAt: null,
      },
      select: { thread: { select: { id: true } } },
    });
    if (!bot.thread) throw new Error("An owned roster chat is required");
    const threadId = bot.thread.id;
    if (approval.reviewBranch.threadId !== threadId) throw new Error("Review chat changed");
    await assertTeachingSendAllowed(prisma, actor.spaceId, input.botId);
    const summary = `Run the approved roster for up to ${input.minutes} minutes.`;
    const consent = input.approve?.delegation;
    const hostScope =
      approval.computerId === null
        ? undefined
        : {
            userId: actor.userId,
            spaceId: actor.spaceId,
            botId: input.botId,
            computerId: approval.computerId,
          };
    const ready = hostScope && ownedRerunReady?.({ ...hostScope, reviewDigest: input.digest });
    const fenced = hostScope && ownsRosterBoundary?.(hostScope);
    const owned = ready || fenced;
    const stamp = consent
      ? createHash("sha256")
          .update(`v1:${consent.preferredSeconds}:${consent.maximumSeconds}`)
          .digest("hex")
      : undefined;
    const marker =
      ROSTER_RUN_NONCE_PREFIX +
      [
        input.id,
        input.digest,
        input.minutes,
        input.requestId,
        ...(owned ? [stamp ?? "-"] : stamp ? [stamp] : []),
      ].join(":") +
      (owned ? OWNED_ROSTER_RUN_SUFFIX : "");
    let waiting = false;
    let created = false;
    const sent = await events.sendUserMessage({
      spaceId: actor.spaceId,
      threadId,
      botId: input.botId,
      userId: actor.userId,
      authorUserId: actor.userId,
      blocks: [{ kind: "text", text: summary }],
      prompt: owned
        ? "Manager requested a run through the managed roster launcher."
        : `${summary} This is one manager-authorized attempt (${input.minutes * 60} seconds total), not an addition to any earlier unused allowance. Recheck the exact approval with policy_workflow status for ${input.id}. Inspect any existing owned job first. Do not launch another if a job is active or ownership is uncertain. Use a fresh output directory and a token-free watch; independently validate and verify the saved deliverables before attaching them.`,
      trigger: "follow_up",
      clientNonce: "roster-run:" + input.requestId,
      // Allocate a separate turn, never steer the one posting the card. The worker
      // waits for the chat under its claim fence before starting this turn.
      allowParallelRun: true,
      claim: async (tx, sent) => {
        if (!sent.runId) return false;
        if (fenced && !ready) throw new RosterUnavailableError();
        const run = await tx.run.findFirst({
          where: {
            id: sent.runId,
            sourceMessageId: sent.messageId,
            ...approval.reviewBranch,
            thread: {
              checkpointBlocked: false,
              activeBranchId: approval.reviewBranch.branchId,
              checkpointGeneration: approval.reviewBranch.checkpointGeneration,
            },
          },
          select: { id: true },
        });
        if (!run) return false;
        if (await rosterLaunchSlotOccupied(tx, { ...actor, botId: input.botId, threadId }))
          throw new RosterBusyError();
        const active = await tx.run.findFirst({
          where: {
            threadId,
            id: { not: run.id },
            status: { in: [...ACTIVE_RUN_STATUSES] },
            ...(approval.reviewRunId
              ? {
                  NOT: {
                    id: approval.reviewRunId,
                    status: "running",
                    botId: input.botId,
                    userId: actor.userId,
                    trigger: { in: ["user", "follow_up"] },
                    OR: [
                      { clientNonce: null },
                      { clientNonce: { not: { startsWith: ROSTER_RUN_NONCE_PREFIX } } },
                    ],
                  },
                }
              : {}),
          },
          select: { id: true },
        });
        if (active) throw new RosterBusyError();
        if (
          await tx.routine.findFirst({
            where: {
              threadId,
              botId: input.botId,
              active: true,
              jobWatch: { path: ["schema"], equals: "rost/job-watch/v1" },
            },
            select: { id: true },
          })
        )
          throw new RosterBusyError();
        if (input.approve && !approval.recordApproval) return false;
        if (approval.recordApproval) await approval.recordApproval(tx);
        await tx.run.update({ where: { id: run.id }, data: { clientNonce: marker } });
        waiting =
          !!approval.reviewRunId &&
          !!(await tx.run.findFirst({
            where: { id: approval.reviewRunId, threadId, status: "running" },
            select: { id: true },
          }));
        created = true;
        return true;
      },
    });
    if (!sent.taskId || !sent.runId || sent.pruned) throw new Error("Run unavailable");
    let alreadyEnded = false;
    if (!created) {
      // A nonce replay must represent this exact permission, not just the same message.
      const prior = await prisma.run.findFirstOrThrow({
        where: {
          id: sent.runId,
          botId: input.botId,
          userId: actor.userId,
          ...approval.reviewBranch,
          sourceMessageId: sent.messageId,
          trigger: "follow_up",
          clientNonce: marker,
        },
        select: { status: true },
      });
      alreadyEnded = isTerminal(prior.status);
    } else await wakeRun(jobs, sent.runId);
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

class RosterBusyError extends Error {}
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
