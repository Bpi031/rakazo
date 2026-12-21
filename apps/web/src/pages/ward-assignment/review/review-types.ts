export interface ReviewDoctor {
  corpId: string;
  name: string;
  aliases?: readonly string[];
}

export type ReviewAttributeType =
  | "text"
  | "single-select"
  | "whole-number"
  | "decimal"
  | "date"
  | "time"
  | "boolean";

export interface ReviewAttribute {
  id: string;
  label: string;
  type: ReviewAttributeType;
  period: "monthly" | "per-doctor";
  choices?: string[];
  onWorksheet: boolean;
  checkOnUpload: boolean;
}

export const plannedLeaveAttribute: ReviewAttribute = {
  id: "planned-leave",
  label: "Planned Leave",
  type: "text",
  period: "monthly",
  onWorksheet: true,
  checkOnUpload: true,
};

export function isPlannedLeave(attribute: ReviewAttribute | undefined) {
  return attribute?.id === plannedLeaveAttribute.id;
}

export interface ReviewCell {
  sheetIndex: number;
  row: number;
  column: number;
}

export function reviewCellKey({ sheetIndex, row, column }: ReviewCell) {
  return `${sheetIndex}:${row}:${column}`;
}

export interface ReviewPatch extends ReviewCell {
  value: string;
  excel?: { type: "text" | "number" | "boolean"; value: string };
}

export interface ReviewEditableName {
  raw: string;
  start: number;
  end: number;
}

export interface ReviewAttributeEdit extends ReviewPatch {
  corpId: string;
  attributeId: string;
}

export interface ReviewRegion {
  sheetIndex: number;
  startRow: number;
  endRow: number;
  startColumn: number;
  endColumn: number;
  group: number;
  kind: "doctor" | "attribute";
  label?: string;
  attributeId?: string;
}

export type ReviewColumnOverride =
  | { sheetIndex: number; column: number; kind: "doctor" | "text" }
  | {
      sheetIndex: number;
      column: number;
      kind: "attribute";
      attributeId: string;
      doctorColumn?: number;
    };

export type ReviewNameDecision = { corpId: string; replace: boolean } | { corpId: null };

export interface ReviewNameEntry {
  cell: ReviewCell;
  raw: string;
  candidates: string[];
  editable: boolean;
  inSheetEditable?: boolean;
}

export interface ReviewValueEntry {
  cell: ReviewCell;
  nameCell: ReviewCell;
  value: string;
  editable: boolean;
}

export interface ReviewObservedAttribute {
  corpId: string;
  attributeId: string;
  cell: ReviewCell;
  editable: boolean;
  date1904: boolean;
  value: string;
  comparable: string;
}

export type ReviewIssue =
  | {
      kind: "name";
      id: string;
      reason: "unmatched" | "ambiguous" | "multiple" | "spelling";
      entries: ReviewNameEntry[];
      suggestedCorpId?: string;
      references?: { cell: ReviewCell; raw: string }[];
    }
  | {
      kind: "attribute-missing" | "attribute-owner";
      id: string;
      attributeId: string;
      cell?: ReviewCell;
    }
  | {
      kind: "value-conflict" | "value-blank" | "value-invalid";
      id: string;
      corpId: string;
      attributeId: string;
      entries: ReviewValueEntry[];
      approvedValue?: string;
    };

export interface ReviewAnalysis {
  assignments: { cell: ReviewCell; corpId: string }[];
  regions: ReviewRegion[];
  issues: ReviewIssue[];
  editableNames: ReadonlyMap<string, ReviewEditableName>;
  namePatches: ReviewPatch[];
  attributePatches: ReviewPatch[];
  observedAttributes: ReviewObservedAttribute[];
}

export interface ReviewOptions {
  month: string;
  approvedLeave?: ReadonlyMap<string, string>;
  doctors: readonly ReviewDoctor[];
  attributes: readonly ReviewAttribute[];
  columnOverrides: readonly ReviewColumnOverride[];
  nameDecisions: ReadonlyMap<string, ReviewNameDecision>;
  nameEdits?: ReadonlyMap<string, ReviewPatch>;
  attributeEdits: ReadonlyMap<string, ReviewAttributeEdit>;
}
