import type { ThreadMessage } from "@rakazo/contracts";

export type DecisionDisplay = "earlier" | "question" | { latest: string };

// Keep durable message IDs, sequence numbers and answer targets. Only the
// display order inside one uninterrupted direct bot reply may change.
export function projectRosterDecisions(
  messages: ThreadMessage[],
  botId: string | undefined,
  answerable: ReadonlySet<string>,
) {
  const display = new Map<string, DecisionDisplay>();
  if (!botId) return { messages, display };
  const ordered: ThreadMessage[] = [];
  const reviews: ThreadMessage[] = [];
  const questions: ThreadMessage[] = [];
  const latest = new Map<string, string>();
  let previous: ThreadMessage | undefined;
  function flush() {
    ordered.push(...reviews, ...questions);
    reviews.length = questions.length = 0;
  }
  let lastReview: string | undefined;
  let lastQuestion: string | undefined;
  for (const message of messages) {
    const block = message.blocks.length === 1 ? message.blocks[0] : undefined;
    const direct = message.role === "bot" && (!message.botId || message.botId === botId);
    if (
      !direct ||
      !message.runId ||
      message.runId !== previous?.runId ||
      message.threadId !== previous.threadId
    )
      flush();
    previous = direct ? message : undefined;
    if (
      direct &&
      (block?.kind === "policy_approval" || block?.kind === "policy_review") &&
      block.botId === botId
    ) {
      const key = JSON.stringify([message.threadId, block.kind, block.reviewId]);
      latest.set(key, message.id);
      lastReview = message.id;
      reviews.push(message);
    } else if (
      direct &&
      answerable.has(message.id) &&
      (block?.kind === "ask" || block?.kind === "tool_question")
    ) {
      lastQuestion = message.id;
      questions.push(message);
    } else {
      ordered.push(message);
    }
  }
  flush();
  for (const message of ordered) {
    if (
      message.role !== "bot" ||
      (message.botId && message.botId !== botId) ||
      message.blocks.length !== 1
    )
      continue;
    const block = message.blocks[0]!;
    if (
      (block.kind === "policy_approval" || block.kind === "policy_review") &&
      block.botId === botId
    ) {
      const target = latest.get(JSON.stringify([message.threadId, block.kind, block.reviewId]));
      if (target && target !== message.id) display.set(message.id, { latest: target });
      else if (lastQuestion || message.id !== lastReview) display.set(message.id, "earlier");
    } else if (
      answerable.has(message.id) &&
      message.id !== lastQuestion &&
      (block.kind === "ask" || block.kind === "tool_question")
    ) {
      display.set(message.id, "question");
    }
  }
  return { messages: ordered, display };
}
