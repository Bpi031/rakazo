import { z } from "zod";
import { teamDigest } from "../teams/team-policy.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const pin = z.object({ path: z.string(), kind: z.string().optional(), sha256: sha });
const publication = z.object({
  sourceSha256: sha,
  compilerSha256: sha,
  inputs: z.array(pin),
  dependencies: z.array(pin),
  cnlAssurance: z.literal("structured_complete"),
  cnl: z
    .string()
    .regex(/^Policy\n {4}Format: rost\.structured-cnl\/(?:2026-10-26|2026-12-19)\.1\n/u),
});
const pair = z.object({ baseline: publication, candidate: publication });

// Only consume the compiler's complete, verified publication. Keep the full
// penalty and priority, not the truncated summaries used by the picker.
function rules(snapshot: z.infer<typeof publication>) {
  const entries = new Map<string, string>();
  const context: string[] = [];
  for (const block of snapshot.cnl.trimEnd().split("\n\n")) {
    if (!block.startsWith("Rule ")) {
      // The review footer lists the rule names, so it changes on add/remove.
      if (!block.startsWith("Review\n")) context.push(block);
      continue;
    }
    const id = /^Rule ([A-Za-z_]\w*) \[(?:soft|hard)\]\n/.exec(block)?.[1];
    const logic = block.split("\n    Source:\n", 1)[0];
    if (!id || entries.has(id) || !logic?.includes("\n    Require:")) return;
    entries.set(id, logic.trimEnd());
  }
  // Exclude presentation-only group labels but pin all executable inputs.
  const pins = [
    ...snapshot.inputs.filter((p) => p.kind !== "rule_presentation"),
    ...snapshot.dependencies,
  ]
    .map((p) => JSON.stringify([p.kind, p.path, p.sha256]))
    .sort();
  return { entries, scope: JSON.stringify([snapshot.compilerSha256, context, pins]) };
}

function ruleDifferences(snapshot: unknown) {
  const parsed = pair.safeParse(snapshot);
  if (!parsed.success) return;
  const { baseline, candidate } = parsed.data;
  if (baseline.sourceSha256 === candidate.sourceSha256) return;
  const before = rules(baseline);
  const after = rules(candidate);
  if (!before || !after || before.scope !== after.scope) return;
  return [...new Set([...before.entries.keys(), ...after.entries.keys()])]
    .filter((id) => before.entries.get(id) !== after.entries.get(id))
    .sort()
    .map((id) => ({ id, before: before.entries.get(id), after: after.entries.get(id) }));
}

export function changedRules(snapshot: unknown) {
  return ruleDifferences(snapshot)?.map(({ id }) => id);
}

// Keep the review response bounded. The complete diff remains available even
// when an individual rule is too long for an inline comparison.
export function ruleComparison(snapshot: unknown, declared: string[] | undefined) {
  const changes = ruleDifferences(snapshot);
  if (
    !changes ||
    !sameRuleSet(
      changes.map(({ id }) => id),
      declared,
    )
  )
    return;
  function version(block?: string) {
    if (!block) return null;
    const headerEnd = block.indexOf("\n");
    return {
      required: block.slice(0, headerEnd).endsWith("[hard]"),
      text: block.length <= 2048 ? block.slice(headerEnd + 1).trim() : null,
    };
  }
  return changes.map(({ id, before, after }) => ({
    id,
    before: version(before),
    after: version(after),
  }));
}

export function reviewedRuleFingerprint(candidate: unknown, ids: readonly string[]) {
  const parsed = publication.safeParse(candidate);
  const result = parsed.success ? rules(parsed.data) : undefined;
  if (!result || !ids.length) return;
  // Removed rules have a null value. Include the executable context and
  // input pins: the same names do not imply the same policy in a new case.
  return teamDigest([
    result.scope,
    [...ids].sort().map((id) => [id, result.entries.get(id) ?? null]),
  ]);
}

export function sameRuleSet(actual?: string[], declared?: string[]) {
  return (
    !!actual?.length &&
    !!declared &&
    actual.length === declared.length &&
    actual.every((id) => declared.includes(id))
  );
}
