import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { CallRequestRow, HospitalApprovedLeave, HospitalDoctor } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

const spaceId = "clinic";
const month = "2031-01";
const readKinds = ["directory", "plannedLeave", "duty"];
const header =
  "Corp ID,Doctor Name,Position,Team,Priority,Participation,Planned Leave,Duty Requests";
const doctors: HospitalDoctor[] = ["A", "B"].map((id) => ({
  id,
  corpId: `DR-${id}`,
  name: "同名醫生",
  position: "RS",
  aliases: ["Private alias"],
  email: "fixture@example.test",
  specialty: "Medicine",
  employee: true,
  senior: false,
  active: true,
  verified: true,
}));
const approved: HospitalApprovedLeave[] = [
  {
    id: "a-1",
    doctorId: "A",
    period: { type: "L6", start: "2030-12-30", end: "2031-01-05", startHalf: "PM", endHalf: "AM" },
  },
  {
    id: "b-1",
    doctorId: "B",
    period: {
      type: "L6",
      start: "2031-01-06",
      end: "2031-01-10",
      startHalf: "FULL",
      endHalf: "PM",
      excludedDates: ["2031-01-08"],
    },
  },
];
const records: Array<CallRequestRow & { removed?: "manager" | "doctor" }> = [
  {
    id: "included-later",
    corpId: "DR-A",
    name: "Other submitted spelling",
    date: "2031-01-18",
    kind: "no_duty",
    submittedAt: "2030-12-01T00:00:00Z",
  },
  {
    id: "included-first",
    corpId: "DR-A",
    name: "Other submitted spelling",
    date: "2031-01-12",
    kind: "prefer_call",
    submittedAt: "2030-12-01T00:00:00Z",
  },
  {
    id: "included-other-doctor",
    corpId: "DR-B",
    name: "同名醫生",
    date: "2031-01-03",
    kind: "no_round",
    submittedAt: "2030-12-01T00:00:00Z",
  },
  {
    id: "unmatched",
    corpId: null,
    name: "同名醫生",
    date: "2031-01-19",
    kind: "no_call",
    submittedAt: "2030-12-01T00:00:00Z",
  },
  {
    id: "excluded",
    corpId: "DR-A",
    name: "同名醫生",
    date: "2031-01-07",
    kind: "no_round",
    submittedAt: "2030-12-01T00:00:00Z",
    removed: "manager",
  },
  {
    id: "withdrawn",
    corpId: "DR-B",
    name: "同名醫生",
    date: "2031-01-20",
    kind: "no_duty",
    submittedAt: "2030-12-01T00:00:00Z",
    removed: "doctor",
  },
];

async function mockSources(page: Page, access = { directory: true, leave: true, duty: true }) {
  await page.clock.setFixedTime(new Date("2030-12-20T12:00:00Z"));
  const userId = "fixture-roster-manager";
  const me = {
    userId,
    spaceId,
    name: "Fixture",
    email: "fixture@example.test",
    managedServices: true,
    billingEnabled: false,
    canManageCallRequests: access.duty,
    ticketBoardEnabled: false,
    labs: [],
    labsAvailable: [],
    sandboxProvider: "none",
    avatarStyle: "organic",
  };
  const bot = {
    id: "roster-bot",
    name: "Rostering",
    title: "",
    preview: "",
    description: "",
    instructions: "",
    disabledBuiltinTools: [],
    status: "idle",
    sectionId: null,
    parentBotId: null,
    threadId: "roster-thread",
    modelProvider: null,
    modelId: null,
    computerMode: "none",
    teamChatRules: "",
    spaceId,
    avatar: "",
    color: "blue",
    archivedAt: null,
    skills: [],
    createdAt: "2030-12-01T00:00:00Z",
    updatedAt: "2030-12-01T00:00:00Z",
  };
  const space = {
    id: spaceId,
    name: "Clinic",
    hasContent: true,
    bots: [bot],
    groups: [],
    botSections: [],
  };

  await page.route("**/api/monitoring/config", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/auth/**", (route) =>
    route.fulfill({
      json: route.request().url().includes("get-session")
        ? {
            user: { id: userId, name: me.name, email: me.email, emailVerified: true },
            session: {
              id: "fixture",
              userId,
              token: "fixture",
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          }
        : { billing: false, registrationEnabled: false },
    }),
  );
  await page.route(
    (url) => url.pathname.startsWith("/rpc/"),
    (route) => {
      const rpc = new URL(route.request().url()).pathname.slice(5);
      const fixtures: Record<string, unknown> = {
        me,
        bootstrap: {
          me,
          ...space,
          spaces: [space],
          archivedBots: [],
          archivedGroups: [],
          thread: null,
          routines: [],
          firstBotDue: false,
        },
        "spaces/list": { spaces: [space], firstBotDue: false, current: space },
        "bots/list": [bot],
        "threads/get": { bot, messages: [], runs: [], artifacts: [], skills: [], routines: [] },
      };
      return route.fulfill({ json: { json: fixtures[rpc] ?? [] } });
    },
  );
  const reads: string[] = [];
  const state = { denyDuty: false, otherSpace: false };
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "permissions") {
      return route.fulfill({
        json: {
          directory: access.directory,
          plannedLeave: access.leave,
          ward: true,
          leave: false,
          canProxy: false,
          canReview: false,
        },
      });
    }
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ month });
    if (action === "directory") {
      reads.push(action);
      return route.fulfill({
        json: {
          spaceId,
          doctors,
          canEdit: false,
          canSchedule: true,
          revision: 1,
          plannedLeave: {},
          monthly: {
            A: {
              team: "A",
              priority: "0",
              eligibleCall: "Private eligibility",
              participation: "Out2",
            },
            retired: { team: "Old", priority: "", eligibleCall: "", participation: "In" },
          },
          duplicates: [],
          members: [],
        },
      });
    }
    expect(action).toBe("plannedLeave");
    expect(route.request().headers()["x-rakazo-space-id"]).toBe(spaceId);
    reads.push("plannedLeave");
    return route.fulfill({
      json: { spaceId: state.otherSpace ? "other" : spaceId, entries: approved, doctors },
    });
  });
  await page.route("**/api/call-requests/**", (route) => {
    expect(route.request().method()).toBe("GET");
    const url = new URL(route.request().url());
    expect(url.pathname).toBe("/api/call-requests/manage");
    expect(url.searchParams.get("month")).toBe(month);
    expect(route.request().headers()["x-rakazo-space-id"]).toBe(spaceId);
    reads.push("duty");
    if (state.denyDuty)
      return route.fulfill({ status: 403, json: { error: "Manager access required." } });
    // Same active manager result as the service: withdrawn/excluded records have been filtered.
    const requests = records.filter((row) => !row.removed);
    return route.fulfill({ json: { spaceId, month, requests } });
  });
  return { reads, state };
}

async function openExport(page: Page) {
  const sidebar = page.getByTestId("bots-sidebar");
  await expect(sidebar.getByText("Rostering", { exact: true })).toBeVisible();
  await sidebar.getByRole("button", { name: "Export All Supplement", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Export All Supplement", exact: true });
  await expect(modal).toBeVisible();
  return modal;
}

test("one CSV downloads from the active Bot with approved leave, same-name doctors and included duty requests", async ({
  page,
}, testInfo) => {
  const { reads } = await mockSources(page);
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await page.goto("/app/roster-bot");
  const modal = await openExport(page);
  const picker = modal.getByLabel("Roster month", { exact: true });
  await expect(picker).toHaveValue("2030-12");
  await expect(modal).toContainText("export each relevant month");
  await picker.fill(month);
  await captureScreenshot(page, testInfo, "export-supplement-month");
  expect(reads).toHaveLength(0);
  const event = page.waitForEvent("download");
  await modal.getByRole("button", { name: "Download CSV", exact: true }).click();
  const download = await event;
  expect(downloads).toEqual(["Roster-supplement-2031-01.csv"]);
  expect(await readFile(await download.path(), "utf8")).toBe(
    `\uFEFF${header}\r\nDR-A,同名醫生,RS,A,0,Out2,"1-4, 5am","12-prefer-call, 18-no-duty"\r\nDR-B,同名醫生,RS,,,,"6-7, 9-10",3-no-round`,
  );
  expect(reads.toSorted()).toEqual(readKinds.toSorted());
  await expect(modal.getByRole("status")).toContainText("Duty requests omitted: 1.");
  await expect(modal.getByRole("status")).toContainText(
    "Monthly records without an active, verified contact: 1.",
  );
  await expect(page).toHaveURL("/app/roster-bot");
  expect(page.context().pages()).toHaveLength(1);
  await page.mouse.click(5, 5);
  await expect(modal).toHaveCount(0);
});

test("a denied or cross-workspace source prevents any download; retry works when all authorized reads match", async ({
  page,
}) => {
  const { state } = await mockSources(page);
  state.denyDuty = true;
  const downloads: string[] = [];
  page.on("download", (download) => downloads.push(download.suggestedFilename()));
  await page.goto("/app/roster-bot");
  const modal = await openExport(page);
  const download = modal.getByRole("button", { name: "Download CSV", exact: true });
  await modal.getByLabel("Roster month", { exact: true }).fill(month);
  await download.click();
  await expect(modal.getByRole("alert")).toContainText("Could not read Duty Requests.");
  await expect(modal.getByRole("alert")).toContainText("No CSV was downloaded.");
  expect(downloads).toHaveLength(0);
  state.denyDuty = false;
  state.otherSpace = true;
  await download.click();
  await expect(modal.getByRole("alert")).toContainText(
    "did not return the same workspace and month",
  );
  expect(downloads).toHaveLength(0);
  state.otherSpace = false;
  const event = page.waitForEvent("download");
  await download.click();
  await event;
  await expect(modal.getByRole("alert")).toHaveCount(0);
  expect(downloads).toHaveLength(1);
});

for (const source of ["directory", "leave", "duty"] as const) {
  test(`the supplement button is not available without ${source} access`, async ({ page }) => {
    const { reads } = await mockSources(page, {
      directory: true,
      leave: true,
      duty: true,
      [source]: false,
    });
    await page.goto("/app/roster-bot");
    const sidebar = page.getByTestId("bots-sidebar");
    await expect(sidebar.getByText("Rostering", { exact: true })).toBeVisible();
    await expect(
      sidebar.getByRole("button", { name: "Ward Assignment Check", exact: true }),
    ).toBeVisible();
    await expect(
      sidebar.getByRole("button", { name: "Export All Supplement", exact: true }),
    ).toHaveCount(0);
    expect(reads).toHaveLength(0);
  });
}
