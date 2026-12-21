import { z } from "zod";
import type { WardDemo } from "./model";

const text = z.string().max(32_768);
const key = z.string().min(1).max(256);
const keys = z.array(key);
const color = z.string().regex(/^#[\da-f]{6}$/i);
const border = z.enum(["solid", "dashed", "dotted", "double"]);
const columnLayout = z.looseObject({
  groupBy: key.optional(),
  doctorColumns: keys.optional(),
  columnOrder: keys.optional(),
  hiddenColumns: keys.optional(),
  frozenThrough: key.nullable().optional(),
  columnWidths: z.record(key, z.number().min(32).max(1_024)).optional(),
  columnLabels: z.record(key, text).optional(),
  merges: z.array(z.object({ columnKey: key, rowIds: keys })).optional(),
  autoMergeBlocked: z.array(z.object({ columnKey: key, rowId: key })).optional(),
});
const sourceCell = z.looseObject({
  text: text.optional(),
  color: color.optional(),
  backgroundColor: color.optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  verticalAlign: z.enum(["top", "middle", "bottom"]).optional(),
  fontFamily: key.optional(),
  fontSize: z.number().positive().max(100).optional(),
  borderBottom: border.optional(),
  borderTop: border.optional(),
  borderLeft: border.optional(),
  borderRight: border.optional(),
});
const assignment = z.looseObject({
  id: key,
  corpId: key.nullable(),
  cells: z.record(key, text),
  slots: z.record(key, key).optional(),
  appearance: z
    .record(
      key,
      z.object({ suffix: text.optional(), color: color.optional(), bold: z.boolean().optional() }),
    )
    .optional(),
  sourceCells: z.record(key, sourceCell).optional(),
  sourceRow: z.int().positive().optional(),
  sourceHeight: z.number().positive().max(512).optional(),
});
const sheet = z.looseObject({
  id: key,
  name: key,
  rows: z.array(assignment).max(2_000),
  layout: columnLayout.optional(),
  source: z
    .looseObject({
      titleLines: z.array(text),
      groupBackgrounds: z.record(key, color).optional(),
      headerBackground: color.optional(),
      headingFont: key.optional(),
      merges: z.array(z.object({ columns: keys, rowIds: keys })).optional(),
    })
    .optional(),
});
const monthKey = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
const demoSchema = z.object({
  version: z.literal(1),
  plannedLeaveDisplay: z.enum(["column", "below-name", "hidden"]).optional(),
  doctors: z.record(key, z.object({ corpId: key, name: key, aliases: z.array(text) })),
  fields: z.array(
    z.looseObject({
      id: key,
      label: key,
      kind: z.enum(["group", "text", "number"]),
      options: z.array(text),
      columnWidth: z.number().min(32).max(1_024).optional(),
      cellColor: color.optional(),
      groupLeadTitle: text.optional(),
    }),
  ),
  months: z.record(
    monthKey,
    z.looseObject({
      sheets: z.array(sheet).min(1),
      special: z.array(assignment).max(2_000),
      hasOnlyPlannedLeave: z.literal(true).optional(),
      specialLayout: columnLayout.optional(),
      doctorRanks: z.record(key, z.array(text)).optional(),
      groupLeads: z.record(key, z.record(key, key)).optional(),
      plannedLeave: z
        .record(
          key,
          z.union([
            z.array(text),
            z.record(z.string().regex(/^(?:[1-9]|[12]\d|3[01])$/), z.enum(["full", "AM", "PM"])),
          ]),
        )
        .optional(),
    }),
  ),
});

const invalidWorkbook = "Choose a prepared Ward Assignment preview file.";

export function parseLocalWardPreview(json: string): WardDemo {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(invalidWorkbook);
  }
  const result = demoSchema.safeParse(value);
  if (!result.success || !Object.keys(result.data.months).length) throw new Error(invalidWorkbook);
  return result.data;
}
