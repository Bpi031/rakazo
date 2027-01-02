import { describe, expect, it } from "vitest";
import { setupLeaves } from "./leave-connector.test-support.js";
import { leaveScope } from "./leave-scope.js";

describe("leave tool authorization scope", () => {
  it("uses the executor's private user-started conversation rather than model arguments", async () => {
    const { store, context, db } = await setupLeaves();
    expect(await leaveScope(store, context)).toMatchObject({
      userId: "owner",
      spaceId: "space",
      botId: "bot",
      runId: "run",
      threadId: "thread",
      sourceMessageId: "source",
      generation: 3,
    });
    expect(db.run.findFirst).toHaveBeenLastCalledWith({
      where: {
        id: context.runId,
        userId: context.userId,
        spaceId: context.spaceId,
        botId: context.botId,
        trigger: { in: ["user", "follow_up"] },
        status: "running",
        delegatedFromRunId: null,
        routineId: null,
        space: { deletingAt: null },
        bot: { userId: context.userId, spaceId: context.spaceId, archivedAt: null },
        thread: {
          spaceId: context.spaceId,
          userId: context.userId,
          botId: context.botId,
          groupId: null,
          externalConversationId: null,
          helperBotId: null,
          checkpointBlocked: false,
        },
      },
      select: expect.any(Object),
    });
    expect(db.message.findFirst).toHaveBeenLastCalledWith({
      where: {
        id: "source",
        threadId: "thread",
        branchId: null,
        authorUserId: context.userId,
        role: "user",
      },
      select: expect.any(Object),
    });
  });

  it("lets secretaries submit without granting approval or directory management", async () => {
    const { store, state, context } = await setupLeaves();
    state.roles.owner = "secretary";
    await store.put("directory", state);
    expect(await leaveScope(store, context)).toMatchObject({
      rights: { canProxy: true, canReview: false, canManageDirectory: false },
    });
  });

  it("lets an approver use leave tools without becoming a directory manager", async () => {
    const { store, state, context } = await setupLeaves();
    state.roles.owner = "approver";
    await store.put("directory", state);
    expect(await leaveScope(store, context)).toMatchObject({
      rights: { canProxy: true, canReview: true, canManageDirectory: false },
    });
  });

  it("does not turn directory maintenance into leave submission authority", async () => {
    const { store, state, context } = await setupLeaves();
    state.roles.owner = "maintainer";
    await store.put("directory", state);
    expect(await leaveScope(store, context)).toBeUndefined();
  });

  it("does not retain a hospital role after Space membership is removed", async () => {
    const { store, context, db } = await setupLeaves();
    db.spaceMember.findUnique.mockResolvedValue(null);
    expect(await leaveScope(store, context)).toBeUndefined();
  });

  it("refuses a suspended team member even when the hospital role still grants access", async () => {
    const { store, context, db } = await setupLeaves();
    db.teamMemberControl.findUnique.mockResolvedValue({ state: "suspended" });
    expect(await leaveScope(store, context)).toBeUndefined();
  });

  it("never queries another Space or an aborted execution", async () => {
    const { store, context, db, abort } = await setupLeaves();
    db.hospitalRecord.findUnique.mockClear();
    expect(await leaveScope(store, { ...context, spaceId: "other-space" })).toBeUndefined();
    abort.abort();
    expect(await leaveScope(store, context)).toBeUndefined();
    expect(db.hospitalRecord.findUnique).not.toHaveBeenCalled();
  });

  it("requires a current run and the same branch checkpoint", async () => {
    const { store, context, db, run } = await setupLeaves();
    db.run.findFirst.mockResolvedValueOnce(null);
    expect(await leaveScope(store, context)).toBeUndefined();
    run.thread.activeBranchId = "other-branch";
    expect(await leaveScope(store, context)).toBeUndefined();
    run.thread.activeBranchId = null;
    run.thread.checkpointGeneration++;
    expect(await leaveScope(store, context)).toBeUndefined();
  });

  it("requires an active installation without treating an older generation as current", async () => {
    const { store, context } = await setupLeaves();
    await store.put("app-installation", { active: false, generation: 3 });
    expect(await leaveScope(store, context)).toBeUndefined();
    await store.put("app-installation", { active: true, generation: 4 });
    expect(await leaveScope(store, context)).toMatchObject({ generation: 4 });
  });

  it("does not infer private user intent from missing or malformed source text", async () => {
    const { store, context, db, source } = await setupLeaves();
    db.message.findFirst.mockResolvedValueOnce(null);
    expect(await leaveScope(store, context)).toBeUndefined();
    source.blocks = [{ kind: "text", text: 42 }];
    expect(await leaveScope(store, context)).toBeUndefined();
    source.blocks = [{ kind: "text", text: "   " }];
    expect(await leaveScope(store, context)).toBeUndefined();
  });

  it("rejects channel provenance and source rows that lost a provenance block", async () => {
    const { store, context, source } = await setupLeaves();
    source.blocks.push({ kind: "channel_message" });
    expect(await leaveScope(store, context)).toBeUndefined();
    source.blocks = [{ kind: "text", text: "Record this leave" }, {}];
    expect(await leaveScope(store, context)).toBeUndefined();
  });
});
