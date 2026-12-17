import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  AdapterDescriptor,
  AgentRuntimeEvent,
  AutoReviewCapabilities,
  AutoReviewProvider,
  AutoReviewRequest,
  AutoReviewResult,
} from "@rakazo/adapter-kit";
import { hasInvalidJsonbText } from "@rakazo/contracts/managed-text";
import { deadlineSignal } from "@rakazo/core";
import type { ManagedTextScope } from "../models/managed-model-text.js";
import { requestManagedModelText } from "../models/managed-model-text.js";
import type { AutoReviewChecker } from "./auto-review.js";
import {
  autoReviewTimeoutMs,
  parseAutoReviewJudgeText,
  reviewArgsTooLong,
  TOO_LONG_TO_REVIEW,
} from "./auto-review.js";
import { autoReviewInstructions, buildAutoReviewPrompt } from "./auto-review.prompt.js";
import { invalidRosterAutoReview } from "./roster-auto-review.js";

type UsageEvent = Extract<AgentRuntimeEvent, { type: "usage" }>;

const tokenCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647
    ? value
    : null;

function nestedCount(value: unknown, key: string): number | null {
  return typeof value === "object" && value !== null && key in value
    ? tokenCount((value as Record<string, unknown>)[key])
    : null;
}

/** The managed check is a verdict request, not a Codex agent turn. */
export class ManagedAutoReviewProvider implements AutoReviewProvider {
  constructor(
    private readonly scope: ManagedTextScope,
    private readonly checker: AutoReviewChecker,
    private readonly onUsage: (event: UsageEvent) => Promise<unknown>,
  ) {}

  describe(): AdapterDescriptor<AutoReviewCapabilities> {
    return {
      id: "managed-llm",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { offline: false, keyless: false, rosterReruns: true },
    };
  }

  async review(request: AutoReviewRequest, context: AdapterContext): Promise<AutoReviewResult> {
    const { provider, model: modelId, thinkingLevel } = this.checker;
    const model = `${provider}/${modelId}`;
    if (invalidRosterAutoReview(request))
      return { decision: "ask", model, reason: "Incomplete roster review evidence." };
    if (reviewArgsTooLong(request)) return { decision: "ask", model, reason: TOO_LONG_TO_REVIEW };
    const signal = deadlineSignal(autoReviewTimeoutMs(), context.signal);
    try {
      const { text, usage } = await requestManagedModelText({
        ...this.scope,
        modelId,
        thinkingLevel,
        instructions: autoReviewInstructions(),
        message: buildAutoReviewPrompt(request),
        maxOutputTokens: 1024,
        signal,
      });
      const input = tokenCount(usage?.input_tokens);
      const cached = nestedCount(usage?.input_tokens_details, "cached_tokens");
      const cacheReadTokens = input !== null && cached !== null && cached <= input ? cached : null;
      await this.onUsage({
        type: "usage",
        provider,
        model: modelId,
        callId: `managed-review:${randomUUID()}`,
        operationKind: "setup",
        inputTokens: input !== null && cacheReadTokens !== null ? input - cacheReadTokens : null,
        cacheReadTokens,
        outputTokens: tokenCount(usage?.output_tokens),
        reasoningTokens: nestedCount(usage?.output_tokens_details, "reasoning_tokens"),
        totalTokens: tokenCount(usage?.total_tokens),
        usageSource: "managed-review-gateway",
      });
      signal.throwIfAborted();
      const result = parseAutoReviewJudgeText(text, Boolean(request.rosterRerun));
      if (result.decision === "error" || (result.reason && hasInvalidJsonbText(result.reason)))
        return { decision: "error", model, reason: "Checker returned no decision." };
      return { ...result, model };
    } catch {
      return {
        decision: "error",
        model,
        reason: signal.reason?.name === "TimeoutError" ? "Checker timed out." : "Checker failed.",
      };
    }
  }
}
