import { posix } from "node:path";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { RuleTurn } from "./rule-intent.js";
import { mentionsSchedulingRule } from "./rule-intent.js";

// Legacy dedicated bots with the existing policy tool can track requests.
// This is not the profile check for compute, approval or delegation.
export function usesRosterStorage(ctx: Pick<RunContext, "bot" | "tools">) {
  return (
    ctx.bot.profile === "roster" ||
    (ctx.bot.profile === null &&
      ctx.bot.computer?.scope === "dedicated" &&
      ctx.tools.offered.some((tool) => tool.name === "policy_workflow"))
  );
}

const ruleBook =
  /(?:\brules\/[^\n]{0,512}|rules?|polic(?:y|ies)|constraints?)\.(?:md|markdown)\b/iu;
const policyFacts =
  /\b(?:no[ -]calls?|on[ -]call|leave requests?|(?:weekday|weekend|saturday|sunday|holiday|morning|ward) rounds?|mandatory rest|duty (?:limits?|requests?)|shift eligibility)\b|排班要求|當值|当值|查房/iu;

function policyEntry(value: unknown) {
  if (typeof value !== "string") return false;
  const text = value.normalize("NFKC");
  return ruleBook.test(text) || mentionsSchedulingRule(text) || policyFacts.test(text);
}

// Suppress old rule-book pointers on read. Never rewrite history, checkpoints
// or the underlying memory before an owner reconciles the original rules.
export function rosterMemoryContext(memory: string) {
  return memory
    .split("\n")
    .filter((line) => !ruleBook.test(line))
    .join("\n");
}

export function blocksRuleStorage(
  edit: RuleTurn | undefined,
  name: string,
  args: Record<string, unknown>,
) {
  const editing = edit?.intent === "edit" && edit.task?.target !== "export";
  if (
    name === "shell" &&
    editing &&
    typeof args.command === "string" &&
    ruleBook.test(args.command)
  )
    return true;
  if (name === "write_file") {
    const path = posix.normalize(String(args.path ?? "").replaceAll("\\", "/")).trim();
    if (/\.rost$/iu.test(path)) return false;
    if (ruleBook.test(path) || /(?:^|\/)rules\/.*\.(?:txt|md|markdown|mdx|rst)$/iu.test(path))
      return true;
    return /\.(?:md|mdx|markdown|txt|rst)$/iu.test(path) && (editing || policyEntry(args.content));
  }
  if (name === "save_memory") return editing || policyEntry(args.content);
  if (name !== "remember" || !Array.isArray(args.operations)) return false;
  return args.operations.some(
    (op) =>
      op &&
      typeof op === "object" &&
      op.action !== "remove" &&
      (editing || policyEntry(op.content) || policyEntry(op.until) || policyEntry(args.path)),
  );
}
