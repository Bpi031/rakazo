import { normalizeAssignmentName, splitAssignmentLabel } from "../assignment-label";
import type { WardSheet } from "../model";
import { rankDoctorMatches } from "../model";
import { indexVerticalMerges } from "../sheet-viewport";
import { indexSourceRectangles, sourceVerticalMerges } from "../source-geometry";
import type {
  ReviewCell,
  ReviewColumnOverride,
  ReviewDoctor,
  ReviewEditableName,
  ReviewIssue,
  ReviewNameEntry,
  ReviewOptions,
  ReviewPatch,
  ReviewRegion,
} from "./review-types";
import { reviewCellKey } from "./review-types";

export interface ReviewPerson {
  cell: ReviewCell;
  raw: string;
  start: number;
  end: number;
  corpId?: string;
}

export interface ReviewPersonColumn {
  column: number;
  start: number;
  end: number;
  people: ReviewPerson[];
}

export interface ReviewSheetGeometry {
  sheet: WardSheet;
  sheetIndex: number;
  keys: string[];
  overrides: ReadonlyMap<number, ReviewColumnOverride>;
  value: (row: number, column: number) => string;
  span: (
    row: number,
    column: number,
  ) => { row: number; column: number; end: number; right: number };
  editable: (row: number, column: number) => boolean;
}

export function reviewSheetGeometry(
  sheet: WardSheet,
  index: number,
  overrides: readonly ReviewColumnOverride[],
): ReviewSheetGeometry {
  const sheetIndex = sheet.source?.native?.index ?? index;
  const columns = sheet.source?.native?.columns ?? [];
  const keys = columns.map(({ key }) => key);
  const rectangles = indexSourceRectangles(sheet.rows, columns, sheet.source?.merges);
  const vertical = indexVerticalMerges(sheet.rows, sourceVerticalMerges(sheet.source?.merges));
  const span: ReviewSheetGeometry["span"] = (row, column) => {
    const rectangle = rectangles.get(row)?.get(column);
    if (rectangle) {
      return {
        row: rectangle.startRow,
        column: rectangle.startColumn,
        end: rectangle.endRow,
        right: rectangle.endColumn,
      };
    }
    const merged = vertical.get(keys[column] ?? "")?.get(row);
    return { row: merged?.start ?? row, column, end: merged?.end ?? row, right: column };
  };
  return {
    sheet,
    sheetIndex,
    keys,
    overrides: new Map(
      overrides
        .filter((override) => override.sheetIndex === sheetIndex)
        .map((override) => [override.column, override]),
    ),
    value(row, column) {
      const key = keys[column];
      return key === undefined ? "" : (sheet.rows[row]?.cells[key] ?? "");
    },
    span,
    editable(row, column) {
      const key = keys[column];
      const record = sheet.rows[row];
      if (key === undefined || !record || record.sourceCells?.[key]?.reviewReadOnly) return false;
      if (record.cells[key]?.startsWith("=")) return false;
      const anchor = span(row, column);
      return anchor.row === row && anchor.column === column;
    },
  };
}

interface ParsedName {
  name: string;
  start: number;
  end: number;
  exact: string[];
  multiple: boolean;
  candidates?: string[];
}

function nameLike(text: string) {
  return text.length <= 160 && /\p{L}/u.test(text) && !/^[=\d]+/.test(text);
}

export function indexReviewNames(doctors: readonly ReviewDoctor[]) {
  const exact = new Map<string, string[]>();
  const contacts = Object.fromEntries(
    doctors.map((doctor) => [doctor.corpId, { ...doctor, aliases: [...(doctor.aliases ?? [])] }]),
  );
  for (const doctor of doctors) {
    for (const label of [doctor.name, ...(doctor.aliases ?? [])]) {
      const name = normalizeAssignmentName(label);
      if (!name) continue;
      const ids = exact.get(name) ?? [];
      if (!ids.includes(doctor.corpId)) ids.push(doctor.corpId);
      exact.set(name, ids);
    }
  }
  const parsed = new Map<string, ParsedName>();
  const suggestions = new Map<string, { candidates: string[]; likely?: string }>();
  function parse(raw: string): ParsedName {
    const saved = parsed.get(raw);
    if (saved) return saved;
    const trim = raw.trim();
    const unmarked = exact.has(normalizeAssignmentName(trim))
      ? trim
      : splitAssignmentLabel(raw).name;
    const title = /^dr\.?\s+/iu.exec(unmarked)?.[0] ?? "";
    const start = raw.length - raw.trimStart().length;
    const full = exact.get(normalizeAssignmentName(unmarked));
    const name = full?.length ? unmarked : unmarked.slice(title.length);
    const prefix = full?.length ? 0 : title.length;
    const exactIds = exact.get(normalizeAssignmentName(name)) ?? [];
    const namesWithoutNotes = name.replace(/\([^()]*\)|（[^（）]*）/g, "");
    function exactPart(piece: string) {
      const core = splitAssignmentLabel(piece).name.replace(/^dr\.?\s+/iu, "");
      return exact.get(normalizeAssignmentName(core)) ?? [];
    }
    let pieces = namesWithoutNotes
      .split(/[\r\n／/、;；]|\s+[&＆+]\s+|\s+and\s+/iu)
      .map((part) => part.trim())
      .filter((part) => nameLike(part));
    if (pieces.length < 2 && /[,，]/u.test(namesWithoutNotes)) {
      const separated = namesWithoutNotes.split(/[,，]/u);
      if (separated.every((part) => exactPart(part).length)) pieces = separated;
    }
    const multiple = !exactIds.length && pieces.length > 1;
    const record = {
      name,
      start: start + prefix,
      end: start + unmarked.length,
      exact: exactIds,
      multiple,
      ...(multiple && { candidates: [...new Set(pieces.flatMap(exactPart))] }),
    };
    parsed.set(raw, record);
    return record;
  }
  function suggest(name: string) {
    const key = normalizeAssignmentName(name);
    let result = suggestions.get(key);
    if (!result) {
      const ranked = rankDoctorMatches({ corpId: "", name, aliases: [] }, contacts);
      const [first, second] = ranked;
      result = {
        candidates: ranked.slice(0, 5).map(({ doctor }) => doctor.corpId),
        likely:
          first && first.score >= 0.8 && (!second || first.score - second.score >= 0.12)
            ? first.doctor.corpId
            : undefined,
      };
      suggestions.set(key, result);
    }
    return result;
  }
  return { parse, suggest, contacts };
}

interface UnresolvedName extends ReviewNameEntry {
  parsed: ParsedName;
  likely?: string;
}

export function detectReviewPeople(
  geometry: ReviewSheetGeometry,
  options: Pick<ReviewOptions, "nameEdits" | "nameDecisions">,
  names: ReturnType<typeof indexReviewNames>,
) {
  const { sheet, keys, sheetIndex, overrides, span } = geometry;
  const edits = options.nameEdits?.size ? options.nameEdits : undefined;
  const namesAt = (row: number, column: number) =>
    edits?.get(reviewCellKey({ sheetIndex, row, column }));
  const bounds = new Map<number, { start: number; end: number }>();
  const doctorHeaders = new Map<number, number>();
  const leaveColumns = new Set(Object.values(sheet.source?.native?.leavePartners ?? {}));
  const doctorHeader = /^(?:(?:cover|ward)\s+)?(?:doctors?|physicians?)(?:\s+names?)?$/i;
  let firstPerson = sheet.rows.length;
  let lastPerson = -1;
  for (const [row] of sheet.rows.entries()) {
    for (const [column] of keys.entries()) {
      const override = overrides.get(column);
      if (
        override?.kind === "text" ||
        override?.kind === "attribute" ||
        leaveColumns.has(keys[column]!)
      )
        continue;
      const edit = namesAt(row, column);
      const raw = edit?.value ?? geometry.value(row, column);
      if (!nameLike(raw.trim())) continue;
      const merged = span(row, column);
      if (merged.row !== row || merged.column !== column) continue;
      if (!edit && doctorHeader.test(raw.trim()) && merged.right === column) {
        if (!doctorHeaders.has(column)) doctorHeaders.set(column, merged.end);
        continue;
      }
      const decision = options.nameDecisions.get(reviewCellKey({ sheetIndex, row, column }));
      const ids = names.parse(raw).exact;
      const corpId = decision ? decision.corpId : ids.length === 1 ? ids[0] : undefined;
      const ambiguous = !decision && ids.length > 1;
      // A previously linked doctor can leave the directory. Keep the cell visible for review.
      if (!ambiguous && !edit && !corpId) continue;
      firstPerson = Math.min(firstPerson, row);
      lastPerson = Math.max(lastPerson, merged.end);
      const range = bounds.get(column);
      bounds.set(column, {
        start: Math.min(range?.start ?? row, row),
        end: Math.max(range?.end ?? merged.end, merged.end),
      });
    }
  }

  const unresolved: UnresolvedName[] = [];
  const namePatches: ReviewPatch[] = [];
  const editableNames = new Map<string, ReviewEditableName>();
  const regions: ReviewRegion[] = [];
  const peopleColumns: ReviewPersonColumn[] = [];
  for (const [column] of keys.entries()) {
    const range = bounds.get(column);
    const manual = overrides.get(column)?.kind === "doctor";
    const header = doctorHeaders.get(column);
    if (leaveColumns.has(keys[column]!) || (!range && !manual && header === undefined)) continue;
    // Explicit headers let us catch a typo even when it is the only name on the
    // worksheet or appears before the first / after the last exact directory hit.
    const labelled = header !== undefined && (!range || header < range.start);
    const start = labelled ? header + 1 : lastPerson >= 0 ? firstPerson : 0;
    const end = labelled || lastPerson < 0 ? sheet.rows.length - 1 : lastPerson;
    const people: ReviewPerson[] = [];
    for (let row = start; row <= end; row++) {
      const raw = namesAt(row, column)?.value ?? geometry.value(row, column);
      if (!nameLike(raw.trim()) || (labelled && doctorHeader.test(raw.trim()))) continue;
      const merged = span(row, column);
      if (merged.row !== row || merged.column !== column) continue;
      const cell = { sheetIndex, row, column };
      const decision = options.nameDecisions.get(reviewCellKey(cell));
      if (decision?.corpId === null) continue;
      const parsed = names.parse(raw);
      const corpId = decision?.corpId ?? (parsed.exact.length === 1 ? parsed.exact[0] : undefined);
      const doctor =
        corpId && Object.hasOwn(names.contacts, corpId) ? names.contacts[corpId] : undefined;
      const withinEvidence = labelled || (!!range && row >= range.start && row <= range.end);
      const suggestion =
        parsed.candidates || parsed.exact.length ? undefined : names.suggest(parsed.name);
      const candidates =
        parsed.candidates ?? (parsed.exact.length ? parsed.exact : (suggestion?.candidates ?? []));
      if (!manual && !withinEvidence && !doctor && !parsed.multiple && !candidates.length) continue;
      // A horizontally merged heading is usually a section label, even when
      // the neighbouring cells on its row happen to contain people.
      if (!manual && !doctor && !parsed.multiple && merged.right !== column) continue;

      // A note or marker on a multi-name cell might belong to only one of the doctors.
      const ambiguousMarkers = parsed.multiple && /[()（）#*＃＊]/u.test(raw);
      const cellEditable = geometry.editable(row, column);
      const editable = cellEditable && !ambiguousMarkers;
      let rendered = raw;
      if (doctor && decision?.corpId && decision.replace && editable) {
        rendered = raw.slice(0, parsed.start) + doctor.name + raw.slice(parsed.end);
        if (rendered !== raw) namePatches.push({ ...cell, value: rendered });
      } else if (!doctor) {
        unresolved.push({
          cell,
          raw,
          candidates,
          editable,
          ...(!editable && cellEditable && { inSheetEditable: true }),
          parsed,
          likely: suggestion?.likely,
        });
      }
      if (cellEditable) {
        editableNames.set(reviewCellKey(cell), {
          raw: rendered,
          start: parsed.start,
          end: parsed.end + rendered.length - raw.length,
        });
      }
      people.push({ cell, raw: rendered, start: row, end: merged.end, corpId: doctor?.corpId });
    }
    const bodyStart = Math.min(range?.start ?? Infinity, people[0]?.start ?? Infinity);
    const bodyEnd = people.reduce((max, person) => Math.max(max, person.end), range?.end ?? -1);
    if (bodyStart > bodyEnd) continue;
    peopleColumns.push({ column, start: bodyStart, end: bodyEnd, people });
    regions.push({
      sheetIndex,
      startRow: bodyStart,
      endRow: bodyEnd,
      startColumn: column,
      endColumn: people.reduce(
        (max, person) => Math.max(max, span(person.start, column).right),
        column,
      ),
      group: column,
      kind: "doctor",
    });
  }
  return { unresolved, namePatches, regions, peopleColumns, editableNames };
}

export function groupReviewNameIssues(
  occurrences: readonly UnresolvedName[],
  people: readonly ReviewPerson[],
): Extract<ReviewIssue, { kind: "name" }>[] {
  const known = new Map<string, Map<number, { cell: ReviewCell; raw: string }>>();
  for (const { cell, raw, corpId } of people) {
    if (!corpId) continue;
    const references = known.get(corpId) ?? new Map();
    if (!references.has(cell.sheetIndex)) references.set(cell.sheetIndex, { cell, raw });
    known.set(corpId, references);
  }
  const groups = new Map<string, Extract<ReviewIssue, { kind: "name" }>>();
  for (const { parsed, likely, ...entry } of occurrences) {
    const likelyDoctor = likely;
    const reason = parsed.multiple
      ? "multiple"
      : parsed.exact.length > 1 || (!likelyDoctor && entry.candidates.length > 1)
        ? "ambiguous"
        : likelyDoctor
          ? "spelling"
          : "unmatched";
    const identity = reason === "spelling" ? likelyDoctor : normalizeAssignmentName(parsed.name);
    const id = `name:${reason}:${identity}`;
    const existing = groups.get(id);
    if (existing) existing.entries.push(entry);
    else {
      const references = likelyDoctor ? [...(known.get(likelyDoctor)?.values() ?? [])] : [];
      references.sort(
        (left, right) =>
          Number(left.cell.sheetIndex === entry.cell.sheetIndex) -
          Number(right.cell.sheetIndex === entry.cell.sheetIndex),
      );
      groups.set(id, {
        kind: "name",
        id,
        reason,
        entries: [entry],
        ...(reason === "spelling" && { suggestedCorpId: likelyDoctor }),
        ...(references.length > 0 && { references: references.slice(0, 6) }),
      });
    }
  }
  return [...groups.values()];
}
