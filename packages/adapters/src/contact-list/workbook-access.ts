import { isXlsxAttachment } from "@rakazo/contracts";
import type { Artifact, Prisma } from "@rakazo/db";
import { z } from "zod";
import { HospitalStore } from "./hospital-store.js";

type Workbook = Pick<
  Artifact,
  "id" | "hash" | "name" | "mimeType" | "runId" | "groupId" | "standalone"
>;
const installationKey = "app-installation";
const isPrivateWorkbook = (row: Workbook) =>
  !row.runId && !row.groupId && !row.standalone && isXlsxAttachment(row.name, row.mimeType);
const grantKey = (row: Workbook) => `bot-workbook:${row.id}:${row.hash}`;

/** The upload transaction fixes the scope for this version, independent of later messages. */
export async function recordWorkbookAccess(
  tx: Prisma.TransactionClient,
  row: Artifact,
  secret: string,
  share: boolean | undefined,
) {
  if (!isPrivateWorkbook(row) || share === false) return;
  const store = new HospitalStore(tx, row.spaceId, secret);
  const installation = await store.get(installationKey, z.object({ active: z.boolean() }));
  // After uninstall, new ordinary uploads still work. Old restricted files stay restricted.
  if (installation && (!installation.active || share === true))
    await store.put(grantKey(row), true);
}

/** Before presenting paths or fetching bytes, include legacy uploads in the same protection. */
export async function protectedWorkbookIds(
  db: Pick<Prisma.TransactionClient, "hospitalRecord">,
  spaceId: string,
  rows: Workbook[],
) {
  const workbooks = rows.filter(isPrivateWorkbook);
  const hidden = new Set<string>();
  if (!workbooks.length) return hidden;
  const records = await db.hospitalRecord.findMany({
    where: { spaceId, key: { in: [installationKey, ...workbooks.map(grantKey)] } },
    select: { key: true },
  });
  const keys = new Set(records.map(({ key }) => key));
  if (keys.has(installationKey)) {
    for (const file of workbooks) if (!keys.has(grantKey(file))) hidden.add(file.id);
  }
  return hidden;
}
