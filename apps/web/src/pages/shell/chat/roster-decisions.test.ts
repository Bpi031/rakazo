import type { ThreadMessage } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { projectRosterDecisions } from "./roster-decisions";

function message(id: string, block: ThreadMessage["blocks"][number], runId = "run"): ThreadMessage {
  return {
    id,
    runId,
    threadId: "thread",
    botId: "bot",
    role: "bot",
    seq: 1,
    createdAt: "2026-01-01T00:00:00Z",
    blocks: [block],
  };
}
const review = { kind: "policy_approval" as const, botId: "bot", reviewId: "a".repeat(64) };
const text = { kind: "text" as const, text: "Rules summary" };
const ask = { kind: "ask" as const, text: "Which shift?", status: "pending" as const };

it("shows the explanation first and one primary question without losing distinct reviews", () => {
  const rows = [
    message("r1", review),
    message("q1", ask),
    message("r2", { ...review, reviewId: "b".repeat(64) }),
    message("q2", ask),
    message("last", text),
  ];
  const { messages, display } = projectRosterDecisions(rows, "bot", new Set(["q1", "q2"]));
  expect(messages.map((m) => m.id)).toEqual(["last", "r1", "r2", "q1", "q2"]);
  expect(messages[4]).toBe(rows[3]);
  expect(rows[0]?.id).toBe("r1");
  expect(display.get("q1")).toBe("question");
  expect(display.get("r1")).toBe("earlier");
  expect(display.get("r2")).toBe("earlier");
  expect(display.has("q2")).toBe(false);
});

it("does not reorder across a user message, bot, thread or run and links only identical reviews", () => {
  const rows = [
    message("r1", review),
    { ...message("user", text), role: "user" as const },
    message("next", text),
    message("r2", review),
    { ...message("peer", text), botId: "other" },
    message("r3", review),
    message("other-run", text, "next"),
    message("r4", review),
    { ...message("other-thread", text), threadId: "elsewhere" },
    message("r5", review),
    message("summary", text),
  ];
  const { messages, display } = projectRosterDecisions(rows, "bot", new Set());
  expect(messages.slice(0, -2)).toEqual(rows.slice(0, -2));
  expect(messages.at(-1)?.id).toBe("r5");
  expect(display.get("r1")).toEqual({ latest: "r5" });
  expect(display.has("r5")).toBe(false);
  expect(projectRosterDecisions(rows, undefined, new Set()).messages).toBe(rows);
});
