import assert from "node:assert/strict";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { answerRunInput, createThreadMessage, pauseRunForInput } from "@rakazo/db";
import { NativeAttemptLostError, NativeControl } from "./native-control.js";
import { InMemoryRealtimeFanout } from "./notifications/realtime.js";
import { claimRunAttempt } from "./runs/lifecycle/run-attempt.js";
import { claimRun, requeueInterruptedRun } from "./runs/lifecycle/run-lifecycle.js";
import { RunJobPublisher, RunStarter } from "./runs/wakeups/run-wakeup.js";

export async function nativeChecks(db: PrismaClient, actor: Actor, other: Actor, botId: string) {
  process.env.ROST_AGENT_NATIVE = "1";
  let checks = 0;
  const ok = (v: unknown) => {
    assert.ok(v);
    checks++;
  };
  const reject = async (p: Promise<unknown>) => {
    await assert.rejects(p);
    checks++;
  };
  const service = new NativeControl(db, {
    async *execute(_c, command) {
      const v = JSON.parse(Buffer.from(command.argv[4]!, "base64").toString());
      yield {
        type: "stdout",
        data: JSON.stringify(
          v.operation === "read"
            ? { text: "Private source" }
            : {
                files: v.paths.map((path: string) => ({ path, sha256: "a".repeat(64), bytes: 5 })),
              },
        ),
      };
      yield { type: "exit", code: 0 };
    },
  });
  const bot = await db.bot.findUniqueOrThrow({ where: { id: botId }, include: { thread: true } });
  const lease = (runId: string, leaseFence = 1, leaseOwner = "offline") => ({
    runId,
    leaseFence,
    leaseOwner,
  });
  const run = async () => {
    const task = await db.task.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId,
        threadId: bot.thread!.id,
        prompt: "Offline lifecycle",
        status: "queued",
      },
    });
    return db.run.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        botId,
        threadId: bot.thread!.id,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: "offline",
        leaseFence: 1,
        modelId: "test-model",
        modelProvider: "codex-foundry",
      },
    });
  };
  const choose = async (
    preferences: Omit<Awaited<ReturnType<NativeControl["view"]>>["preferences"], "revision">,
  ) => {
    const view = await service.view(actor, botId);
    return service.decide(actor, {
      operation: "native_settings",
      botId,
      revision: view.preferences.revision,
      preferences,
    });
  };
  await reject(service.view(other, botId));
  await reject(
    service.decide(other, {
      operation: "native_settings",
      botId,
      revision: 0,
      preferences: { mode: "execute", persistence: true, action: "none" },
    }),
  );
  await choose({ mode: "plan", persistence: true, action: "none" });
  await reject(
    service.decide(actor, {
      operation: "native_settings",
      botId,
      revision: 0,
      preferences: { mode: "execute", persistence: true, action: "none" },
    }),
  );
  const initial = await run();
  const view = service.view.bind(service);
  const entered = deferred<void>();
  const release = deferred<void>();
  service.view = async (...args) => {
    const result = await view(...args);
    entered.resolve();
    await release.promise;
    return result;
  };
  const denied = assert.rejects(
    service.prepare(lease(initial.id), "pending-at-handoff"),
    NativeAttemptLostError,
  );
  try {
    await Promise.race([
      entered.promise,
      denied.then(() => {
        throw new Error("Native preparation failed before the handoff fixture reached its barrier");
      }),
    ]);
    await db.run.update({
      where: { id: initial.id },
      data: { leaseOwner: "replacement", leaseFence: 2 },
    });
  } finally {
    service.view = view;
    release.resolve();
  }
  await denied;
  ok(
    (await db.agentWorkbenchRecord.count({
      where: { runId: initial.id, kind: "native_session" },
    })) === 0,
  );
  await db.run.update({ where: { id: initial.id }, data: { status: "cancelled" } });
  const first = await run();
  const firstAttempt = lease(first.id);
  const prep = await service.prepare(firstAttempt, "fingerprint");
  ok(prep.mode === "plan" && !prep.previous);
  await reject(service.prepare(firstAttempt, "fingerprint"));
  const concurrent = await run();
  await reject(service.prepare(lease(concurrent.id), "fingerprint"));
  await db.run.update({ where: { id: concurrent.id }, data: { status: "cancelled" } });
  await service.finish(firstAttempt, {
    completed: false,
    paused: true,
    threadId: "paused-thread",
    turnId: "question",
  });
  await reject(service.prepare(firstAttempt, "fingerprint"));
  const resumed = lease(first.id, 2, "offline-next");
  await db.run.update({
    where: { id: first.id },
    data: {
      status: "running",
      leaseFence: resumed.leaseFence,
      leaseOwner: resumed.leaseOwner,
    },
  });
  ok(!(await service.prepare(resumed, "fingerprint")).previous);
  await reject(
    service.finish(firstAttempt, { completed: true, threadId: "stale", turnId: "stale" }),
  );
  await reject(service.observe(firstAttempt, "files", { changedPaths: ["stale"] }));
  await reject(service.tool(firstAttempt, "workspace_read", { path: "workspace/policy.rost" }));
  ok(
    (await service.tool(resumed, "workspace_read", { path: "workspace/policy.rost" })).text ===
      "Private source",
  );
  await reject(service.tool(resumed, "shell", { command: "touch source" }));
  const claim = {
    schema: "rakazo/completion/v1",
    kind: "artifacts",
    outcome: "complete",
    message: "Draft files",
    deliverables: [{ path: "workspace/draft.xlsx", sha256: "a".repeat(64) }],
    evidence: [{ kind: "validation", path: "workspace/validation.json", sha256: "a".repeat(64) }],
  };
  await reject(service.receipt(firstAttempt, claim));
  ok((await service.receipt(resumed, claim)).status === "files_verified");
  const completionView = await service.view(actor, botId);
  const record = completionView.records.find((r) => r.kind === "native_completion");
  const completion = record?.payload;
  ok(
    completion &&
      typeof completion === "object" &&
      !Array.isArray(completion) &&
      completion.validationAssessment === "model_supplied_unverified" &&
      completion.policyApprovalGranted === false,
  );
  ok(
    (
      await service.receipt(resumed, {
        ...claim,
        deliverables: [{ path: "workspace/draft.xlsx", sha256: "b".repeat(64) }],
      })
    ).status === "needs_review",
  );
  await reject(service.receipt(resumed, { ...claim, deliverables: [] }));
  await createThreadMessage(db, {
    threadId: bot.thread!.id,
    botId,
    runId: first.id,
    role: "bot",
    blocks: [{ kind: "text", text: "The offline fixture turn is complete." }],
  });
  await service.finish(resumed, {
    completed: true,
    threadId: "native-thread",
    turnId: "native-turn",
  });
  await db.run.update({ where: { id: first.id }, data: { status: "completed" } });
  await choose({ mode: "execute", persistence: true, action: "fork" });
  const next = await run();
  const fork = await service.prepare(lease(next.id), "fingerprint");
  ok(fork.previous?.threadId === "native-thread" && fork.action === "fork" && fork.mode === "plan");
  ok((await service.view(actor, botId)).preferences.action === "none");
  await db.run.update({ where: { id: next.id }, data: { status: "cancelled" } });
  await service.finish(lease(next.id), {
    completed: true,
    threadId: "not-resumable",
    turnId: "cancelled",
  });
  const third = await run();
  ok(!(await service.prepare(lease(third.id), "fingerprint")).previous);
  await service.finish(lease(third.id), { completed: true, threadId: "n3", turnId: "v3" });
  await db.run.update({ where: { id: third.id }, data: { status: "failed" } });
  const failedParent = await run();
  ok(!(await service.prepare(lease(failedParent.id), "fingerprint")).previous);
  await service.finish(lease(failedParent.id), { completed: true, threadId: "n4", turnId: "v4" });
  await db.run.update({ where: { id: failedParent.id }, data: { status: "completed" } });
  const drift = await run();
  ok(!(await service.prepare(lease(drift.id), "new-fingerprint")).previous);
  await service.finish(lease(drift.id), { completed: false });
  await db.run.update({ where: { id: drift.id }, data: { status: "failed" } });
  await choose({ mode: "execute", persistence: true, action: "compact" });
  const noContext = await run();
  await reject(service.prepare(lease(noContext.id), "new-fingerprint"));
  await db.run.update({ where: { id: noContext.id }, data: { status: "cancelled" } });
  await choose({ mode: "execute", persistence: true, action: "none" });
  const beforeClear = await run();
  await service.prepare(lease(beforeClear.id), "clear-fingerprint");
  await service.finish(lease(beforeClear.id), {
    completed: true,
    threadId: "must-not-resurrect",
    turnId: "before-clear",
  });
  await db.run.update({ where: { id: beforeClear.id }, data: { status: "completed" } });
  await db.thread.update({
    where: { id: bot.thread!.id },
    data: { historyCompactionGeneration: { increment: 1 } },
  });
  const afterClear = await run();
  ok(!(await service.prepare(lease(afterClear.id), "clear-fingerprint")).previous);
  await service.finish(lease(afterClear.id), { completed: false });
  await db.run.update({ where: { id: afterClear.id }, data: { status: "cancelled" } });

  const scheduler = {
    prisma: db,
    jobs: { enqueue: async () => {} },
    events: {},
  } as unknown as Parameters<typeof claimRunAttempt>[0];
  const publisher = new RunJobPublisher(
    db,
    scheduler.jobs as ConstructorParameters<typeof RunJobPublisher>[1],
    new RunStarter(new InMemoryRealtimeFanout()),
  );
  const assertIgnoresWake = async (runId: string) => {
    await publisher.enqueue(runContinueJob(runId));
    const waiting = await db.run.findUniqueOrThrow({ where: { id: runId } });
    assert.equal(await claimRun(scheduler, waiting, "old-wake"), undefined);
    assert.deepEqual(
      await db.run.findUniqueOrThrow({
        where: { id: runId },
        select: { status: true, leaseFence: true, wakeAt: true },
      }),
      { status: "waiting_input", leaseFence: 1, wakeAt: null },
    );
    return waiting;
  };
  // Let the manager respond before the first native worker writes its pause record.
  for (const switchComputer of [false, true]) {
    const fast = await run();
    const fastAttempt = lease(fast.id);
    await service.prepare(fastAttempt, "approval-handoff");
    const priorAttempt = await db.attempt.create({
      data: { runId: fast.id, fence: fastAttempt.leaseFence, status: "running" },
    });
    const effect = await db.externalEffect.create({
      data: {
        runId: fast.id,
        spaceId: actor.spaceId,
        idempotencyKey: `native-approval-${fast.id}`,
        kind: "shell",
        status: "intended",
        request: {},
      },
    });
    const threadId = bot.thread!.id;
    ok(
      await pauseRunForInput(db, {
        spaceId: actor.spaceId,
        threadId,
        botId,
        ...fastAttempt,
        attemptId: priorAttempt.id,
        blocks: [
          {
            kind: "ask",
            text: "Allow fixture action?",
            status: "pending",
            approvalEffectId: effect.id,
            actions: [
              { id: "allow", label: "Allow" },
              { id: "deny", label: "Deny" },
            ],
          },
        ],
      }),
    );
    const card = await db.message.findFirstOrThrow({ where: { runId: fast.id, role: "bot" } });
    const answer = {
      spaceId: actor.spaceId,
      threadId,
      runId: fast.id,
      messageId: card.id,
      answer: "allow",
    };
    ok(!(await answerRunInput(db, { ...answer, answeredByUserId: other.userId })));
    assert.deepEqual(
      await db.run.findUniqueOrThrow({
        where: { id: fast.id },
        select: { status: true, checkpoint: true },
      }),
      { status: "waiting_input", checkpoint: null },
    );
    await assertIgnoresWake(fast.id);
    ok(await answerRunInput(db, { ...answer, answeredByUserId: actor.userId }));
    ok(!(await answerRunInput(db, { ...answer, answeredByUserId: actor.userId })));
    const queued = await db.run.findUniqueOrThrow({ where: { id: fast.id } });
    assert.equal(queued.status, "queued");
    assert.equal(queued.checkpoint, "protected-input-answered:1");
    let fresh = queued;
    if (switchComputer) {
      await db.bot.update({ where: { id: botId }, data: { computerSwitching: true } });
      try {
        assert.equal(
          await claimRunAttempt(scheduler, { ...queued, routine: null }, "setup-worker"),
          undefined,
        );
      } finally {
        await db.bot.update({ where: { id: botId }, data: { computerSwitching: false } });
      }
      fresh = await db.run.update({ where: { id: fast.id }, data: { wakeAt: null } });
      assert.equal(fresh.status, "queued");
      assert.equal(fresh.leaseFence, 2);
      assert.equal(fresh.checkpoint, queued.checkpoint);
      assert.equal(await db.attempt.count({ where: { runId: fast.id, fence: 2 } }), 0);
      assert.equal(await claimRun(scheduler, queued, "stale-queue-reader"), undefined);
    }
    const claimed = await claimRun(scheduler, fresh, "fast-worker");
    assert.ok(claimed);
    assert.equal(claimed.current.checkpoint, null);
    const resumedFast = lease(fast.id, claimed.fence, "fast-worker");
    ok(
      (await service.prepare(resumedFast, "approval-handoff", fresh.checkpoint)).previous === null,
    );
    await reject(service.finish(fastAttempt, { completed: false, paused: true }));
    ok(
      (await db.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).status ===
        "approved",
    );
    if (switchComputer) {
      // Once the native session reserves the turn, the accepted answer cannot reopen it again.
      ok(
        await requeueInterruptedRun(
          scheduler,
          fast.id,
          resumedFast.leaseOwner,
          resumedFast.leaseFence,
        ),
      );
      const replay = await db.run.findUniqueOrThrow({ where: { id: fast.id } });
      assert.equal(replay.checkpoint, null);
      const replayClaim = await claimRun(scheduler, replay, "interrupted-replay");
      assert.ok(replayClaim);
      await assert.rejects(
        service.prepare(
          lease(fast.id, replayClaim.fence, "interrupted-replay"),
          "approval-handoff",
          fresh.checkpoint,
        ),
        /^Error: ROST_NATIVE_INTERRUPTED:/,
      );
    } else {
      await service.finish(resumedFast, { completed: false });
    }
    await db.run.update({ where: { id: fast.id }, data: { status: "cancelled" } });
  }

  // Native questions normally finish the CLI pause before exposing the card.
  const question = await run();
  const owner = lease(question.id);
  await service.prepare(owner, "native-question");
  await service.finish(owner, { completed: false, paused: true });
  const threadId = bot.thread!.id;
  const attempt = await db.attempt.create({
    data: { runId: question.id, fence: owner.leaseFence, status: "running" },
  });
  ok(
    await pauseRunForInput(db, {
      spaceId: actor.spaceId,
      threadId,
      botId,
      ...owner,
      attemptId: attempt.id,
      blocks: [{ kind: "ask", text: "Which direction?", status: "pending" }],
    }),
  );
  const staleQuestion = await assertIgnoresWake(question.id);
  const card = await db.message.findFirstOrThrow({ where: { runId: question.id, role: "bot" } });
  ok(
    await answerRunInput(db, {
      spaceId: actor.spaceId,
      threadId,
      runId: question.id,
      messageId: card.id,
      answeredByUserId: actor.userId,
      answer: "Keep the plan",
    }),
  );
  await publisher.enqueue(runContinueJob(question.id));
  const queuedWake = await db.run.findUniqueOrThrow({ where: { id: question.id } });
  assert.ok(queuedWake.wakeAt);
  assert.equal(await claimRun(scheduler, staleQuestion, "late-old-wake"), undefined);
  const queuedQuestion = await db.run.findUniqueOrThrow({ where: { id: question.id } });
  assert.deepEqual(queuedQuestion.wakeAt, queuedWake.wakeAt);
  const claimedQuestion = await claimRun(scheduler, queuedQuestion, "answer-worker");
  assert.ok(claimedQuestion);
  const continuedQuestion = lease(question.id, claimedQuestion.fence, "answer-worker");
  ok((await service.prepare(continuedQuestion, "native-question")).previous === null);
  await service.finish(continuedQuestion, { completed: false });
  await db.run.update({ where: { id: question.id }, data: { status: "cancelled" } });

  // Preserve the generic scheduler's explicit-wake behavior for non-native runs.
  const generic = await run();
  const waiting = await db.run.update({
    where: { id: generic.id },
    data: { status: "waiting_input", leaseOwner: null },
  });
  await publisher.enqueue(runContinueJob(waiting.id));
  ok(await claimRun(scheduler, waiting, "generic-wake"));
  await db.run.update({ where: { id: generic.id }, data: { status: "cancelled" } });
  return checks;
}
