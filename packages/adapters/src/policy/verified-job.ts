import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient, Run } from "@rakazo/db";
import { readJsonColumn } from "@rakazo/db";
import { z } from "zod";
import {
  observeRostJob,
  RostJobObservationError,
  RostWatchIdentity,
  StaleRostWatchError,
} from "../rost-job-watch.js";

const pin = z.object({
  path: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.string().optional(),
});
const reviewed = z.object({
  policy: z.string(),
  workingDirectory: z.string(),
  sourceSha256: pin.shape.sha256,
  compilerSha256: pin.shape.sha256,
  inputs: z.array(pin),
  dependencies: z.array(pin),
});

export async function checkedJobEvidence(
  deps: { prisma: PrismaClient; sandbox: Pick<SandboxProvider, "execute"> },
  run: Run,
  out: string,
  computerId: string | null,
  candidate: unknown,
) {
  const parsed = reviewed.safeParse(candidate);
  if (!parsed.success || !computerId || !run.threadId) return;
  const scope = { botId: run.botId, spaceId: run.spaceId, userId: run.userId };
  const row = await deps.prisma.routine.findFirst({
    where: {
      ...scope,
      threadId: run.threadId,
      ...(run.routineId ? { id: run.routineId } : {}),
      jobWatch: { path: ["out"], equals: out },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, jobWatch: true },
  });
  if (!row) return;
  const watch = readJsonColumn(
    RostWatchIdentity.nullable(),
    row.jobWatch,
    { table: "routines", column: "jobWatch", id: row.id },
    { fallback: null },
  );
  if (
    !watch ||
    watch.out !== out ||
    watch.computerId !== computerId ||
    watch.checkpointGeneration !== run.checkpointGeneration
  )
    return;
  const p = parsed.data;
  const inputs = [...p.inputs.filter((x) => x.kind !== "rule_presentation"), ...p.dependencies];
  const proof = {
    binding: watch.binding,
    source: p.sourceSha256,
    compiler: p.compilerSha256,
    policy: p.policy,
    cwd: p.workingDirectory,
    inputs: inputs.map(({ path, sha256 }) => ({ path, sha256 })),
  };
  if (Buffer.byteLength(JSON.stringify(proof)) > 96 * 1024) return;
  const result = await observeRostJob(deps, scope, out, proof);
  if (
    result.observedStatus === "recovery_required" ||
    !["running", "checking", "completed", "stopped"].includes(result.status) ||
    (result.revisionEvidence === "validated" &&
      (!["completed", "stopped"].includes(result.status) ||
        result.outcome !== "candidate_needs_validation")) ||
    result.threadId !== run.threadId ||
    result.checkpointGeneration !== watch.checkpointGeneration ||
    result.computerId !== computerId ||
    result.binding !== watch.binding ||
    result.deadlineUtc !== watch.deadlineUtc
  )
    return;
  return result;
}

export async function jobEvidence(...args: Parameters<typeof checkedJobEvidence>) {
  return (await checkedJobEvidence(...args))?.revisionEvidence;
}

export async function jobReport(...args: Parameters<typeof jobEvidence>) {
  try {
    const evidence = await jobEvidence(...args);
    if (evidence)
      return {
        revisionEvidence: evidence,
        action:
          evidence === "validated"
            ? "Saved candidate passed independent validation. Workbook checks remain separate."
            : "The owned job used this revision. No validated candidate is established.",
      };
  } catch (error) {
    if (!(error instanceof RostJobObservationError || error instanceof StaleRostWatchError))
      throw error;
  }
  return {
    revisionEvidence: "unverified",
    action:
      "No matching live job evidence. Inspect ownership and current inputs; do not retry or start a solve.",
  };
}
