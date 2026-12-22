import { normalizeAssignmentName } from "../assignment-label";
import type { ReviewPerson, ReviewPersonColumn, ReviewSheetGeometry } from "./review-people";
import type {
  ReviewAttribute,
  ReviewCell,
  ReviewIssue,
  ReviewOptions,
  ReviewPatch,
  ReviewRegion,
  ReviewValueEntry,
} from "./review-types";
import { isPlannedLeave, reviewCellKey } from "./review-types";
import { comparableReviewValue, reviewExcelValue } from "./review-values";

interface PossibleOwner {
  owner: ReviewPersonColumn;
  distance: number;
  score: number;
}

interface AttributeColumn {
  column: number;
  header: number;
  manualOwner?: number;
  candidates: PossibleOwner[];
}

export interface ReviewObservation extends ReviewValueEntry {
  corpId: string;
  attribute: ReviewAttribute;
  date1904: boolean;
}

function cellDisplay(geometry: ReviewSheetGeometry, row: number, column: number) {
  const value = geometry.value(row, column);
  if (!value.startsWith("=")) return value;
  return geometry.sheet.rows[row]?.sourceCells?.[geometry.keys[column] ?? ""]?.text ?? value;
}

function columnEvidence(geometry: ReviewSheetGeometry, header: number, column: number) {
  return geometry.sheet.rows.flatMap((_, row) => {
    if (row <= header || !cellDisplay(geometry, row, column).trim()) return [];
    const span = geometry.span(row, column);
    return span.row === row && span.column === column ? [span] : [];
  });
}

function scoreOwner(owner: ReviewPersonColumn, marks: ReturnType<typeof columnEvidence>) {
  let score = 0;
  let personIndex = 0;
  for (const mark of marks) {
    while ((owner.people[personIndex]?.end ?? Infinity) < mark.row) personIndex++;
    const covering = owner.people[personIndex];
    if (!covering || covering.start > mark.row || covering.end < mark.end) score -= 2;
    else if (mark.end > mark.row && covering.start === mark.row && covering.end === mark.end)
      score += 4;
    else score += 1;
  }
  return score;
}

function candidateOwners(
  geometry: ReviewSheetGeometry,
  owners: readonly ReviewPersonColumn[],
  column: number,
  header: number,
  manualOwner: number | undefined,
) {
  const candidates =
    manualOwner === undefined
      ? [
          owners.findLast((owner) => owner.column < column),
          owners.find((owner) => owner.column > column),
        ]
      : [owners.find((owner) => owner.column === manualOwner)];
  const values = columnEvidence(geometry, header, column);
  return candidates.flatMap((owner): PossibleOwner[] =>
    owner === undefined
      ? []
      : [{ owner, score: scoreOwner(owner, values), distance: Math.abs(owner.column - column) }],
  );
}

function detectAttributeColumns(
  geometry: ReviewSheetGeometry,
  owners: readonly ReviewPersonColumn[],
  attribute: ReviewAttribute,
): AttributeColumn[] {
  const normalized = normalizeAssignmentName(attribute.label);
  const latestGroupStart = owners.length ? Math.max(...owners.map(({ start }) => start)) : Infinity;
  return geometry.keys.flatMap((_, column): AttributeColumn[] => {
    const override = geometry.overrides.get(column);
    const manual = override?.kind === "attribute" && override.attributeId === attribute.id;
    if ((override && !manual) || owners.some((owner) => owner.column === column)) return [];
    const header = geometry.sheet.rows.findIndex(
      (_, row) =>
        row <= latestGroupStart &&
        normalizeAssignmentName(geometry.value(row, column))
          .replace(/[:：]$/, "")
          .trim() === normalized,
    );
    if (header < 0 && !manual) return [];
    const manualOwner = manual ? override.doctorColumn : undefined;
    return [
      {
        column,
        header,
        manualOwner,
        candidates: candidateOwners(geometry, owners, column, header, manualOwner),
      },
    ];
  });
}

function assignOwners(columns: readonly AttributeColumn[]) {
  const assigned = new Map<number, ReviewPersonColumn>();
  const used = new Set<number>();
  function settle(manualOnly: boolean) {
    let progress = true;
    while (progress) {
      progress = false;
      const choices = new Map<number, { column: number; owner: ReviewPersonColumn }[]>();
      for (const column of columns) {
        if ((column.manualOwner !== undefined) !== manualOnly || assigned.has(column.column))
          continue;
        const eligible = column.candidates
          .filter(({ owner }) => !used.has(owner.column))
          .sort((left, right) => right.score - left.score || left.distance - right.distance);
        const first = eligible[0];
        const second = eligible[1];
        if (
          !first ||
          (second && first.score === second.score && first.distance === second.distance)
        )
          continue;
        const entries = choices.get(first.owner.column) ?? [];
        entries.push({ column: column.column, owner: first.owner });
        choices.set(first.owner.column, entries);
      }
      for (const [column, choicesForOwner] of choices) {
        if (choicesForOwner.length !== 1) continue;
        const choice = choicesForOwner[0]!;
        assigned.set(choice.column, choice.owner);
        used.add(column);
        progress = true;
      }
    }
  }
  settle(true);
  settle(false);
  return { assigned, used };
}

function observationsForColumn(
  geometry: ReviewSheetGeometry,
  owner: ReviewPersonColumn,
  attribute: ReviewAttribute,
  column: number,
  options: ReviewOptions,
) {
  const { sheetIndex } = geometry;
  const date1904 = geometry.sheet.source?.native?.calendarDate1904 === true;
  const slots = new Map<string, { cell: ReviewCell; people: ReviewPerson[] }>();
  for (const person of owner.people) {
    const covered = new Map<string, ReviewCell>();
    for (let row = person.start; row <= person.end; row++) {
      const span = geometry.span(row, column);
      if (span.column !== column) continue;
      const cell = { sheetIndex, row: span.row, column };
      covered.set(reviewCellKey(cell), cell);
    }
    const possible = [...covered.entries()];
    const filled = possible.filter(([key, cell]) => {
      const edit = options.attributeEdits.get(key);
      return (
        cellDisplay(geometry, cell.row, column).trim() ||
        (edit?.corpId === person.corpId && edit?.attributeId === attribute.id && edit.value.trim())
      );
    });
    for (const [key, cell] of filled.length ? filled : possible.slice(0, 1)) {
      const existing = slots.get(key);
      if (existing) existing.people.push(person);
      else slots.set(key, { cell, people: [person] });
    }
  }

  const issues: ReviewIssue[] = [];
  const observations: ReviewObservation[] = [];
  const patches: ReviewPatch[] = [];
  for (const [key, { cell, people }] of slots) {
    const distinct = new Set(people.map(({ corpId }) => corpId ?? null));
    if (distinct.size > 1) {
      issues.push({
        kind: "attribute-owner",
        id: `attribute-owner:${attribute.id}:${key}`,
        attributeId: attribute.id,
        cell,
      });
      continue;
    }
    const person = people[0]!;
    const corpId = person.corpId;
    if (!corpId) continue;
    const original = cellDisplay(geometry, cell.row, column);
    const editable = geometry.editable(cell.row, column);
    const edit = options.attributeEdits.get(key);
    const normalizedEdit =
      edit && comparableReviewValue(attribute, edit.value, options.month, date1904);
    const originalComparable = comparableReviewValue(attribute, original, options.month, date1904);
    const approved = isPlannedLeave(attribute) ? options.approvedLeave?.get(corpId) : undefined;
    const fill = editable && originalComparable === "" && !!approved;
    const changedByReviewer =
      editable &&
      edit?.corpId === corpId &&
      edit.attributeId === attribute.id &&
      normalizedEdit !== null &&
      (approved === undefined || normalizedEdit === approved) &&
      normalizedEdit !== originalComparable;
    const changed = fill || changedByReviewer;
    const value = fill ? approved : changedByReviewer ? edit.value : original;
    if (changed) {
      const source = geometry.sheet.rows[cell.row]?.sourceCells?.[geometry.keys[column] ?? ""];
      patches.push({
        ...cell,
        value,
        ...(!fill &&
          normalizedEdit && {
            excel: reviewExcelValue(
              attribute,
              normalizedEdit,
              date1904,
              (attribute.type === "time" ? source?.timeNumberFormat : source?.dateNumberFormat) ===
                true,
            ),
          }),
      });
    }
    const display =
      attribute.type === "date" || attribute.type === "time"
        ? changed
          ? value
          : (originalComparable ?? value)
        : value;
    observations.push({
      cell,
      nameCell: person.cell,
      value: display,
      editable,
      corpId,
      attribute,
      date1904,
    });
  }
  return { issues, observations, patches };
}

export function detectReviewAttributes(
  geometry: ReviewSheetGeometry,
  owners: readonly ReviewPersonColumn[],
  attributes: readonly ReviewAttribute[],
  options: ReviewOptions,
) {
  const issues: ReviewIssue[] = [];
  const regions: ReviewRegion[] = [];
  const observations: ReviewObservation[] = [];
  const attributePatches: ReviewPatch[] = [];
  const { sheetIndex } = geometry;
  const detected = attributes.map((attribute) => ({
    attribute,
    columns: detectAttributeColumns(geometry, owners, attribute),
  }));
  const claims = new Map<number, number>();
  for (const { columns } of detected) {
    for (const { column } of columns) claims.set(column, (claims.get(column) ?? 0) + 1);
  }
  for (const { attribute, columns } of detected) {
    const { assigned, used } = assignOwners(
      columns.filter(({ column }) => claims.get(column) === 1),
    );
    const uncertainOwners = new Set<number>();
    for (const column of columns) {
      const owner = assigned.get(column.column);
      if (!owner) {
        for (const { owner: candidate } of column.candidates) uncertainOwners.add(candidate.column);
        const cell = { sheetIndex, row: Math.max(0, column.header), column: column.column };
        issues.push({
          kind: "attribute-owner",
          id: `attribute-owner:${attribute.id}:${reviewCellKey(cell)}`,
          attributeId: attribute.id,
          cell,
        });
        continue;
      }
      regions.push({
        sheetIndex,
        startRow: owner.start,
        endRow: owner.end,
        startColumn: column.column,
        endColumn: column.column,
        group: owner.column,
        kind: "attribute",
        label: attribute.label,
        attributeId: attribute.id,
      });
      const cells = observationsForColumn(geometry, owner, attribute, column.column, options);
      issues.push(...cells.issues);
      observations.push(...cells.observations);
      attributePatches.push(...cells.patches);
    }
    for (const owner of owners) {
      if (used.has(owner.column) || uncertainOwners.has(owner.column)) continue;
      const cell = { sheetIndex, row: owner.start, column: owner.column };
      issues.push({
        kind: "attribute-missing",
        id: `attribute-missing:${attribute.id}:${sheetIndex}:${owner.column}`,
        attributeId: attribute.id,
        cell,
      });
    }
  }
  return { issues, regions, observations, attributePatches };
}

export function compareReviewValues(
  observations: readonly ReviewObservation[],
  month: string,
  unresolvedIds: ReadonlySet<string>,
  approvedLeave?: ReadonlyMap<string, string>,
): ReviewIssue[] {
  const byIdentity = new Map<string, ReviewObservation[]>();
  for (const entry of observations) {
    if (
      unresolvedIds.has(entry.corpId) &&
      !(isPlannedLeave(entry.attribute) && approvedLeave?.has(entry.corpId))
    )
      continue;
    const id = JSON.stringify([entry.attribute.id, entry.corpId]);
    const group = byIdentity.get(id);
    if (group) group.push(entry);
    else byIdentity.set(id, [entry]);
  }

  const issues: ReviewIssue[] = [];
  for (const [id, entries] of byIdentity) {
    const { corpId, attribute } = entries[0]!;
    const normalized = entries.map((entry) => ({
      entry,
      value: comparableReviewValue(attribute, entry.value, month, entry.date1904),
    }));
    const approved = isPlannedLeave(attribute) ? approvedLeave?.get(corpId) : undefined;
    if (approved !== undefined) {
      const mismatches = normalized.filter(({ value }) => value !== approved);
      if (mismatches.length)
        issues.push({
          id: `approved-leave:${id}`,
          kind: "value-conflict",
          corpId,
          attributeId: attribute.id,
          approvedValue: approved,
          entries: mismatches.map(({ entry: { cell, nameCell, value, editable } }) => ({
            cell,
            nameCell,
            value,
            editable,
          })),
        });
      continue;
    }
    const valid = normalized.filter(({ value }) => value !== "" && value !== null);
    const validSheets = new Set(valid.map(({ entry }) => entry.cell.sheetIndex));
    const invalidSheets = new Set(
      normalized.filter(({ value }) => value === null).map(({ entry }) => entry.cell.sheetIndex),
    );
    const blank = normalized.filter(
      ({ entry, value }) =>
        value === "" &&
        !validSheets.has(entry.cell.sheetIndex) &&
        !invalidSheets.has(entry.cell.sheetIndex),
    );
    const issue = (
      kind: "value-invalid" | "value-conflict" | "value-blank",
      values: readonly { entry: ReviewObservation }[],
    ) =>
      issues.push({
        kind,
        id: `${kind}:${id}`,
        corpId,
        attributeId: attribute.id,
        entries: values.map(({ entry }) => ({
          cell: entry.cell,
          nameCell: entry.nameCell,
          value: entry.value,
          editable: entry.editable,
        })),
      });
    if (invalidSheets.size)
      issue(
        "value-invalid",
        normalized.filter(({ value }) => value !== ""),
      );
    if (
      (validSheets.size > 1 || isPlannedLeave(attribute)) &&
      new Set(valid.map(({ value }) => value)).size > 1
    )
      issue("value-conflict", valid);
    if (valid.length && blank.length) issue("value-blank", [...valid, ...blank]);
  }
  return issues;
}
