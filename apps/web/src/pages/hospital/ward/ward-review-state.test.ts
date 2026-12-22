// @vitest-environment jsdom
import type { HospitalWardView } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canDownloadWardFile,
  changedWardDoctors,
  existingWardBaseline,
  readWardDownloadPin,
  rememberWardBaseline,
  rememberWardDownloadPin,
  wardBaselineChanged,
} from "./ward-review-state";

const view = (
  batchId: string,
  participation: "In" | "Out1" = "In",
  revision = 1,
): HospitalWardView => ({
  publicationToken: batchId === "batch-A" ? "a".repeat(64) : "b".repeat(64),
  revision,
  canDownload: true,
  canPublish: true,
  handoff: {
    batchId,
    filename: `Ward ${batchId}.xlsx`,
    contactsFilename: `Contact ${batchId}.xlsx`,
    updatedAt: "2027-01-01T00:00:00Z",
    stale: false,
  },
  doctors: [
    {
      corpId: "D1",
      name: "Alex Example",
      aliases: [],
      position: "RS",
      specialty: "",
      senior: false,
      team: "",
      priority: "",
      eligibleCall: "",
      participation,
      monthConfirmed: false,
    },
  ],
});
afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("ward review baselines", () => {
  it("keeps the original workbook review across refreshed data, closing and reopening, and month navigation", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const first = existingWardBaseline("doctor-space", "2027-02", bytes, view("batch-A"));
    expect(wardBaselineChanged(first, view("batch-A", "In", 2))).toBe(false);
    const refreshed = view("batch-B", "Out1", 2);
    const reopened = existingWardBaseline("doctor-space", "2027-02", bytes, refreshed);
    expect(reopened).toBe(first);
    expect(wardBaselineChanged(reopened, refreshed)).toBe(true);
    expect(changedWardDoctors(reopened, refreshed)).toContain(
      "Alex Example (D1) / Participation / In → Out1",
    );
    existingWardBaseline("doctor-space", "2027-03", bytes, refreshed);
    expect(existingWardBaseline("doctor-space", "2027-02", bytes, refreshed)).toBe(first);
    const accepted = rememberWardBaseline("doctor-space", "2027-02", bytes, refreshed);
    expect(wardBaselineChanged(accepted, refreshed)).toBe(false);
  });
});

describe("ward individual download tracking", () => {
  it("keeps separate safeguards for another tab and for a tab still holding the older files", () => {
    const read = () => readWardDownloadPin("manager", "2027-02");
    rememberWardDownloadPin("manager", "2027-02", "batch-A");
    const key = sessionStorage.key(0)!;
    sessionStorage.clear();
    expect(canDownloadWardFile(read(), "batch-B")).toBe(false);
    rememberWardDownloadPin("manager", "2027-02", "batch-B");
    sessionStorage.setItem(key, "batch-A");
    expect(canDownloadWardFile(read(), "batch-B")).toBe(false);
    expect(canDownloadWardFile(read(), "batch-A")).toBe(false);
  });
  it("refuses a single download if the shared batch cannot be recorded", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    expect(
      canDownloadWardFile(rememberWardDownloadPin("manager", "2027-02", "batch-A"), "batch-A"),
    ).toBe(false);
  });
  it("blocks a different batch after refresh or leaving the page and returning until the complete pair is re-downloaded", () => {
    expect(canDownloadWardFile(readWardDownloadPin("user-space", "2027-02"), "batch-A")).toBe(true);
    rememberWardDownloadPin("user-space", "2027-02", "batch-A");
    const returned = readWardDownloadPin("user-space", "2027-02");
    expect(canDownloadWardFile(returned, "batch-A")).toBe(true);
    expect(canDownloadWardFile(returned, "batch-B")).toBe(false);
    expect(readWardDownloadPin("user-space", "2027-03").batchId).toBeNull();
    expect(readWardDownloadPin("another-user-space", "2027-02").batchId).toBeNull();
    expect(canDownloadWardFile(readWardDownloadPin("user-space", "2027-02"), "batch-B")).toBe(
      false,
    );
    rememberWardDownloadPin("user-space", "2027-02", "batch-B");
    expect(canDownloadWardFile(readWardDownloadPin("user-space", "2027-02"), "batch-B")).toBe(true);
  });
  it("requires the complete pair when the browser cannot remember separate downloads", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    expect(canDownloadWardFile(readWardDownloadPin("user-space", "2027-02"), "batch-A")).toBe(
      false,
    );
  });
});
