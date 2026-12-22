import type { AssignmentRow, WardDemo } from "./model";
import {
  assignedDoctor,
  defaultDoctorColumns,
  firstDoctorRow,
  getWardMonth,
  isWardMonthKey,
} from "./model";
import type { LeaveDays } from "./planned-leave";
import { daysInMonth, readPlannedLeave } from "./planned-leave";
import { indexVerticalMerges } from "./sheet-viewport";
import type { SourceRectangle } from "./source-geometry";
import { indexSourceRectangles, sourceVerticalMerges } from "./source-geometry";
import { excelColumnName } from "./ward-xlsx";

export const WARD_AGENT_CONTACT_SHEET_NAME = "Doctor Contact List";
export const WARD_AGENT_ADDITIONAL_SHEET_ID = "additional-doctors";

export interface WardAgentLocation {
  sheetName: string;
  /** A1 address or rectangular merge range in the exported workbook. */
  address: string;
}

export interface WardAgentAssignment extends WardAgentLocation {
  corpId?: string;
  rawText?: string;
  /** Non-empty worksheet leave that still needs to be assigned or confirmed. */
  rawPlannedLeave?: string;
  leaveAddress?: string;
}

export interface WardAgentContactRow {
  corpId: string;
  name: string;
  participates: boolean;
  locations: WardAgentLocation[];
  fullDays: number[];
  amDays: number[];
  pmDays: number[];
}

export type WardAgentExportIssue =
  | {
      kind:
        | "unresolved-doctor"
        | "unknown-doctor"
        | "conflicting-assignment"
        | "unresolved-leave"
        | "invalid-location";
      location: WardAgentLocation;
      text: string;
    }
  | { kind: "missing-location"; sheetId: string; rowId: string; columnKey: string }
  | { kind: "unverified-contact" | "unknown-leave-doctor"; corpId: string }
  | { kind: "unconfirmed-leave"; corpId: string; text: string };

export interface WardAgentContactList {
  month: string;
  rows: WardAgentContactRow[];
  issues: WardAgentExportIssue[];
}

function readDays(entry: LeaveDays, lastDay: number) {
  const fullDays: number[] = [];
  const amDays: number[] = [];
  const pmDays: number[] = [];
  for (const [key, period] of Object.entries(entry)) {
    const day = Number(key);
    if (!Number.isInteger(day) || String(day) !== key || day < 1 || day > lastDay) return null;
    if (period === "full") fullDays.push(day);
    else if (period === "AM") amDays.push(day);
    else if (period === "PM") pmDays.push(day);
    else return null;
  }
  return { fullDays, amDays, pmDays };
}

function normalizedAddress(raw: string): string | null {
  const address = raw.toUpperCase().replaceAll("$", "");
  const parse = (reference: string) => {
    const parts = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(reference);
    if (!parts) return;
    let column = 0;
    for (const letter of parts[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
    const row = Number(parts[2]);
    if (column <= 16_384 && row <= 1_048_576) return { column, row };
  };
  const [first, last, extra] = address.split(":");
  const start = first && parse(first);
  if (!start || extra !== undefined) return null;
  if (last === undefined) return address;
  const end = parse(last);
  return end && end.column >= start.column && end.row >= start.row ? address : null;
}

/** Generate the current-month contact sheet from confirmed identities and final XLSX positions. */
export function buildWardAgentContactList(
  state: WardDemo,
  month: string,
  assignments: readonly WardAgentAssignment[],
): WardAgentContactList {
  const lastDay = isWardMonthKey(month) ? daysInMonth(month) : 0;
  if (!lastDay) throw new Error("Choose a valid roster month.");

  const issues: WardAgentExportIssue[] = [];
  const contacts = new Map<string, WardAgentContactRow>();
  for (const [key, doctor] of Object.entries(state.doctors)) {
    const { corpId, name } = doctor;
    // Early previews synthesized IDs for printed names. Those IDs cannot enter a manager's roster.
    if (!corpId.trim() || !name.trim() || key !== corpId || /^PREVIEW-\d+$/iu.test(corpId)) {
      issues.push({ kind: "unverified-contact", corpId });
      continue;
    }
    contacts.set(corpId, {
      corpId,
      name,
      participates: false,
      locations: [],
      fullDays: [],
      amDays: [],
      pmDays: [],
    });
  }

  const seenLocations = new Map<string, string>();
  for (const {
    corpId,
    sheetName,
    address,
    rawText,
    rawPlannedLeave,
    leaveAddress,
  } of assignments) {
    const normalized = normalizedAddress(address);
    if (!sheetName.trim() || !normalized) {
      issues.push({
        kind: "invalid-location",
        location: { sheetName, address },
        text: rawText || corpId || "",
      });
      continue;
    }
    const location = { sheetName, address: normalized };
    if (rawPlannedLeave?.trim())
      issues.push({
        kind: "unresolved-leave",
        location: {
          sheetName,
          address: (leaveAddress && normalizedAddress(leaveAddress)) || normalized,
        },
        text: rawPlannedLeave,
      });
    if (!corpId) {
      if (rawText?.trim()) issues.push({ kind: "unresolved-doctor", location, text: rawText });
      continue;
    }
    const contact = contacts.get(corpId);
    if (!contact) {
      issues.push({ kind: "unknown-doctor", location, text: rawText || corpId });
      continue;
    }
    const key = JSON.stringify([sheetName, normalized]);
    const existing = seenLocations.get(key);
    if (existing !== undefined) {
      if (existing !== corpId)
        issues.push({ kind: "conflicting-assignment", location, text: `${existing}, ${corpId}` });
      continue;
    }
    seenLocations.set(key, corpId);
    contact.participates = true;
    contact.locations.push(location);
  }

  const current = getWardMonth(state, month);
  for (const [corpId, entry] of Object.entries(current.plannedLeave ?? {})) {
    const contact = contacts.get(corpId);
    if (!contact) {
      issues.push({ kind: "unknown-leave-doctor", corpId });
      continue;
    }
    const leave = readPlannedLeave(entry, month);
    const groups = leave.needsReview ? null : readDays(leave.days, lastDay);
    if (groups) Object.assign(contact, groups);
    else {
      issues.push({
        kind: "unconfirmed-leave",
        corpId,
        text: leave.needsReview ? leave.display : JSON.stringify(entry),
      });
    }
  }

  const rows = [...contacts.values()].sort((left, right) =>
    left.corpId.localeCompare(right.corpId),
  );
  return { month, rows, issues };
}

type FindWardAgentLocation = (
  sheetId: string,
  rowId: string,
  columnKey: string,
) => WardAgentLocation | undefined;

/** The writer supplies final cell positions after handling headers, moves and merges. */
export function buildWardAgentContactListFromLayout(
  state: WardDemo,
  month: string,
  locate: FindWardAgentLocation,
): WardAgentContactList {
  const current = getWardMonth(state, month);
  const assignments: WardAgentAssignment[] = [];
  const missing: WardAgentExportIssue[] = [];

  function collect(sheetId: string, row: AssignmentRow, slot: string, columnKey = slot) {
    const corpId = assignedDoctor(row, slot);
    const rawText = row.cells[columnKey];
    const leaveKey = `leave-${slot}`;
    const rawPlannedLeave = corpId
      ? undefined
      : (row.cells[leaveKey] ?? row.sourceCells?.[leaveKey]?.text);
    if (!corpId && !rawText?.trim() && !rawPlannedLeave?.trim()) return;
    const location = locate(sheetId, row.id, columnKey);
    if (location) {
      assignments.push({
        ...location,
        corpId,
        rawText,
        rawPlannedLeave,
        leaveAddress: rawPlannedLeave?.trim()
          ? locate(sheetId, row.id, leaveKey)?.address
          : undefined,
      });
    } else missing.push({ kind: "missing-location", sheetId, rowId: row.id, columnKey });
  }

  for (const sheet of current.sheets) {
    for (const row of sheet.rows) {
      for (const column of sheet.layout?.doctorColumns ?? defaultDoctorColumns) {
        collect(sheet.id, row, column);
      }
    }
  }
  const regularIds = new Set(assignments.map(({ corpId }) => corpId).filter(Boolean));
  for (const row of current.special) {
    // The Additional Doctors worksheet excludes rows already assigned in the regular sheets.
    if (!regularIds.has(row.corpId ?? ""))
      collect(WARD_AGENT_ADDITIONAL_SHEET_ID, row, "additional", "doctor");
  }

  const result = buildWardAgentContactList(state, month, assignments);
  return { ...result, issues: [...result.issues, ...missing] };
}

/** Prepare contacts from the same coordinates the native workbook writer will serialize. */
export function prepareWardAgentXlsx(state: WardDemo, month: string): WardAgentContactList {
  const current = getWardMonth(state, month);
  if (!current.nativeWorkbook) throw new Error("Open an Excel workbook before sending.");
  if (!Object.keys(state.doctors).length)
    throw new Error("Import the Doctor Contact List before sending.");
  if (!current.sheets.some((sheet) => sheet.source?.native && sheet.layout?.doctorColumns?.length))
    throw new Error("Mark the personnel columns before sending.");

  const assignments: WardAgentAssignment[] = [];
  for (const sheet of current.sheets) {
    const native = sheet.source?.native;
    if (!native) continue;
    const people = new Set(sheet.layout?.doctorColumns);
    const bodyStart = firstDoctorRow(sheet);
    if (bodyStart === undefined) {
      if (people.size) throw new Error(`Set the first doctor row in ${sheet.name} before sending.`);
      continue;
    }
    const columns = new Map(native.columns.map((column, index) => [column.key, index]));
    const rectangles = indexSourceRectangles(sheet.rows, native.columns, sheet.source?.merges);
    const vertical = indexVerticalMerges(sheet.rows, sourceVerticalMerges(sheet.source?.merges));
    for (const key of people) {
      const column = columns.get(key);
      if (column === undefined) throw new Error(`A personnel column in ${sheet.name} is missing.`);
      const letters = excelColumnName(column);
      const leaveKey = native.leavePartners[key];
      const leaveColumn = leaveKey === undefined ? undefined : columns.get(leaveKey);
      for (let index = bodyStart; index < sheet.rows.length; index++) {
        const row = sheet.rows[index]!;
        const rectangle: SourceRectangle | undefined = rectangles.get(index)?.get(column);
        if (rectangle && rectangle.startColumn !== column) continue;
        const span = vertical.get(key)?.get(index);
        const first = rectangle?.startRow ?? span?.start ?? index;
        const last = rectangle?.endRow ?? span?.end ?? index;
        const anchor = sheet.rows[first]!;
        // Bind IDs from the visible anchor. A conflicting member ID remains an export issue.
        const corpId = assignedDoctor(row, key) || assignedDoctor(anchor, key);
        const rawText = index === first ? row.cells[key] : undefined;
        const rawPlannedLeave =
          leaveKey !== undefined && (!corpId || !Object.hasOwn(current.plannedLeave ?? {}, corpId))
            ? row.cells[leaveKey]
            : undefined;
        if (!corpId && !rawText?.trim() && !rawPlannedLeave?.trim()) continue;
        const start = `${letters}${first + 1}`;
        const end = `${excelColumnName(rectangle?.endColumn ?? column)}${last + 1}`;
        assignments.push({
          sheetName: sheet.name,
          address: start === end ? start : `${start}:${end}`,
          corpId,
          rawText,
          rawPlannedLeave,
          leaveAddress:
            leaveColumn === undefined ? undefined : `${excelColumnName(leaveColumn)}${index + 1}`,
        });
      }
    }
  }
  const regularIds = new Set(assignments.map(({ corpId }) => corpId).filter(Boolean));
  let extraRow = 2;
  for (const { corpId } of current.special) {
    if (corpId && !regularIds.has(corpId)) {
      assignments.push({ sheetName: "Additional doctors", address: `A${extraRow++}`, corpId });
    }
  }
  return buildWardAgentContactList(state, month, assignments);
}

/** Sheet cells are plain exported text. The XLSX writer must not interpret them as formulas. */
export function wardAgentContactListCells(contactList: WardAgentContactList): string[][] {
  if (contactList.issues.length) {
    const items = contactList.issues.slice(0, 5).map((issue) => {
      if ("location" in issue) {
        const { sheetName, address } = issue.location;
        return `${sheetName}!${address}${issue.text ? ` (${issue.text})` : ""}`;
      }
      if ("corpId" in issue) return `Corp ID ${issue.corpId}`;
      return `${issue.sheetId}!${issue.columnKey}`;
    });
    const remaining = contactList.issues.length - items.length;
    throw new Error(
      `Review unresolved doctors and leave before sending. ${items.join(", ")}${remaining ? ` and ${remaining} more` : ""}.`,
    );
  }
  return [
    ["Corp ID", "Name", "Participates", "Ward Assignment locations", "Full day", "AM", "PM"],
    ...contactList.rows.map((row) => [
      row.corpId,
      row.name,
      row.participates ? "Yes" : "No",
      row.locations
        .map(({ sheetName, address }) => `'${sheetName.replaceAll("'", "''")}'!${address}`)
        .join("\n"),
      row.fullDays.join(", "),
      row.amDays.join(", "),
      row.pmDays.join(", "),
    ]),
  ];
}
