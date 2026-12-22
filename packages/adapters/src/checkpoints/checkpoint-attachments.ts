import type { Prisma } from "@rakazo/db";
import { CheckpointConflictError } from "@rakazo/db";
import type { CheckpointBusiness } from "../storage/checkpoint-state.js";

export function unavailableAttachments() {
  return new CheckpointConflictError("Saved checkpoint attachments are unavailable", "incomplete");
}

export function savedAttachmentHashes(artifacts: CheckpointBusiness["artifacts"]) {
  if (!Array.isArray(artifacts)) throw unavailableAttachments();
  const expected = new Map<string, string | undefined>();
  for (const row of artifacts) {
    if (
      !row ||
      typeof row.id !== "string" ||
      !row.id ||
      expected.has(row.id) ||
      (row.hash !== undefined && (typeof row.hash !== "string" || !row.hash))
    )
      throw unavailableAttachments();
    expected.set(row.id, row.hash);
  }
  return expected;
}

export async function assertSavedAttachments(
  tx: Prisma.TransactionClient,
  scope: { botId: string; groupId: null; spaceId: string; userId: string },
  expected: Map<string, string | undefined>,
) {
  if (expected.size === 0) return;
  const rows = await tx.artifact.findMany({
    where: { ...scope, id: { in: [...expected.keys()] } },
    select: { id: true, hash: true },
  });
  // A storage key may change during a storage migration; the pinned content digest may not.
  if (
    rows.length !== expected.size ||
    rows.some(
      (row) =>
        !expected.has(row.id) ||
        (expected.get(row.id) !== undefined && expected.get(row.id) !== row.hash),
    )
  )
    throw unavailableAttachments();
}
