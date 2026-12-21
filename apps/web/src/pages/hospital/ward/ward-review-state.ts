import type { HospitalWardDoctor, HospitalWardView } from "@rakazo/contracts";

export type WardReviewBaseline = {
  revision: number;
  publicationToken: string;
  batchId: string | null;
  doctors: HospitalWardDoctor[];
};
const reviewedWorkbooks = new WeakMap<Uint8Array, Map<string, WardReviewBaseline>>();
const scopeKey = (scope: string, month: string) => JSON.stringify([scope, month]);

export function captureWardBaseline(view: HospitalWardView): WardReviewBaseline {
  return {
    revision: view.revision,
    publicationToken: view.publicationToken,
    batchId: view.handoff?.batchId ?? null,
    doctors: structuredClone(view.doctors),
  };
}

export function rememberWardBaseline(
  scope: string,
  month: string,
  bytes: Uint8Array,
  view: HospitalWardView,
) {
  const baselines = reviewedWorkbooks.get(bytes) ?? new Map<string, WardReviewBaseline>();
  const baseline = captureWardBaseline(view);
  baselines.set(scopeKey(scope, month), baseline);
  reviewedWorkbooks.set(bytes, baselines);
  return baseline;
}

export function existingWardBaseline(
  scope: string,
  month: string,
  bytes: Uint8Array,
  view: HospitalWardView,
) {
  return (
    reviewedWorkbooks.get(bytes)?.get(scopeKey(scope, month)) ??
    rememberWardBaseline(scope, month, bytes, view)
  );
}

export function wardBaselineChanged(baseline: WardReviewBaseline, view: HospitalWardView) {
  return baseline.publicationToken !== view.publicationToken;
}

export function changedWardDoctors(baseline: WardReviewBaseline, view: HospitalWardView) {
  const previous = new Map(baseline.doctors.map((d) => [d.corpId, d]));
  const current = new Map(view.doctors.map((d) => [d.corpId, d]));
  const changes: string[] = [];
  const fields = [
    ["name", "Name"],
    ["team", "Team"],
    ["priority", "Priority"],
    ["eligibleCall", "Eligible call"],
    ["participation", "Participation"],
    ["monthConfirmed", "Monthly confirmation"],
    ["position", "Position"],
    ["specialty", "Specialty"],
    ["senior", "Senior status"],
    ["aliases", "Aliases"],
  ] as const;
  for (const corpId of new Set([...previous.keys(), ...current.keys()])) {
    const before = previous.get(corpId),
      after = current.get(corpId);
    if (!before || !after) {
      changes.push(
        `${after?.name ?? before?.name} (${corpId}) / ${after ? "Added to monthly roster" : "Removed from monthly roster"}`,
      );
      continue;
    }
    for (const [key, label] of fields) {
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
      const detail =
        key === "participation" || key === "team" || key === "priority" || key === "eligibleCall"
          ? ` / ${String(before[key]) || "Empty"} → ${String(after[key]) || "Empty"}`
          : "";
      changes.push(`${after.name} (${corpId}) / ${label}${detail}`);
    }
  }
  return changes;
}

// The shared marker protects new and already-open tabs. A tab that downloaded A
// must still replace its own files even if a different tab has since fetched B.
export type WardDownloadPin = {
  batchId: string | null;
  tabBatchId: string | null;
  available: boolean;
};
export const wardDownloadKey = (scope: string, month: string) =>
  `ward-download-batch/v1/${scopeKey(scope, month)}`;

export function readWardDownloadPin(scope: string, month: string): WardDownloadPin {
  try {
    const key = wardDownloadKey(scope, month);
    const tabBatchId = sessionStorage.getItem(key);
    const batchId = localStorage.getItem(key);
    return { batchId, tabBatchId, available: true };
  } catch {
    return { batchId: null, tabBatchId: null, available: false };
  }
}

export function rememberWardDownloadPin(
  scope: string,
  month: string,
  batchId: string,
): WardDownloadPin {
  try {
    const key = wardDownloadKey(scope, month);
    localStorage.setItem(key, batchId);
    sessionStorage.setItem(key, batchId);
    return { batchId, tabBatchId: batchId, available: true };
  } catch {
    return { batchId, tabBatchId: batchId, available: false };
  }
}

export function canDownloadWardFile(pin: WardDownloadPin, batchId: string) {
  return (
    pin.available &&
    (pin.batchId === null || pin.batchId === batchId) &&
    (pin.tabBatchId === null || pin.tabBatchId === batchId)
  );
}

export async function reviewedWardFileHash(bytes: Uint8Array) {
  const result = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(result)].map((value) => value.toString(16).padStart(2, "0")).join("");
}
