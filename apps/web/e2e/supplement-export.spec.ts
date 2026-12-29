import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { CallRequestRow, HospitalApprovedLeave, HospitalDoctor } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

const spaceId = "clinic";
const month = "2031-01";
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
    hospitalWorkflowsAvailable: true,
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
  const state = { denyDuty: false, otherSpace: false, confirmed: false, swap: false };
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus")
      return route.fulfill({
        json: { installed: true, canManage: false, canManageDutyRequests: access.duty },
      });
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
    expect(action).toBe("supplement");
    expect(route.request().headers()["x-rakazo-space-id"]).toBe(spaceId);
    reads.push(action ?? "");
    if (state.denyDuty)
      return route.fulfill({ status: 403, json: { error: "Roster manager access required." } });
    const requests = records.filter((row) => !row.removed);
    return route.fulfill({
      json: {
        directory: {
          spaceId,
          doctors,
          monthly: {
            [state.swap ? "B" : "A"]: { team: "A", priority: "0", participation: "Out2" },
            ...(state.confirmed ? { B: { team: "", priority: "", participation: "In" } } : {}),
            retired: { team: "Old", priority: "", participation: "In" },
          },
        },
        leave: { spaceId: state.otherSpace ? "other" : spaceId, entries: approved },
        duty: { spaceId, month, requests },
      },
    });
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
  await modal.getByRole("button", { name: "Download CSV", exact: true }).click();
  await expect(modal.getByRole("status")).toContainText("Blank participation");
  await expect(modal.getByText(/DR-B/)).toBeVisible();
  expect(downloads).toHaveLength(0);
  await captureScreenshot(page, testInfo, "supplement-review");
  const event = page.waitForEvent("download");
  await modal.getByRole("button", { name: "Confirm and download" }).click();
  const download = await event;
  expect(downloads).toEqual(["Roster-supplement-2031-01.csv"]);
  expect(await readFile(await download.path(), "utf8")).toBe(
    `\uFEFF${header}\r\nDR-A,同名醫生,RS,A,0,Out2,"1-4, 5am","12-prefer-call, 18-no-duty"\r\nDR-B,同名醫生,RS,,,In,"6-7, 9-10",3-no-round`,
  );
  expect(reads).toEqual(["supplement", "supplement"]);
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
  await expect(modal.getByRole("alert")).toContainText("Roster manager access required.");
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
  state.confirmed = true;
  const event = page.waitForEvent("download");
  await download.click();
  await event;
  await expect(modal.getByRole("alert")).toHaveCount(0);
  expect(downloads).toHaveLength(1);
});

test("export asks again if a different doctor would default to In", async ({ page }) => {
  const { state } = await mockSources(page);
  const downloads: string[] = [];
  page.on("download", (d) => downloads.push(d.suggestedFilename()));
  await page.goto("/app/roster-bot");
  const modal = await openExport(page);
  await modal.getByLabel("Roster month").fill(month);
  await modal.getByRole("button", { name: "Download CSV" }).click();
  await expect(modal.getByText(/DR-B/)).toBeVisible();
  state.swap = true;
  await modal.getByRole("button", { name: "Confirm and download" }).click();
  await expect(modal.getByText(/DR-A/)).toBeVisible();
  expect(downloads).toEqual([]);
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
