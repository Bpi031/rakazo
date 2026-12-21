import type { Actor, WardDirectorySnapshot } from "@rakazo/contracts";
import { WardDirectoryDataSchema } from "@rakazo/contracts";
import { ClientError, sanitizeJsonValue, stripDirectionalControls } from "@rakazo/core";
import { readJsonColumn } from "../database/json-column.js";
import type { Prisma } from "../generated/prisma/client.js";

type DirectoryScope = Pick<Actor, "spaceId" | "userId">;

const directoryColumns = { id: true, revision: true, directoryData: true } as const;

function readSnapshot(row: { id: string; revision: number; directoryData: unknown }) {
  const content = readJsonColumn(
    WardDirectoryDataSchema,
    row.directoryData,
    { table: "ward_directories", column: "content", id: row.id },
    "reject",
  );
  return { ...content, revision: row.revision };
}

export async function readWardDirectory(
  db: Prisma.TransactionClient,
  { spaceId, userId }: DirectoryScope,
): Promise<WardDirectorySnapshot | null> {
  const row = await db.wardDirectory.findUnique({
    where: { spaceId_userId: { spaceId, userId } },
    select: directoryColumns,
  });
  return row ? readSnapshot(row) : null;
}

export async function saveWardDirectory(
  db: Prisma.TransactionClient,
  { spaceId, userId }: DirectoryScope,
  { revision, ...content }: WardDirectorySnapshot,
): Promise<WardDirectorySnapshot | null> {
  const normalized = WardDirectoryDataSchema.safeParse(
    sanitizeJsonValue({
      ...content,
      doctors: content.doctors.map((doctor) => ({
        ...doctor,
        name: stripDirectionalControls(doctor.name),
      })),
      attributes: content.attributes.map((attribute) => ({
        ...attribute,
        label: stripDirectionalControls(attribute.label),
      })),
    }),
  );
  if (!normalized.success)
    throw new ClientError("BAD_REQUEST", "Check the contact list for invalid names or attributes.");
  const next = { revision: revision + 1, directoryData: normalized.data };
  if (revision === 0) {
    const [created] = await db.wardDirectory.createManyAndReturn({
      data: { spaceId, userId, ...next },
      skipDuplicates: true,
      select: directoryColumns,
    });
    return created ? readSnapshot(created) : null;
  }

  const current = await db.wardDirectory.findUnique({
    where: { spaceId_userId: { spaceId, userId } },
    select: { id: true, revision: true },
  });
  if (!current || current.revision !== revision) return null;

  const [updated] = await db.wardDirectory.updateManyAndReturn({
    where: { id: current.id, spaceId, userId, revision },
    data: next,
    select: directoryColumns,
  });
  return updated ? readSnapshot(updated) : null;
}
