import type { WardMonth } from "../model";
import type { WardReviewDirectory } from "../ward-store";
import type {
  ReviewAnalysis,
  ReviewAttributeEdit,
  ReviewColumnOverride,
  ReviewIssue,
  ReviewNameDecision,
  ReviewObservedAttribute,
  ReviewPatch,
} from "./review-types";
import { reviewCellKey } from "./review-types";

export type ReviewDraft = {
  columnOverrides: ReviewColumnOverride[];
  nameDecisions: Map<string, ReviewNameDecision>;
  nameEdits: Map<string, ReviewPatch>;
  attributeEdits: Map<string, ReviewAttributeEdit>;
  acknowledged: Set<string>;
};

export function emptyDraft(): ReviewDraft {
  return {
    columnOverrides: [],
    nameDecisions: new Map(),
    nameEdits: new Map(),
    attributeEdits: new Map(),
    acknowledged: new Set(),
  };
}

export type MonthReview = {
  workbook: WardMonth;
  draft: ReviewDraft;
  downloaded?: string;
};

export type DoctorKeyChange = { from: string; to: string };
export type DraftSnapshot = { month: string; workbook: WardMonth; draft: ReviewDraft };

export type ReviewUndo = {
  directory?: { before: WardReviewDirectory; expectedRevision: number };
  drafts: DraftSnapshot[];
};

export function updateDirectoryReferences(
  draft: ReviewDraft,
  removed: ReadonlySet<string>,
  rename?: DoctorKeyChange,
): ReviewDraft {
  const columnOverrides = draft.columnOverrides.filter(
    (override) => override.kind !== "attribute" || !removed.has(override.attributeId),
  );
  const nameDecisions = new Map(draft.nameDecisions);
  const attributeEdits = new Map(draft.attributeEdits);
  let changed = columnOverrides.length !== draft.columnOverrides.length;
  for (const [key, decision] of nameDecisions) {
    if (rename && decision.corpId === rename.from) {
      nameDecisions.set(key, { ...decision, corpId: rename.to });
      changed = true;
    }
  }
  for (const [key, edit] of attributeEdits) {
    if (removed.has(edit.attributeId)) {
      attributeEdits.delete(key);
      changed = true;
    } else if (rename && edit.corpId === rename.from) {
      attributeEdits.set(key, { ...edit, corpId: rename.to });
      changed = true;
    }
  }
  const acknowledged = new Set(draft.acknowledged);
  for (const signature of acknowledged) {
    const issue = JSON.parse(signature) as ReviewIssue;
    if (
      ("attributeId" in issue && removed.has(issue.attributeId)) ||
      (rename &&
        (("corpId" in issue && issue.corpId === rename.from) ||
          (issue.kind === "name" &&
            issue.entries.some(({ candidates }) => candidates.includes(rename.from)))))
    ) {
      acknowledged.delete(signature);
      changed = true;
    }
  }
  return changed
    ? { ...draft, columnOverrides, nameDecisions, attributeEdits, acknowledged }
    : draft;
}

type WorkbookTarget = Pick<ReviewObservedAttribute, "cell" | "date1904" | "comparable"> & {
  month: string;
};

export function doctorAttributeKey(corpId: string, attributeId: string) {
  return JSON.stringify([corpId, attributeId]);
}

export function collectDirectoryAttributes(
  directory: WardReviewDirectory | null,
  workbooks: readonly { month: string; analysis?: { result: ReviewAnalysis } }[],
  month: string,
) {
  const values = new Map<string, Map<string, string[]>>();
  const counts = new Map<string, Map<string, number>>();
  const targets = new Map<string, WorkbookTarget[]>();
  const periods = new Map(directory?.attributes.map(({ id, period }) => [id, period]));
  const seen = new Map<string, Set<string>>();
  for (const entry of workbooks) {
    for (const observation of entry.analysis?.result.observedAttributes ?? []) {
      const { corpId, attributeId, value, comparable, cell, editable, date1904 } = observation;
      if (periods.get(attributeId) === "monthly" && entry.month !== month) continue;
      const key = doctorAttributeKey(corpId, attributeId);
      if (editable) {
        const destinations = targets.get(key) ?? [];
        destinations.push({ month: entry.month, cell, date1904, comparable });
        targets.set(key, destinations);
        const attributes = counts.get(corpId) ?? new Map<string, number>();
        attributes.set(attributeId, destinations.length);
        counts.set(corpId, attributes);
      }
      if (!value.trim()) continue;
      const known = seen.get(key) ?? new Set<string>();
      if (known.has(comparable)) continue;
      known.add(comparable);
      seen.set(key, known);
      const attributes = values.get(corpId) ?? new Map<string, string[]>();
      const current = attributes.get(attributeId) ?? [];
      current.push(value);
      attributes.set(attributeId, current);
      values.set(corpId, attributes);
    }
  }
  const hasWorkbook = workbooks.some((entry) => entry.month === month);
  for (const entry of directory?.attributeValues ?? []) {
    const { corpId, attributeId, value } = entry;
    const period = periods.get(attributeId);
    if (!period || (period === "monthly" ? !hasWorkbook || entry.month !== month : entry.month))
      continue;
    if (targets.has(doctorAttributeKey(corpId, attributeId))) continue;
    const attributes = values.get(corpId) ?? new Map<string, string[]>();
    attributes.set(attributeId, value ? [value] : []);
    values.set(corpId, attributes);
  }
  return { values, counts, targets };
}

export function editWorkbookAttributes(
  reviews: Readonly<Record<string, MonthReview>>,
  targets: readonly WorkbookTarget[],
  value: string,
  corpId: string,
  attributeId: string,
) {
  const next = new Map<string, ReviewDraft>();
  for (const target of targets) {
    if (target.comparable === value) continue;
    const { month, cell } = target;
    const draft = next.get(month) ?? {
      ...reviews[month]!.draft,
      attributeEdits: new Map(reviews[month]!.draft.attributeEdits),
    };
    draft.attributeEdits.set(reviewCellKey(cell), { ...cell, value, corpId, attributeId });
    next.set(month, draft);
  }
  return next;
}
