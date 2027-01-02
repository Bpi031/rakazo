import type { ToolAsk } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { application, choose, leaveBatch, setupLeaves } from "./leave-connector.test-support.js";

const submit = "submit_leave_batch";

describe("Leave MCP", () => {
  it("discovers scoped tools and exposes only usable registration identities", async () => {
    const { tools, state, store, call } = await setupLeaves();
    expect(tools.map((t) => t.name)).toEqual([
      "mcp__leave_system__list_leave_doctors",
      "mcp__leave_system__submit_leave_batch",
    ]);
    expect(tools.find((t) => t.route?.toolName === submit)?.readOnly).toBe(false);
    state.doctors.push({ ...state.doctors[0]!, id: "inactive", corpId: "D2", active: false });
    state.requests.push({
      id: "private-leave",
      doctorId: "doctor",
      versions: [
        {
          ...application,
          version: 1,
          status: "approved",
          submittedAt: "2027-01-01T00:00:00Z",
          notes: "Private reason",
        },
      ],
    });
    await store.put("directory", state);
    const result = await call("list_leave_doctors", { month: "2027-04" });
    expect(result).toMatchObject({
      type: "result",
      data: {
        scope: "leave_doctors",
        month: "2027-04",
        nextOffset: null,
        doctors: [{ doctorId: "doctor", corpId: "D1", name: "Example Doctor" }],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/Private reason|doctor@example.test|private-leave/);
  });

  it("requires a current page version so a batch cannot combine different doctor registrations", async () => {
    const { state, store, call } = await setupLeaves();
    const example = state.doctors[0]!;
    state.doctors = Array.from({ length: 60 }, (_, i) => ({
      ...example,
      id: `doctor-${i}`,
      corpId: `D${i}`,
      name: `Example Doctor ${i}`,
    }));
    await store.put("directory", state);
    const month = "2027-04";
    const first = await call("list_leave_doctors", { month });
    if (first?.type !== "result") throw new Error("Missing first doctor page");
    const {
      pageVersion,
      nextOffset: offset,
      doctors,
    } = z
      .object({
        pageVersion: z.string(),
        nextOffset: z.literal(50),
        doctors: z.array(z.object({ doctorId: z.string() })),
      })
      .parse(first.data);
    expect(doctors.map((doctor) => doctor.doctorId)).toEqual(
      state.doctors.slice(0, 50).map((doctor) => doctor.id),
    );
    expect(await call("list_leave_doctors", { month, offset })).toMatchObject({
      data: { status: "page_version_required" },
    });
    expect(await call("list_leave_doctors", { month, offset, pageVersion })).toMatchObject({
      data: {
        nextOffset: null,
        doctors: state.doctors.slice(50).map((doctor) => ({ doctorId: doctor.id })),
      },
    });
    state.doctors[50]!.id = "replacement";
    await store.put("directory", state);
    expect(await call("list_leave_doctors", { month, offset, pageVersion })).toMatchObject({
      data: { status: "directory_changed" },
    });
  });

  it.each(["approved", "pending", "cancel"] as const)(
    "only applies the person's %s choice after showing the complete batch outside the lock",
    async (decision) => {
      const { call, store, locked } = await setupLeaves();
      const input = leaveBatch();
      const ask = vi.fn<ToolAsk>(async (question) => {
        expect(locked()).toBe(false);
        expect((await store.read()).requests).toEqual([]);
        const field = question.fields.find((field) => field.name === "decision");
        expect(field).toMatchObject({
          type: "review",
          default: "cancel",
          options: [{ value: "approved" }, { value: "pending" }, { value: "cancel" }],
        });
        if (field?.type !== "review") throw new Error("Missing full leave review");
        expect(field.details).toContain("Example Doctor");
        expect(field.details).toContain("D1");
        expect(field.details).toContain("2027-04-06");
        expect(field.details).toContain("2027-04");
        expect(field.details).toContain("Excel");
        return { action: "accept", values: { decision: { choice: decision } } };
      });
      const result = await call(submit, input, ask);
      expect(ask).toHaveBeenCalledTimes(1);
      const saved = await store.read();
      if (decision === "cancel") {
        expect(result).toMatchObject({ type: "result", data: { status: "cancelled" } });
        expect(saved.requests).toEqual([]);
      } else {
        expect(result).toMatchObject({
          type: "result",
          data: {
            status: "applied",
            decision,
            operationId: input.operationId,
            count: 1,
            replayed: false,
          },
        });
        expect(saved.requests[0]!.versions[0]!.status).toBe(decision);
      }
    },
  );

  it("cannot write without a human answer or a complete structured review choice", async () => {
    const { call, store } = await setupLeaves();
    expect((await call(submit, leaveBatch()))?.type).toBe("error");
    await call(submit, leaveBatch(), async () => ({ action: "accept", values: {} }));
    await call(submit, leaveBatch(), async () => ({
      action: "accept",
      values: { decision: "approved" },
    }));
    expect((await store.read()).requests).toEqual([]);
  });

  it("does not let tool arguments supply the human decision", async () => {
    const { call, store } = await setupLeaves();
    const ask = vi.fn<ToolAsk>(choose("approved"));
    expect((await call(submit, { ...leaveBatch(), decision: "approved" }, ask))?.type).toBe(
      "error",
    );
    expect(ask).not.toHaveBeenCalled();
    expect((await store.read()).requests).toEqual([]);
  });

  it("leaves no applications or operation receipt when the review expires without an answer", async () => {
    const { call, store, records } = await setupLeaves();
    await call(submit, leaveBatch(), async () => ({ action: "cancel" }));
    expect((await store.read()).requests).toEqual([]);
    expect([...records.keys()].some((key) => key.includes("leave-batch-operation:"))).toBe(false);
  });

  it("does not act on a late approval after the run was aborted", async () => {
    const { call, store, abort } = await setupLeaves();
    await call(submit, leaveBatch(), async () => {
      abort.abort();
      return { action: "accept", values: { decision: { choice: "approved" } } };
    });
    expect((await store.read()).requests).toEqual([]);
  });

  it("lets a secretary submit pending leave but never direct approval", async () => {
    const { call, store, state } = await setupLeaves();
    state.roles.owner = "secretary";
    await store.put("directory", state);
    const refused = await call(submit, leaveBatch(), choose("approved"));
    expect(refused).not.toMatchObject({ data: { status: "applied" } });
    expect((await store.read()).requests).toEqual([]);
    expect(await call(submit, leaveBatch(), choose("pending"))).toMatchObject({
      type: "result",
      data: { status: "applied", decision: "pending" },
    });
  });

  it("rechecks direct-entry permission after the person answered", async () => {
    const { call, store } = await setupLeaves();
    const result = await call(submit, leaveBatch(), async () => {
      const state = await store.read();
      state.roles.owner = "secretary";
      await store.put("directory", state);
      return { action: "accept", values: { decision: { choice: "approved" } } };
    });
    expect(result).toMatchObject({ type: "result", data: { status: "rejected" } });
    expect((await store.read()).requests).toEqual([]);
  });

  it.each(["installation", "branch", "checkpoint", "membership"] as const)(
    "refuses an answer when %s authorization changes during the wait",
    async (change) => {
      const { call, store, run, db } = await setupLeaves();
      const result = await call(submit, leaveBatch(), async () => {
        if (change === "installation")
          await store.put("app-installation", { active: true, generation: 4 });
        if (change === "branch") run.thread.activeBranchId = "replacement";
        if (change === "checkpoint") run.thread.checkpointGeneration++;
        if (change === "membership") db.spaceMember.findUnique.mockResolvedValue(null);
        return { action: "accept", values: { decision: { choice: "pending" } } };
      });
      expect(result?.type).toBe("error");
      expect((await store.read()).requests).toEqual([]);
    },
  );

  it("fences the live conversation before rechecking it and refuses a cancellation that won the lock", async () => {
    const { call, db, store, locked } = await setupLeaves();
    const result = await call(submit, leaveBatch(), async () => {
      expect(locked()).toBe(false);
      db.$executeRaw.mockClear();
      db.$queryRaw.mockClear();
      db.run.findFirst.mockClear();
      db.$queryRaw.mockImplementation(async (query) => {
        expect(locked()).toBe(true);
        // Model a concurrent cancellation that committed before this transaction acquired the run row.
        if (query.join("?").includes("FROM runs")) db.run.findFirst.mockResolvedValue(null);
        return [];
      });
      return { action: "accept", values: { decision: { choice: "pending" } } };
    });
    expect(result?.type).toBe("error");
    expect(
      db.$queryRaw.mock.calls.map(([query, ...parameters]) => [query.join("?"), ...parameters]),
    ).toEqual([
      ["SELECT id FROM threads WHERE id = ? FOR UPDATE", "thread"],
      ["SELECT id FROM runs WHERE id = ? FOR UPDATE", "run"],
      ["SELECT id FROM bots WHERE id = ? FOR SHARE", "bot"],
    ]);
    expect(db.$executeRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      db.$queryRaw.mock.invocationCallOrder[0]!,
    );
    expect(db.$queryRaw.mock.invocationCallOrder[2]!).toBeLessThan(
      db.run.findFirst.mock.invocationCallOrder[0]!,
    );
    expect((await store.read()).requests).toEqual([]);
  });

  it("does not apply a prepared batch to another Space's discovered route", async () => {
    const { call, tools, store } = await setupLeaves();
    const ask = vi.fn<ToolAsk>(choose("pending"));
    const route = {
      ...tools.find((t) => t.route?.toolName === submit)!.route!,
      resourceId: "another-space",
    };
    expect((await call(submit, leaveBatch(), ask, {}, route))?.type).toBe("error");
    expect(ask).not.toHaveBeenCalled();
    expect((await store.read()).requests).toEqual([]);
  });

  it("returns the durable batch result on retry without asking twice or changing its decision", async () => {
    const { call, store } = await setupLeaves();
    const ask = vi.fn<ToolAsk>(choose("pending"));
    const input = leaveBatch();
    expect(await call(submit, input, ask)).toMatchObject({
      data: { status: "applied", replayed: false },
    });
    expect(await call(submit, input, ask)).toMatchObject({
      data: { status: "applied", decision: "pending", replayed: true, count: 1 },
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect((await store.read()).requests).toHaveLength(1);
  });

  it("rolls back the leave records if saving the final batch receipt fails", async () => {
    const { call, store, state, db, records } = await setupLeaves();
    state.doctors.push({ ...state.doctors[0]!, id: "second", corpId: "D2", name: "Second Doctor" });
    await store.put("directory", state);
    const input = leaveBatch();
    input.rows.push({ ...input.rows[0]!, doctorId: "second", corpId: "D2" });
    const write = db.hospitalRecord.upsert.getMockImplementation()!;
    db.hospitalRecord.upsert.mockImplementation(async (args) => {
      if (args.create.key.startsWith("leave-batch-operation:"))
        throw new Error("Synthetic storage interruption");
      return write(args);
    });
    expect((await call(submit, input, choose("pending")))?.type).toBe("error");
    expect((await store.read()).requests).toEqual([]);
    expect(
      [...records.keys()].some(
        (key) => key.includes("leave-operation:") || key.includes("leave-batch-operation:"),
      ),
    ).toBe(false);
    db.hospitalRecord.upsert.mockImplementation(write);
    expect(await call(submit, input, choose("pending"))).toMatchObject({
      data: { status: "applied", count: 2 },
    });
  });
});
