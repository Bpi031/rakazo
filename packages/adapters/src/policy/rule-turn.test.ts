import { afterEach, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { managedToolHandlers, managedTools } from "../runs/tools/run-tools-managed.js";
import { teamDigest } from "../teams/team-policy.js";
import { PolicyWorkflow } from "./policy-workflow.js";
import { reviewedRuleFingerprint } from "./rule-delta.js";
import type { RuleTurn } from "./rule-intent.js";
import { noteRuleTool, ruleIntent } from "./rule-intent.js";
import { blocksRuleStorage, rosterMemoryContext, usesRosterStorage } from "./rule-storage.js";
import { ruleTasksBlockRun } from "./rule-task-records.js";
import {
  beginRuleTurn,
  claimRuleCorrection,
  handleRuleTask,
  recordRuleNote,
  ruleTurnSummary,
  trackRuleResult,
} from "./rule-turn.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function fixture() {
  const findMany = vi.fn().mockResolvedValue([]);
  const persist = vi.fn().mockResolvedValue({ count: 1 });
  const agentWorkbenchRecord = {
    findMany,
    createMany: ({ data }: { data: object[] }) => persist(data[0]),
    updateMany: ({ where, data }: { where: object; data: object }) =>
      persist({ ...where, ...data }),
  };
  const ctx = {
    state: { approval: {} },
    bot: { profile: "roster", userId: "owner" },
    tools: { offered: [{ name: "policy_workflow" }] },
    thread: { groupId: null },
    source: { messagingChannelRun: false },
    runId: "run",
    run: {
      userId: "owner",
      spaceId: "space",
      botId: "bot",
      threadId: "thread",
      branchId: "branch",
      checkpointGeneration: 1,
      trigger: "user",
    },
    deps: { prisma: { agentWorkbenchRecord } },
  } as unknown as RunContext;
  return { ctx, findMany, persist };
}
it("uses the single-turn ceiling only for the original private roster message", async () => {
  const { ctx } = fixture();
  ctx.run.sourceMessageId = "message";
  const grant = vi
    .spyOn(PolicyWorkflow.prototype, "chatRerun")
    .mockResolvedValueOnce({ reviewId: "a".repeat(64), minutes: 60 })
    .mockResolvedValue(undefined);
  expect(await beginRuleTurn(ctx, "message", "rerun")).toContain("3600 seconds total");
  expect(await beginRuleTurn(ctx, "message", "rerun")).toContain("Do not launch from history");
  await beginRuleTurn(ctx, "steering", "rerun");
  ctx.state.ruleTurn = undefined;
  ctx.run.trigger = "follow_up";
  await beginRuleTurn(ctx, "message", "rerun");
  expect(grant).toHaveBeenCalledTimes(2);
});
it("leaves the work open when the agent writes only Markdown and memory", async () => {
  const { ctx, persist } = fixture();
  await beginRuleTurn(
    ctx,
    "message",
    "Please add a Tier 2 weekend G priority and a Tier 3 weekend G target.",
  );
  const edit = ctx.state.ruleTurn!;
  expect(
    noteRuleTool(edit, "write_file", {
      ok: true,
      path: "workspace/rules/on_call_standing_rules.md",
    }),
  ).toBe(true);
  expect(noteRuleTool(edit, "remember", { ok: true })).toBe(true);
  await recordRuleNote(ctx);
  expect(await ruleTurnSummary(ctx)).toContain("Recorded only");
  expect(persist).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: "recorded",
      userId: "owner",
      spaceId: "space",
      botId: "bot",
      payload: expect.objectContaining({
        messageId: "message",
        review: null,
      }),
    }),
  );
  expect(persist.mock.calls[0]?.[0]).toMatchObject({ runId: "run" });
  expect(JSON.stringify(persist.mock.calls)).not.toContain("weekend G");
});
it("lets the model plan a declarative senior-round change and link a later scope message", async () => {
  const { ctx, persist, findMany } = fixture();
  await beginRuleTurn(
    ctx,
    "senior-rounds",
    "For On call Senior, no Sunday/PH round should be assigned to them",
  );
  expect(ctx.state.ruleTurn?.intent).toBe("unknown");
  const plan = {
    operation: "plan",
    target: "monthly_roster",
    from: "2027-01",
    waitingInputs: false,
  };
  const task = await handleRuleTask(ctx, plan);
  expect(task).toMatchObject({ status: "open" });
  const saved = persist.mock.lastCall![0];
  findMany.mockResolvedValue([saved]);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-01", "a".repeat(64))).toBe(true);

  ctx.state.ruleTurn = undefined;
  await beginRuleTurn(ctx, "scope", "This month only");
  const update = vi.fn().mockResolvedValue({ count: 1 });
  Object.assign(ctx.deps.prisma, {
    $transaction: (callback: (tx: object) => unknown) =>
      callback({ agentWorkbenchRecord: { updateMany: update } }),
  });
  await expect(
    handleRuleTask(ctx, { ...plan, taskId: saved.id, through: "2027-01" }),
  ).resolves.toMatchObject({ status: "open", taskId: saved.id });
  expect(update.mock.calls[0]?.[0].data.payload).toMatchObject({
    messageId: "senior-rounds",
    revisions: ["scope"],
    through: "2027-01",
    review: null,
  });
  expect(await ruleTurnSummary(ctx)).not.toMatch(/applied|approved/i);
});

it("blocks an unresolved task even before the model has identified its executable target", async () => {
  const { ctx, persist, findMany } = fixture();
  await beginRuleTurn(ctx, "new-rule", "Add a standby rule.");
  findMany.mockResolvedValue([persist.mock.lastCall![0]]);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-01", "a".repeat(64))).toBe(true);
  findMany.mockResolvedValue([]);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-01", "a".repeat(64))).toBe(false);
});

it.each([
  ["Gemini via managed Codex", "codex"],
  ["GPT via managed Codex", "codex"],
  ["Claude Code via Pi", "pi"],
])("replays a future TKO-style rule through the %s host tool surface", async (_, runtime) => {
  const { ctx, persist, findMany } = fixture();
  Object.assign(ctx, { trust: { receivedOutsideMessage: async () => false } });
  ctx.tools.offered = managedTools({
    runtime,
    direct: true,
    roster: true,
    privateRoster: true,
    completion: false,
  });
  await beginRuleTurn(
    ctx,
    "feb-request",
    "From February 2027, those on Senior should not cover Sunday or public holiday rounds.",
  );
  const planCall = {
    name: "roster_rule_tasks",
    args: { operation: "plan", target: "monthly_roster", from: "2027-02", waitingInputs: true },
    finish: (value: unknown) => value,
  } as unknown as ToolCall;
  await expect(managedToolHandlers.roster_rule_tasks!(ctx, planCall)).resolves.toMatchObject({
    status: "scheduled",
  });
  const saved = persist.mock.lastCall![0];
  findMany.mockResolvedValue([saved]);
  expect(
    blocksRuleStorage(ctx.state.ruleTurn, "write_file", {
      path: "workspace/rules/standing_rules.md",
    }),
  ).toBe(true);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "a".repeat(64))).toBe(true);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-01", "a".repeat(64))).toBe(false);
  expect(await ruleTurnSummary(ctx)).toContain("still needs to be checked in the roster rules");
});
it("resumes only one verified pending task on this checkpoint branch", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(ctx, "first", "Please add a weekend G constraint.");
  const task = persist.mock.calls[0]?.[0];
  expect(task).toBeDefined();
  findMany.mockResolvedValue([task]);
  ctx.state.ruleTurn = undefined;
  expect(await beginRuleTurn(ctx, "later", "Continue the rule edit")).toContain("unchecked");
  expect(ctx.state.ruleTurn).toMatchObject({
    intent: "edit",
    messageId: "first",
  });
  ctx.state.ruleTurn = undefined;
  findMany.mockResolvedValue([task, { ...task, id: "another" }]);
  await beginRuleTurn(ctx, "ambiguous", "Continue the rule edit");
  expect(ctx.state.ruleTurn).toMatchObject({ messageId: "ambiguous" });
  findMany.mockResolvedValue([task]);
  ctx.state.ruleTurn = undefined;
  ctx.run.checkpointGeneration = 2;
  await beginRuleTurn(ctx, "rollback", "Continue the rule edit");
  expect(ctx.state.ruleTurn).toMatchObject({ messageId: "rollback" });
});
it("discards a late review result when steering changes the scope mid-check", async () => {
  const { ctx } = fixture();
  Object.assign(ctx, { trust: { receivedOutsideMessage: async () => false } });
  Object.assign(ctx.deps, { runtime: { describe: () => ({ id: "codex" }) } });
  await beginRuleTurn(ctx, "original", "Add a weekend G rule");
  const review = vi.spyOn(PolicyWorkflow.prototype, "agent").mockImplementation(async () => {
    await beginRuleTurn(ctx, "scope", "this month only");
    return {
      status: "pending",
      id: "a".repeat(64),
      ruleIds: ["weekend_g"],
      policyApprovalGranted: false,
      solveStarted: false,
      action: "pending",
    };
  });
  const call = {
    name: "policy_workflow",
    args: { operation: "review", purpose: "rule_change" },
    effectKey: "test",
    finish: (result: unknown) => result,
  } as unknown as ToolCall;
  try {
    expect(await managedToolHandlers.policy_workflow!(ctx, call)).toMatchObject({
      status: "revision_required",
      solveStarted: false,
    });
    expect(ctx.state.ruleTurn?.review).toBeUndefined();
  } finally {
    review.mockRestore();
  }
});
it("retains the edit if an unrelated steering message arrives", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "first", "Add a hard rule");
  await beginRuleTurn(ctx, "second", "thanks");
  expect(ctx.state.ruleTurn).toMatchObject({
    intent: "edit",
    messageId: "first",
  });
  expect(await ruleTurnSummary(ctx)).toContain("still open");
});
it("does not count a bare .rost file or a stale pre-steering review as checked", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "m1", "Update the roster rule");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, checked);
  expect(ctx.state.ruleTurn?.review?.id).toBe(checked.id);
  await beginRuleTurn(ctx, "m2", "更改規則，取消假期配額");
  noteRuleTool(ctx.state.ruleTurn!, "write_file", {
    ok: true,
    path: "workspace/draft.rost",
  });
  expect(ctx.state.ruleTurn?.review).toBeUndefined();
  expect(await ruleTurnSummary(ctx)).toContain("Draft only");
});
it("excludes general, member, routine and disabled-tool turns", async () => {
  for (const modify of [
    (c: RunContext) => {
      c.bot.profile = "general";
    },
    (c: RunContext) => {
      c.run.userId = "other";
    },
    (c: RunContext) => {
      c.run.trigger = "routine";
    },
    (c: RunContext) => {
      c.tools.offered = [];
    },
  ]) {
    const { ctx, findMany, persist } = fixture();
    modify(ctx);
    await beginRuleTurn(ctx, "message", "Add a hard rule");
    expect(ctx.state.ruleTurn).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  }
});
it("separates month-only edits from future notes, explanations and export layout", () => {
  expect(ruleIntent("Set this rule this month only")).toBe("edit");
  expect(ruleIntent("Add a rule for future months only")).toBe("edit");
  expect(ruleIntent("Why did the rule change?")).toBe("other");
  expect(ruleIntent("Change the spreadsheet layout rules")).toBe("other");
});
it.each([
  ["Edit this roster rule", "edit"],
  ["Add a weekend G rule, do not change any other rules", "edit"],
  ["Do not change the rest rule, but increase the B quota", "edit"],
  ["Explain the rule then remove the Tier 2 quota", "edit"],
  ["Do not change the quota. Update Excel formatting only.", "other"],
  ["Do not change this rule, just explain it", "other"],
  ["No more weekend G calls for AC1 this month", "edit"],
  ["Change the quota and Excel formatting", "edit"],
  ["取消這條規則，只做記錄", "notes"],
  ["Please do not remove the call rule", "other"],
  ["Please update the Excel formatting, leave the rules unchanged", "other"],
  ["這個月禁止週末 G 更", "edit"],
  ["Please add a new rule for next month only", "edit"],
])("classifies %s before treating a memory save as a draft request", (text, intent) => {
  const turn: RuleTurn = { messageId: "message", intent: ruleIntent(text) };
  expect(turn.intent).toBe(intent);
  expect(noteRuleTool(turn, "remember", { ok: true })).toBe(intent === "edit");
});
it("does not continue a draft when steering explicitly changes the request to notes only", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "first", "Add a hard weekend G rule");
  await beginRuleTurn(ctx, "second", "Actually, just remember this for future months.");
  expect(noteRuleTool(ctx.state.ruleTurn!, "remember", { ok: true })).toBe(false);
  expect(await ruleTurnSummary(ctx)).toContain("Note saved");
});
const checked = {
  id: "a".repeat(64),
  status: "approved",
  ruleIds: ["min_staff"],
};
const review = {
  operation: "review",
  purpose: "rule_change",
  ruleIds: ["min_staff"],
  policy: "workspace/case/draft.rost",
  workingDirectory: "workspace/case",
  baseline: "workspace/case/base.rost",
  baselineWorkingDirectory: "workspace/case",
  reason: "Update minimum staffing",
};
const watched = { operation: "status", id: checked.id, jobOut: "case/job" };
const validated = { ...checked, revisionEvidence: "validated" };

it("reminds the agent of missing review after a draft, even when tools were replayed", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "message", "Add a hard rule.");
  const edit = ctx.state.ruleTurn;
  expect(await trackRuleResult(ctx, edit, "remember", {}, { ok: true })).toMatchObject({
    policyChange: "recorded_only",
  });
  await trackRuleResult(ctx, edit, "write_file", {}, { ok: true, path: "case/draft.rost" });
  expect(await trackRuleResult(ctx, edit, "remember", {}, { ok: true })).toMatchObject({
    policyChange: "draft_only",
  });
  expect(await ruleTurnSummary(ctx)).toContain("Draft only");
  const verify = vi
    .spyOn(PolicyWorkflow.prototype, "turnStatus")
    .mockImplementation(vi.fn().mockResolvedValue(checked));
  await trackRuleResult(ctx, edit, "policy_workflow", review, checked);
  expect(await ruleTurnSummary(ctx)).toContain(
    "could not confirm that this draft covers your requested change",
  );
  expect(verify).toHaveBeenCalledOnce();
});
it("does not attribute another rule set's replay to this turn", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "message", "Update the minimum staff rule");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, {
    ...checked,
    ruleIds: ["other"],
  });
  expect(ctx.state.ruleTurn?.review).toBeUndefined();
  expect(await ruleTurnSummary(ctx)).toContain("still open");
});
it("rejects a replayed approval when the draft is no longer current", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "message", "Change the weekend B quota");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, checked);
  vi.spyOn(PolicyWorkflow.prototype, "turnStatus").mockImplementation(
    vi.fn().mockResolvedValue({ ...checked, status: "stale" }),
  );
  expect(await ruleTurnSummary(ctx)).toContain("Draft only");
});
it("replaces the previous month range and ignores duplicate steering messages", async () => {
  const { ctx, persist } = fixture();
  await beginRuleTurn(ctx, "first", "Add a standby rule for January 2027 only.");
  await beginRuleTurn(ctx, "next", "Change the standby rule from February 2027 onward.");
  expect(ctx.state.ruleTurn?.task?.from).toBe("2027-02");
  expect(ctx.state.ruleTurn?.task?.through).toBeUndefined();
  await beginRuleTurn(ctx, "limit", "This month only");
  expect(persist.mock.lastCall![0].payload).toMatchObject({
    messageId: "first",
    from: "2027-02",
    through: "2027-02",
    revisions: ["next", "limit"],
  });
  await beginRuleTurn(ctx, "next", "Change the standby rule from February 2027 onward.");
  expect(persist).toHaveBeenCalledTimes(3);
});

it("does not apply a completed approval check to a correction made while waiting", async () => {
  const { ctx, persist } = fixture();
  await beginRuleTurn(ctx, "first", "Change the minimum staff rule from January 2027 onward");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, checked);
  ctx.state.ruleTurn!.task!.evidence = {
    review: checked.id,
    month: "2027-01",
    ruleIds: checked.ruleIds,
    fingerprint: "c".repeat(64),
  };
  vi.spyOn(PolicyWorkflow.prototype, "turnStatus").mockImplementation(
    vi.fn(async () => {
      await beginRuleTurn(ctx, "limit", "This month only");
      return checked;
    }),
  );
  expect(await ruleTurnSummary(ctx)).toContain("still open");
  expect(persist.mock.lastCall![0]).toMatchObject({
    status: "draft",
    payload: {
      from: "2027-01",
      through: "2027-01",
      review: null,
      revisions: ["limit"],
    },
  });
  expect(persist.mock.lastCall![0].payload.evidence).toBeUndefined();
});

it("keeps a rejected rule open even when a replayed approval had earlier job evidence", async () => {
  const { ctx, persist } = fixture();
  await beginRuleTurn(ctx, "message", "Change the weekend B quota");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, checked);
  ctx.state.ruleTurn!.task!.evidence = {
    review: checked.id,
    month: "2027-01",
    ruleIds: checked.ruleIds,
    fingerprint: "b".repeat(64),
  };
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", watched, validated);
  vi.spyOn(PolicyWorkflow.prototype, "turnStatus").mockImplementation(
    vi.fn().mockResolvedValue({ ...checked, status: "rejected" }),
  );
  expect(await ruleTurnSummary(ctx)).toContain("Revision rejected");
  expect(persist.mock.lastCall![0]).toMatchObject({
    status: "draft",
    payload: { review: null },
  });
  expect(persist.mock.lastCall![0].payload.evidence).toBeUndefined();
});

it("reports a matching job even during a rule edit, never a different review", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "message", "Change the weekend B quota");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", review, checked);
  ctx.state.ruleTurn!.task = {
    target: "monthly_roster",
    evidence: {
      review: checked.id,
      month: "2027-01",
      ruleIds: checked.ruleIds,
      fingerprint: "a".repeat(64),
    },
  };
  const verify = vi
    .spyOn(PolicyWorkflow.prototype, "turnStatus")
    .mockImplementation(vi.fn().mockResolvedValueOnce(checked).mockResolvedValueOnce(validated));
  const different = "b".repeat(64);
  await trackRuleResult(
    ctx,
    ctx.state.ruleTurn,
    "policy_workflow",
    { ...watched, id: different },
    { ...validated, id: different },
  );
  expect(await ruleTurnSummary(ctx)).toContain("checked and approved");
  expect(verify).toHaveBeenCalledWith(ctx.run, checked.id, undefined, ctx.state.ruleTurn?.review);
  await trackRuleResult(ctx, ctx.state.ruleTurn, "policy_workflow", watched, validated);
  expect(await ruleTurnSummary(ctx)).toContain("Roster validated");
  expect(verify).toHaveBeenLastCalledWith(
    ctx.run,
    checked.id,
    watched.jobOut,
    ctx.state.ruleTurn?.review,
  );
});
it("rechecks a stored job reference instead of caching its validation result", async () => {
  const { ctx } = fixture();
  expect(await ruleTurnSummary(ctx)).toBeUndefined();
  await trackRuleResult(ctx, undefined, "policy_workflow", watched, validated);
  expect(ctx.state.reviewJob).toEqual({ id: checked.id, jobOut: "case/job" });
  const results = vi
    .fn()
    .mockResolvedValueOnce({ ...checked, revisionEvidence: "applied" })
    .mockResolvedValueOnce({ ...checked, status: "stale" });
  vi.spyOn(PolicyWorkflow.prototype, "turnStatus").mockImplementation(results);
  expect(await ruleTurnSummary(ctx)).toContain("has not been confirmed");
  expect(await ruleTurnSummary(ctx)).toContain("Run not verified");
});
it("does not accept a rule change from a notes-only turn", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(ctx, "message", "Just remember this rule for next month");
  Object.assign(ctx, { trust: { receivedOutsideMessage: async () => false } });
  const agent = vi.spyOn(PolicyWorkflow.prototype, "agent");
  const call = {
    name: "policy_workflow",
    args: review,
    effectKey: "test",
    finish: (result: unknown) => result,
  } as unknown as ToolCall;
  expect(await managedToolHandlers.policy_workflow!(ctx, call)).toMatchObject({
    solveStarted: false,
  });
  expect(agent).not.toHaveBeenCalled();
});

const sundayRule =
  "Add a high weight tier 1 soft rule <= 2 sunday rounds for all doctors if possible, starting from Feb 2027";

it("queues the TKO Sunday rule from February onward and retrieves both dates' applicable tasks", async () => {
  const { ctx, persist, findMany } = fixture();
  await beginRuleTurn(ctx, "feb", sundayRule);
  expect(await ruleTurnSummary(ctx)).toContain("queued for 2027-02");
  const february = persist.mock.lastCall![0];
  expect(february.payload).toMatchObject({
    target: "monthly_roster",
    from: "2027-02",
  });
  expect(february.payload.through).toBeUndefined();
  ctx.state.ruleTurn = undefined;
  await beginRuleTurn(ctx, "second", "Add a standby rule for February 2027 only.");
  const second = persist.mock.lastCall![0];
  findMany.mockResolvedValue([february, second]);
  ctx.state.ruleTurn = undefined;
  expect(
    await beginRuleTurn(ctx, "feb-build", "Build the February 2027 roster from the uploads"),
  ).toContain("Open rule tasks: 2");
  ctx.state.ruleTurn = undefined;
  expect(await beginRuleTurn(ctx, "jan-build", "Build the January 2027 roster")).toBeUndefined();
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-01", "a".repeat(64))).toBe(false);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "a".repeat(64))).toBe(true);
});

it("does not misroute a paired-ward rule or allow its scope to be relabeled", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(
    ctx,
    "ward",
    "Update: Paired Ward BPT first should be Paired Ward BPT and ROT first if the original owner is off or blank, otherwise fill it with the original owner.",
  );
  expect(ctx.state.ruleTurn?.task?.target).toBe("ward_allocation");
  expect(
    await handleRuleTask(ctx, {
      operation: "plan",
      target: "monthly_roster",
      waitingInputs: false,
    }),
  ).toMatchObject({ status: "scope_conflict" });
  await trackRuleResult(ctx, ctx.state.ruleTurn, "remember", {}, { ok: true });
  expect(await ruleTurnSummary(ctx)).toContain(
    "could not verify the change in the ward assignment rules",
  );
  findMany.mockResolvedValue([persist.mock.lastCall![0]]);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "a".repeat(64))).toBe(false);
  expect(await claimRuleCorrection(ctx)).toBe(false);
});

it("keeps a declarative ward exception open until its own model can be verified", async () => {
  const { ctx, persist, findMany } = fixture();
  const text =
    "The original portion rule has one exception when the senior works Saturday and covers the junior's subspecialty beds.";
  await beginRuleTurn(ctx, "exception", text);
  const edit = ctx.state.ruleTurn!;
  expect(edit).toMatchObject({ intent: "edit", task: { target: "ward_allocation" } });
  expect(blocksRuleStorage(edit, "write_file", { path: "workspace/draft.md" })).toBe(true);
  edit.storageRefused = true;
  expect(await claimRuleCorrection(ctx)).toBe(false);
  expect(await ruleTurnSummary(ctx)).toContain(
    "could not verify the change in the ward assignment rules",
  );
  findMany.mockResolvedValue([persist.mock.lastCall![0]]);
  ctx.state.ruleTurn = undefined;
  expect(await beginRuleTurn(ctx, "later", "Prepare the ward assignments")).toContain(
    "Open rule tasks: 1",
  );
  expect(ruleIntent("Explain why the original portion rule has one exception")).toBe("other");
  expect(ruleIntent("Does this ward rule have an exception?")).toBe("other");
  expect(ruleIntent("If the owner works, assign the original portion to them")).toBe("edit");
});

it("does not divert a monthly call change merely because an input is a ward workbook", async () => {
  const { ctx } = fixture();
  await beginRuleTurn(
    ctx,
    "monthly",
    "Change the call quota for April 2027 using the Ward Assignment Excel.",
  );
  expect(ctx.state.ruleTurn?.task).toMatchObject({ target: "monthly_roster", from: "2027-04" });
});

it("refuses parallel rule books and policy memory without disabling preferences or Rost drafts", () => {
  const edit: RuleTurn = { intent: "edit", messageId: "rule" };
  expect(blocksRuleStorage(undefined, "write_file", { path: "workspace/./rules/ward.MD" })).toBe(
    true,
  );
  expect(blocksRuleStorage(edit, "write_file", { path: "workspace/rules/draft.rost" })).toBe(false);
  expect(
    blocksRuleStorage(undefined, "write_file", {
      path: "workspace/report.md",
      content: "Service summary",
    }),
  ).toBe(false);
  expect(
    blocksRuleStorage(edit, "remember", {
      operations: [{ action: "add", content: "Maximum two per week" }],
    }),
  ).toBe(true);
  expect(
    blocksRuleStorage(undefined, "remember", {
      shared: true,
      operations: [
        { action: "add", content: "Prefer Excel" },
        { action: "replace", content: "Weekend round quota: two" },
      ],
    }),
  ).toBe(true);
  expect(
    blocksRuleStorage(undefined, "save_memory", {
      content: "Original portion belongs to its owner",
    }),
  ).toBe(true);
  expect(
    blocksRuleStorage(undefined, "remember", {
      operations: [{ action: "add", content: "Prefer Excel and a 60 minute time limit" }],
    }),
  ).toBe(false);
  expect(
    blocksRuleStorage(edit, "remember", {
      operations: [{ action: "remove", old_text: "Old quota" }],
    }),
  ).toBe(false);
});

it("filters old rule-book pointers without removing unrelated preferences", () => {
  const memory = "Prefer Excel\nRead workspace/rules/old.md for the full spec\nUse Chinese";
  expect(rosterMemoryContext(memory)).toBe("Prefer Excel\nUse Chinese");
});

it("tracks legacy owner changes without enabling delegated compute or changing the profile", async () => {
  const { ctx, persist } = fixture();
  expect(usesRosterStorage(ctx)).toBe(true);
  ctx.bot.profile = null;
  Object.assign(ctx.bot, { computer: { scope: "dedicated" } });
  expect(usesRosterStorage(ctx)).toBe(true);
  await beginRuleTurn(ctx, "old", "rerun");
  expect(ctx.state.ruleTurn).toBeUndefined();
  expect(persist).not.toHaveBeenCalled();
  Object.assign(ctx.tools, {
    offered: [{ name: "policy_workflow" }, { name: "roster_rule_tasks" }],
  });
  const grant = vi.spyOn(PolicyWorkflow.prototype, "chatRerun");
  ctx.run.sourceMessageId = "again";
  await beginRuleTurn(ctx, "again", "rerun");
  expect(grant).not.toHaveBeenCalled();
  await beginRuleTurn(
    ctx,
    "legacy",
    "The ward allocation rule has an exception when the senior works.",
  );
  expect(
    await handleRuleTask(ctx, {
      operation: "plan",
      target: "ward_allocation",
      waitingInputs: true,
    }),
  ).toMatchObject({ status: "scheduled" });
  expect(ctx.bot.profile).toBeNull();
  ctx.bot.profile = "general";
  expect(usesRosterStorage(ctx)).toBe(false);
});

it("links only exact verified rule IDs and month; stale or another review cannot clear the launch gate", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(ctx, "feb", sundayRule);
  const row = persist.mock.lastCall![0];
  findMany.mockResolvedValue([row]);
  const updateMany = vi.fn(async ({ data }) => {
    Object.assign(row, data);
    return { count: 1 };
  });
  Object.assign(ctx.deps.prisma.agentWorkbenchRecord, { updateMany });
  const evidence = vi.spyOn(PolicyWorkflow.prototype, "ruleTaskEvidence");
  const candidate = {
    sourceSha256: "1".repeat(64),
    compilerSha256: "2".repeat(64),
    inputs: [],
    dependencies: [],
    cnlAssurance: "structured_complete",
    cnl: "Policy\n    Format: rost.structured-cnl/2026-10-26.1\n\nRule sun_limit [soft]\n    Require: Sunday rounds at most 2\n",
  };
  const fingerprint = reviewedRuleFingerprint(candidate, ["sun_limit"])!;
  const link = {
    operation: "verify",
    taskId: row.id,
    review: "a".repeat(64),
    ruleIds: ["sun_limit"],
  };
  evidence.mockResolvedValueOnce({
    status: "pending",
    month: "2027-01",
    ruleIds: ["sun_limit"],
    fingerprint,
  });
  expect(await handleRuleTask(ctx, link)).toMatchObject({
    status: "rule_change_not_verified",
  });
  evidence.mockResolvedValueOnce({
    status: "pending",
    month: "2027-02",
    ruleIds: ["some_other_rule"],
    fingerprint,
  });
  expect(await handleRuleTask(ctx, link)).toMatchObject({
    status: "rule_change_not_verified",
  });
  evidence.mockResolvedValueOnce({
    status: "pending",
    month: "2027-02",
    ruleIds: ["sun_limit"],
    fingerprint,
  });
  expect(await handleRuleTask(ctx, link)).toMatchObject({
    status: "linked_to_checked_revision",
    policyApprovalGranted: false,
  });
  expect(updateMany).toHaveBeenCalledOnce();
  const decision = { id: link.review, status: "pending", expiresAt: new Date(Date.now() + 60000) };
  findMany.mockImplementation(({ where }) =>
    where.kind === "policy_owner_review" ? [decision] : [row],
  );
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", link.review)).toBe(false);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "b".repeat(64))).toBe(true);
  expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-03", link.review)).toBe(true);
  expect(
    await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "b".repeat(64), candidate),
  ).toBe(false);
  const different = { ...candidate, cnl: candidate.cnl.replace("at most 2", "at most 3") };
  expect(
    await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "b".repeat(64), different),
  ).toBe(true);
  findMany.mockImplementation(({ where }) => (where.kind === "policy_owner_review" ? [] : [row]));
  expect(
    await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", "b".repeat(64), candidate),
  ).toBe(true);
});

it.each(["write", "stale proof", "late verify", "late summary"])(
  "keeps earlier review evidence from clearing a revised rule: %s",
  async (mode) => {
    const { ctx, persist, findMany } = fixture();
    await beginRuleTurn(ctx, "feb", sundayRule);
    const saved = persist.mock.lastCall![0];
    const proof = {
      review: checked.id,
      ruleIds: checked.ruleIds,
      month: "2027-02",
      fingerprint: "c".repeat(64),
    };
    const payload = { ...saved.payload, review: proof.review, evidence: proof };
    let current = { ...saved, payload, status: "approved", digest: teamDigest(payload) };
    findMany.mockImplementation(async ({ where }) =>
      where.kind === "policy_owner_review" ? [{ id: proof.review }] : [current],
    );
    ctx.state.ruleTurn = undefined;
    await beginRuleTurn(ctx, "feb", sundayRule);
    const recheck = vi
      .spyOn(PolicyWorkflow.prototype, "ruleTaskEvidence")
      .mockResolvedValue({ ...proof, status: "approved" });
    if (mode === "write") {
      await trackRuleResult(
        ctx,
        ctx.state.ruleTurn,
        "write_file",
        {},
        { ok: true, path: "workspace/case/revised.rost" },
      );
      current = persist.mock.lastCall![0];
      expect(await ruleTurnSummary(ctx)).toContain("Draft only");
    } else if (mode === "stale proof") {
      current = { ...current, status: "draft" };
    } else {
      const changed = { ...saved.payload, revisions: ["follow-up"] };
      current = { ...saved, payload: changed, status: "draft", digest: teamDigest(changed) };
      if (mode === "late verify") {
        expect(
          await handleRuleTask(ctx, {
            operation: "verify",
            taskId: saved.id,
            review: proof.review,
            ruleIds: proof.ruleIds,
          }),
        ).toMatchObject({ status: "rule_task_changed" });
        expect(recheck).not.toHaveBeenCalled();
      } else {
        expect(await ruleTurnSummary(ctx)).toContain("request changed");
      }
    }
    expect(await ruleTasksBlockRun(ctx.deps.prisma, ctx.run, "2027-02", proof.review)).toBe(true);
  },
);

it("does not relink a task withdrawn during verification even if its payload stayed identical", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(ctx, "feb", sundayRule);
  const row = persist.mock.lastCall![0];
  findMany.mockResolvedValue([{ ...row }]);
  const updateMany = vi.fn(async ({ where, data }) => {
    if (where.status && where.status !== row.status) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  Object.assign(ctx.deps.prisma.agentWorkbenchRecord, { updateMany });
  vi.spyOn(PolicyWorkflow.prototype, "ruleTaskEvidence").mockImplementationOnce(async () => {
    row.status = "withdrawn";
    return {
      status: "approved",
      month: "2027-02",
      ruleIds: ["limit"],
      fingerprint: "b".repeat(64),
    };
  });
  expect(
    await handleRuleTask(ctx, {
      operation: "verify",
      taskId: row.id,
      review: "a".repeat(64),
      ruleIds: ["limit"],
    }),
  ).toMatchObject({ status: "rule_task_changed" });
  expect(row.status).toBe("withdrawn");
});

it("reports only the requested month's evidence, even when a different month was approved last", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(ctx, "feb", sundayRule);
  const saved = persist.mock.lastCall![0];
  const proof = {
    month: "2027-03",
    ruleIds: ["limit"],
    review: "a".repeat(64),
    fingerprint: "b".repeat(64),
  };
  const payload = {
    ...saved.payload,
    review: proof.review,
    evidence: proof,
    earlierEvidence: [{ ...proof, month: "2027-02", review: "c".repeat(64) }],
  };
  findMany.mockImplementation(async ({ where }) =>
    where.kind === "policy_owner_review"
      ? [{ id: proof.review }, { id: "c".repeat(64) }]
      : [{ ...saved, payload, status: "approved", digest: teamDigest(payload) }],
  );
  Object.assign(ctx.deps.prisma, { message: { findMany: async () => [] } });
  const list = (month: string) => handleRuleTask(ctx, { operation: "list", month });
  expect(await list("2027-02")).toMatchObject({
    tasks: [{ status: "checked", verifiedMonth: "2027-02" }],
  });
  expect(await list("2027-03")).toMatchObject({
    tasks: [{ status: "approved", verifiedMonth: "2027-03" }],
  });
  expect(await list("2027-04")).toMatchObject({
    tasks: [{ status: "draft", verifiedMonth: undefined }],
  });
  ctx.state.ruleTurn = undefined;
  expect(await beginRuleTurn(ctx, "resume", "Continue the April 2027 rule edit")).toContain(
    "unchecked",
  );
  const recheck = vi.spyOn(PolicyWorkflow.prototype, "ruleTaskEvidence").mockResolvedValue({
    status: "approved",
    month: proof.month,
    fingerprint: proof.fingerprint,
    ruleIds: proof.ruleIds,
  });
  expect(await ruleTurnSummary(ctx)).toContain("still open");
  expect(recheck).not.toHaveBeenCalled();
});
it("claims at most one correction for the recorded request across turns", async () => {
  const { ctx, findMany, persist } = fixture();
  await beginRuleTurn(ctx, "march", "Add a hard weekend G rule");
  await trackRuleResult(ctx, ctx.state.ruleTurn, "remember", {}, { ok: true });
  const row = persist.mock.lastCall![0];
  findMany.mockResolvedValue([row]);
  const seen = new Set<string>();
  const createMany = vi.fn(async ({ data, skipDuplicates }) => {
    expect(skipDuplicates).toBe(true);
    if (seen.has(data[0].id)) return { count: 0 };
    seen.add(data[0].id);
    return { count: 1 };
  });
  Object.assign(ctx.deps.prisma.agentWorkbenchRecord, { createMany });
  expect(await claimRuleCorrection(ctx)).toBe(true);
  expect(await claimRuleCorrection(ctx)).toBe(false);
  ctx.state.ruleTurn = { intent: "edit", messageId: "march", recorded: true };
  expect(await claimRuleCorrection(ctx)).toBe(false);
  expect(seen.size).toBe(1);
});
