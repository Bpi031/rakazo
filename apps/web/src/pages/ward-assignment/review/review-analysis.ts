import type { WardMonth } from "../model";
import { compareReviewValues, detectReviewAttributes } from "./review-attributes";
import {
  detectReviewPeople,
  groupReviewNameIssues,
  indexReviewNames,
  reviewSheetGeometry,
} from "./review-people";
import type { ReviewAnalysis, ReviewDoctor, ReviewOptions } from "./review-types";
import { reviewCellKey } from "./review-types";
import { comparableReviewValue } from "./review-values";

type NameOptions = Pick<
  ReviewOptions,
  "doctors" | "columnOverrides" | "nameDecisions" | "nameEdits"
>;

function inspectNames(workbook: WardMonth, options: NameOptions) {
  const names = indexReviewNames(options.doctors);
  const sheets = workbook.sheets.map((sheet, index) =>
    reviewSheetGeometry(sheet, index, options.columnOverrides),
  );
  const people = sheets.map((sheet) => detectReviewPeople(sheet, options, names));
  const known = people.flatMap(({ peopleColumns }) =>
    peopleColumns.flatMap(({ people }) => people),
  );
  const unresolved = people.flatMap(({ unresolved }) => unresolved);
  const namePatches = new Map(options.nameEdits);
  for (const patch of people.flatMap(({ namePatches }) => namePatches))
    namePatches.set(reviewCellKey(patch), patch);
  const sheetByIndex = new Map(sheets.map((sheet) => [sheet.sheetIndex, sheet]));
  const editableNames = new Map(people.flatMap(({ editableNames }) => [...editableNames]));
  const result = {
    assignments: known.flatMap(({ cell, corpId }) => (corpId ? [{ cell, corpId }] : [])),
    regions: people.flatMap(({ regions }) => regions),
    issues: groupReviewNameIssues(unresolved, known),
    editableNames,
    namePatches: [...namePatches.values()].filter(
      (patch) =>
        editableNames.has(reviewCellKey(patch)) &&
        sheetByIndex.get(patch.sheetIndex)?.value(patch.row, patch.column) !== patch.value,
    ),
  };
  return { result, sheets, people, unresolved };
}

// Do not parse or reconcile worksheet attributes on the Ward Assignment route.
export function analyzeWardNames(
  workbook: WardMonth,
  doctors: readonly ReviewDoctor[],
  draft: Omit<NameOptions, "doctors">,
) {
  return inspectNames(workbook, { ...draft, doctors }).result;
}

export function analyzeWardReview(workbook: WardMonth, options: ReviewOptions): ReviewAnalysis {
  const { result, sheets, people, unresolved } = inspectNames(workbook, options);
  const attributes = options.attributes.filter(({ onWorksheet }) => onWorksheet);
  const checked = new Set(
    attributes.filter(({ checkOnUpload }) => checkOnUpload).map(({ id }) => id),
  );
  const unresolvedIds = new Set(unresolved.flatMap(({ candidates }) => candidates));
  const mapped = sheets.map((sheet, index) =>
    detectReviewAttributes(sheet, people[index]!.peopleColumns, attributes, options),
  );
  const observations = mapped.flatMap(({ observations }) => observations);
  return {
    ...result,
    regions: [
      ...result.regions,
      ...mapped.flatMap(({ regions }) =>
        regions.filter(({ attributeId }) => attributeId && checked.has(attributeId)),
      ),
    ],
    issues: [
      ...result.issues,
      ...mapped.flatMap(({ issues }) =>
        issues.filter((issue) => "attributeId" in issue && checked.has(issue.attributeId)),
      ),
      ...compareReviewValues(
        observations.filter(({ attribute }) => attribute.checkOnUpload),
        options.month,
        unresolvedIds,
        options.approvedLeave,
      ),
    ],
    attributePatches: mapped.flatMap(({ attributePatches }) => attributePatches),
    observedAttributes: observations.map(
      ({ attribute, corpId, date1904, cell, editable, value }) => ({
        corpId,
        attributeId: attribute.id,
        cell,
        editable,
        date1904,
        value,
        comparable:
          comparableReviewValue(attribute, value, options.month, date1904) ?? value.trim(),
      }),
    ),
  };
}
