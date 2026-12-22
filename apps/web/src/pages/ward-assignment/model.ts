import type { PlannedLeaveEntry } from "./planned-leave";
import type { WardXlsxCellFormat } from "./ward-xlsx-cell-style";
import type { WardXlsxEdit } from "./ward-xlsx-structure";

export interface Doctor {
  corpId: string;
  name: string;
  aliases: string[];
}

export type DoctorSlot = "intern" | "resident" | "senior";
export type AssignmentSlot = string;
export const defaultDoctorColumns: readonly DoctorSlot[] = ["intern", "resident", "senior"];
export type PlannedLeaveDisplay = "column" | "below-name" | "hidden";

export interface AssignmentAppearance {
  suffix?: string;
  color?: string;
  bold?: boolean;
}

export const plannedLeaveKeys = {
  intern: "leave-intern",
  resident: "leave-resident",
  senior: "leave-senior",
  additional: "leave-additional",
} satisfies Record<DoctorSlot | "additional", string>;

export interface WardSourceCell extends WardXlsxCellFormat {
  reviewReadOnly?: true;
  text?: string;
  nativeValue?: string;
  nativeStyleId?: string;
  nativeFormat?: WardXlsxCellFormat;
  fontFamily?: string;
  wrapText?: boolean;
  shrinkToFit?: boolean;
  dateNumberFormat?: boolean;
  timeNumberFormat?: boolean;
}

export interface WardSheetSource {
  titleLines: string[];
  native?: {
    index: number;
    columns: { key: string; width: number; hidden?: boolean }[];
    dailyColumns: string[];
    frozenRows: number;
    leavePartners: Record<string, string>;
    calendarHeader?: number;
    calendarWeekdayRow?: number;
    calendarDate1904?: true;
    mergesEdited?: true;
  };
  groupBackgrounds?: Record<string, string>;
  groupLeads?: Record<string, string>;
  headerBackground?: string;
  headingFont?: string;
  merges?: { columns: string[]; rowIds: string[] }[];
}

export interface AssignmentRow {
  id: string;
  corpId: string | null;
  slots?: Partial<Record<AssignmentSlot, string>>;
  appearance?: Partial<Record<AssignmentSlot, AssignmentAppearance>>;
  cells: Record<string, string>;
  sourceRow?: number;
  sourceHeight?: number;
  sourceCells?: Record<string, WardSourceCell>;
}

export interface VerticalMerge {
  columnKey: string;
  rowIds: string[];
}

export interface SheetLayout {
  firstDoctorRowId?: string | null;
  groupBy?: string;
  doctorColumns?: string[];
  columnOrder?: string[];
  hiddenColumns?: string[];
  frozenThrough?: string | null;
  columnWidths?: Record<string, number>;
  columnLabels?: Record<string, string>;
  merges?: VerticalMerge[];
  autoMergeBlocked?: { columnKey: string; rowId: string }[];
}

export interface WardSheet {
  id: string;
  name: string;
  rows: AssignmentRow[];
  layout?: SheetLayout;
  source?: WardSheetSource;
}

export function firstDoctorRow(
  sheet: Pick<WardSheet, "source" | "layout" | "rows">,
): number | undefined {
  const native = sheet.source?.native;
  if (!native) return 0;
  const anchor = sheet.layout?.firstDoctorRowId;
  if (anchor === null) return undefined;
  if (anchor !== undefined) {
    const row = sheet.rows.findIndex(({ id }) => id === anchor);
    return row >= 0 ? row : undefined;
  }
  if (native.frozenRows > 0 && native.frozenRows < sheet.rows.length) return native.frozenRows;
}

export interface WardMonth {
  sheets: WardSheet[];
  special: AssignmentRow[];
  nativeWorkbook?: {
    fileName: string;
    bytes: Uint8Array;
    edits: WardXlsxEdit[];
    styleVersion?: number;
  };
  hasOnlyPlannedLeave?: true;
  specialLayout?: SheetLayout;
  plannedLeave?: Record<string, PlannedLeaveEntry>;
  doctorRanks?: Record<string, string[]>;
  groupLeads?: Record<string, Record<string, string>>;
}

export interface WardField {
  id: string;
  label: string;
  kind: "group" | "text" | "number";
  options: string[];
  columnWidth?: number;
  cellColor?: string;
  groupLeadTitle?: string;
}

export function defaultFieldWidth(fieldId: string): number {
  if (fieldId === "ward") return 90;
  if (fieldId === "specialty") return 158;
  return 110;
}

export function getGroupLeadTitle(field: WardField): string {
  return field.groupLeadTitle ?? (field.id === "team" ? "Consultant i/c" : "");
}

export interface WardDemo {
  version: 1;
  plannedLeaveDisplay?: PlannedLeaveDisplay;
  doctors: Record<string, Doctor>;
  fields: WardField[];
  months: Record<string, WardMonth>;
}

export interface DoctorMatch {
  doctor: Doctor;
  score: number;
  reason: "corp-id" | "name" | "alias" | "similar-name";
}

export interface DoctorContactUpdate {
  row: Doctor;
  existingCorpId: string | null;
}

const baseSheets = [
  { id: "junior", name: "Junior AC_Resident" },
  { id: "senior", name: "Senior" },
  { id: "intern", name: "Intern" },
];
const legacyRankSlots: Readonly<Record<string, DoctorSlot>> = {
  junior: "resident",
  senior: "senior",
  intern: "intern",
};

export function createWardMonth(): WardMonth {
  return {
    sheets: baseSheets.map((sheet) => ({ ...sheet, rows: [] })),
    special: [],
    plannedLeave: {},
    doctorRanks: {},
  };
}

export function getWardMonth(state: WardDemo, monthKey: string): WardMonth {
  const month = Object.hasOwn(state.months, monthKey) ? state.months[monthKey] : undefined;
  return month ? withDoctorRanks(withSharedPlannedLeave(month)) : createWardMonth();
}

export function assignedDoctor(row: AssignmentRow, slot: AssignmentSlot): string {
  if (slot === "additional") return row.corpId ?? "";
  return row.slots && Object.hasOwn(row.slots, slot) ? (row.slots[slot] ?? "") : "";
}

export function withDoctorRanks(month: WardMonth): WardMonth {
  if (month.doctorRanks) return month;
  const ranks = new Map<string, Set<string>>();
  function migrate(row: AssignmentRow, preferred?: AssignmentSlot): AssignmentRow {
    const rank = row.cells.rank?.trim();
    if (!rank) return row;
    const ids = new Set(assignmentDoctorIds(row));
    const corpId = preferred
      ? assignedDoctor(row, preferred)
      : ids.size === 1
        ? ids.values().next().value
        : "";
    if (!corpId) return row;
    const values = ranks.get(corpId) ?? new Set<string>();
    values.add(rank);
    ranks.set(corpId, values);
    const cells = { ...row.cells };
    delete cells.rank;
    return { ...row, cells };
  }
  const sheets = month.sheets.map((sheet) => ({
    ...sheet,
    rows: sheet.rows.map((row) => migrate(row, legacyRankSlots[sheet.id])),
  }));
  const special = month.special.map((row) => migrate(row, "additional"));
  return {
    ...month,
    sheets,
    special,
    doctorRanks: Object.fromEntries([...ranks].map(([id, values]) => [id, [...values]])),
  };
}

export function withSharedPlannedLeave(month: WardMonth): WardMonth {
  if (month.plannedLeave) return month;

  const values = new Map<string, Set<string>>();
  const migrateRow = (row: AssignmentRow) => {
    const cells = { ...row.cells };
    for (const slot of ["intern", "resident", "senior", "additional"] as const) {
      const key = plannedLeaveKeys[slot];
      const corpId = assignedDoctor(row, slot);
      const leave = cells[key]?.trim();
      if (!corpId || !leave) continue;
      const entries = values.get(corpId) ?? new Set<string>();
      entries.add(leave);
      values.set(corpId, entries);
      delete cells[key];
    }
    return { ...row, cells };
  };
  const sheets = month.sheets.map((sheet) => ({ ...sheet, rows: sheet.rows.map(migrateRow) }));
  const special = month.special.map(migrateRow);
  return {
    ...month,
    sheets,
    special,
    plannedLeave: Object.fromEntries(
      [...values].map(([corpId, entries]) => [corpId, [...entries]]),
    ),
  };
}

export function isWardMonthKey(monthKey: string): boolean {
  return /^\d{4}-(?:0[1-9]|1[0-2])$/.test(monthKey);
}

export function replaceWardMonth(state: WardDemo, monthKey: string, month: WardMonth): WardDemo {
  if (!isWardMonthKey(monthKey)) {
    throw new Error("Choose a valid roster month.");
  }
  return { ...state, months: { ...state.months, [monthKey]: month } };
}

export function removeWardField(state: WardDemo, fieldId: string): WardDemo {
  if (!state.fields.some((field) => field.id === fieldId)) return state;
  function removeValue(row: AssignmentRow): AssignmentRow {
    if (!Object.hasOwn(row.cells, fieldId) && !Object.hasOwn(row.slots ?? {}, fieldId)) return row;
    const cells = { ...row.cells };
    const slots = { ...row.slots };
    const appearance = { ...row.appearance };
    delete cells[fieldId];
    delete slots[fieldId];
    delete appearance[fieldId];
    return { ...row, cells, slots, appearance };
  }
  function removeFromLayout(layout?: SheetLayout): SheetLayout | undefined {
    if (!layout) return layout;
    const columnWidths = layout.columnWidths && { ...layout.columnWidths };
    const columnLabels = layout.columnLabels && { ...layout.columnLabels };
    if (columnWidths) delete columnWidths[fieldId];
    if (columnLabels) delete columnLabels[fieldId];
    return {
      ...layout,
      groupBy: layout.groupBy === fieldId ? undefined : layout.groupBy,
      doctorColumns: layout.doctorColumns?.filter((key) => key !== fieldId),
      columnOrder: layout.columnOrder?.filter((key) => key !== fieldId),
      hiddenColumns: layout.hiddenColumns?.filter((key) => key !== fieldId),
      frozenThrough:
        layout.frozenThrough === fieldId || layout.frozenThrough === `leave-${fieldId}`
          ? null
          : layout.frozenThrough,
      columnWidths,
      columnLabels,
      merges: layout.merges?.filter((merge) => merge.columnKey !== fieldId),
      autoMergeBlocked: layout.autoMergeBlocked?.filter((cell) => cell.columnKey !== fieldId),
    };
  }
  function removeFromGroupLeads(groupLeads?: WardMonth["groupLeads"]) {
    if (!groupLeads || !Object.hasOwn(groupLeads, fieldId)) return groupLeads;
    const next = { ...groupLeads };
    delete next[fieldId];
    return next;
  }
  return {
    ...state,
    fields: state.fields.filter((field) => field.id !== fieldId),
    months: Object.fromEntries(
      Object.entries(state.months).map(([key, month]) => [
        key,
        {
          ...month,
          ...(fieldId === "rank" && { doctorRanks: {} }),
          sheets: month.sheets.map((sheet) => ({
            ...sheet,
            rows: sheet.rows.map(removeValue),
            ...(sheet.layout && { layout: removeFromLayout(sheet.layout) }),
          })),
          special: month.special.map(removeValue),
          ...(month.specialLayout && { specialLayout: removeFromLayout(month.specialLayout) }),
          ...(month.groupLeads && { groupLeads: removeFromGroupLeads(month.groupLeads) }),
        },
      ]),
    ),
  };
}

export function createAssignmentRow(corpId: string | null = null): AssignmentRow {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { id, corpId, cells: {} };
}

export function assignmentDoctorIds(row: AssignmentRow): string[] {
  const ids = Object.values(row.slots ?? {}).filter((id): id is string => Boolean(id));
  if (row.corpId) ids.push(row.corpId);
  return ids;
}

export function hasRegularAssignment(month: WardMonth, corpId: string): boolean {
  return month.sheets.some((sheet) =>
    sheet.rows.some((row) => assignmentDoctorIds(row).includes(corpId)),
  );
}

export function participantIds(month: WardMonth): Set<string> {
  const participants = new Set(
    month.sheets.flatMap((sheet) => sheet.rows.flatMap(assignmentDoctorIds)),
  );
  for (const row of month.special) {
    if (row.corpId) participants.add(row.corpId);
  }
  return participants;
}

export function normalizeCorpId(value: string): string {
  return value.normalize("NFKC").trim().toUpperCase();
}

function nameTokens(value: string): string[] {
  return (
    value
      .normalize("NFKD")
      .toLowerCase()
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function editSimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const row = [i];
    for (let j = 1; j <= right.length; j++) {
      const change = left[i - 1] === right[j - 1] ? 0 : 1;
      row.push(Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + change));
    }
    previous = row;
  }
  return 1 - previous[right.length]! / Math.max(left.length, right.length);
}

function similarName(left: string[], right: string[]): number {
  const leftSorted = [...left].sort().join(" ");
  const rightSorted = [...right].sort().join(" ");
  const inOrder = editSimilarity(left.join(" "), right.join(" "));
  const outOfOrder = editSimilarity(leftSorted, rightSorted) * 0.96;
  return Math.max(inOrder, outOfOrder);
}

export function rankDoctorMatches(row: Doctor, doctors: Record<string, Doctor>): DoctorMatch[] {
  const incomingId = normalizeCorpId(row.corpId);
  const incoming = [row.name, ...row.aliases].map(nameTokens).filter((tokens) => tokens.length);
  const matches: DoctorMatch[] = [];
  for (const doctor of Object.values(doctors)) {
    if (normalizeCorpId(doctor.corpId) === incomingId) {
      matches.push({ doctor, score: 1, reason: "corp-id" });
      continue;
    }
    const name = nameTokens(doctor.name);
    if (name.length && incoming[0]?.join(" ") === name.join(" ")) {
      matches.push({ doctor, score: 0.99, reason: "name" });
      continue;
    }
    const existing = [name, ...doctor.aliases.map(nameTokens)].filter((tokens) => tokens.length);
    let score = 0;
    let aliasMatch = false;
    for (const candidate of incoming) {
      for (const known of existing) {
        if (candidate.join(" ") === known.join(" ")) aliasMatch = true;
        score = Math.max(score, similarName(candidate, known));
      }
    }
    if (aliasMatch) matches.push({ doctor, score: 0.97, reason: "alias" });
    else if (score >= 0.6) matches.push({ doctor, score, reason: "similar-name" });
  }
  return matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.doctor.name.localeCompare(b.doctor.name) ||
      a.doctor.corpId.localeCompare(b.doctor.corpId),
  );
}

function cleanName(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

function mergeAliases(name: string, values: string[]): string[] {
  const seen = new Set([nameTokens(name).join(" ")]);
  const aliases: string[] = [];
  for (const value of values) {
    const alias = cleanName(value);
    const key = nameTokens(alias).join(" ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    aliases.push(alias);
  }
  return aliases;
}

function remapMonth(stored: WardMonth, changes: ReadonlyMap<string, string>): WardMonth {
  const month = withDoctorRanks(withSharedPlannedLeave(stored));
  const remap = (id: string) => changes.get(id) ?? id;
  const remapRow = (row: AssignmentRow): AssignmentRow => {
    if (!assignmentDoctorIds(row).some((id) => changes.has(id))) return row;
    const slots = row.slots && { ...row.slots };
    if (slots) for (const [column, id] of Object.entries(slots)) if (id) slots[column] = remap(id);
    return { ...row, corpId: row.corpId ? remap(row.corpId) : null, ...(slots && { slots }) };
  };
  return {
    ...month,
    sheets: month.sheets.map((sheet) => ({ ...sheet, rows: sheet.rows.map(remapRow) })),
    special: month.special.map(remapRow),
    plannedLeave: Object.fromEntries(
      Object.entries(month.plannedLeave ?? {}).map(([id, leave]) => [remap(id), leave]),
    ),
    doctorRanks: Object.fromEntries(
      Object.entries(month.doctorRanks ?? {}).map(([id, ranks]) => [remap(id), ranks]),
    ),
    ...(month.groupLeads && {
      groupLeads: Object.fromEntries(
        Object.entries(month.groupLeads).map(([field, groups]) => [
          field,
          Object.fromEntries(Object.entries(groups).map(([group, id]) => [group, remap(id)])),
        ]),
      ),
    }),
  };
}

export function applyDoctorContactImport(
  state: WardDemo,
  updates: readonly DoctorContactUpdate[],
): WardDemo {
  const incomingIds = new Set<string>();
  const selectedIds = new Set<string>();
  const corrections = new Map<string, string>();
  const nextDoctors = { ...state.doctors };

  for (const { row, existingCorpId } of updates) {
    const corpId = normalizeCorpId(row.corpId);
    const name = cleanName(row.name);
    const selected = existingCorpId === null ? null : normalizeCorpId(existingCorpId);
    if (!corpId || !name) throw new Error("Each contact row needs a Corp ID and a name.");
    if (incomingIds.has(corpId)) throw new Error(`Corp ID ${corpId} appears more than once.`);
    incomingIds.add(corpId);
    if (Object.hasOwn(state.doctors, corpId) && selected !== corpId) {
      throw new Error(
        `Corp ID ${corpId} already belongs to an existing doctor. Select that record.`,
      );
    }

    let existing: Doctor | undefined;
    if (selected !== null) {
      if (!Object.hasOwn(state.doctors, selected)) {
        throw new Error(`The selected doctor ${selected} no longer exists.`);
      }
      if (selectedIds.has(selected)) {
        throw new Error(`Doctor ${selected} was selected for more than one contact row.`);
      }
      selectedIds.add(selected);
      existing = state.doctors[selected];
      if (selected !== corpId) {
        corrections.set(selected, corpId);
        delete nextDoctors[selected];
      }
    }
    nextDoctors[corpId] = {
      corpId,
      name,
      aliases: mergeAliases(name, [
        ...row.aliases,
        ...(existing ? [existing.name, ...existing.aliases] : []),
      ]),
    };
  }

  const months = corrections.size
    ? Object.fromEntries(
        Object.entries(state.months).map(([key, month]) => [key, remapMonth(month, corrections)]),
      )
    : state.months;
  return { ...state, months, doctors: nextDoctors };
}
