import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { deferred } from "@rakazo/core/test-async";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { captureScreenshot } from "./helpers/helpers";
import { pinchSheetZoom, swipeSheetLeft, wheelSheetZoom } from "./helpers/sheet-zoom";

const spreadsheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const documentRel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageNs = "http://schemas.openxmlformats.org/package/2006";

async function regainWardFocus(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    window.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    window.dispatchEvent(new Event("visibilitychange"));
  });
}

async function openIndividualWardFiles(page: Page) {
  const panel = page
    .locator("details")
    .filter({ has: page.locator("summary").filter({ hasText: /^Individual files$/ }) });
  if ((await panel.getAttribute("open")) === null) await panel.locator("summary").click();
}

async function mockWardAccount(actor: Page, userId: string, dutyRequests = false) {
  const me = {
    userId,
    spaceId: "ward-space",
    name: userId,
    email: `${userId}@example.test`,
    managedServices: true,
    billingEnabled: false,
    hospitalWorkflowsAvailable: true,
    ticketBoardEnabled: false,
    labs: [],
    labsAvailable: [],
    sandboxProvider: "none",
    avatarStyle: "organic",
  };
  const space = {
    id: me.spaceId,
    name: "Ward",
    hasContent: true,
    bots: [
      {
        id: "ward-bot",
        name: "Rostering",
        title: "",
        preview: "",
        description: "",
        instructions: "",
        disabledBuiltinTools: [],
        status: "idle",
        sectionId: null,
        parentBotId: null,
        threadId: "review-thread",
        modelProvider: null,
        modelId: null,
        computerMode: "none",
        teamChatRules: "",
        spaceId: me.spaceId,
        avatar: "",
        color: "blue",
        archivedAt: null,
        skills: [],
        createdAt: "2031-05-01T00:00:00Z",
        updatedAt: "2031-05-01T00:00:00Z",
      },
    ],
    groups: [],
    botSections: [],
  };
  await actor.route("**/api/monitoring/config", (route) => route.fulfill({ json: {} }));
  await actor.route("**/api/hospital/appStatus", (route) =>
    route.fulfill({
      json: { installed: true, canManage: false, canManageDutyRequests: dutyRequests },
    }),
  );
  await actor.route("**/api/auth/**", (route) =>
    route.fulfill({
      json: route.request().url().includes("get-session")
        ? {
            user: { id: userId, name: userId, email: me.email, emailVerified: true },
            session: {
              id: `session-${userId}`,
              userId,
              token: "test",
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          }
        : { billing: false, registrationEnabled: false },
    }),
  );
  await actor.route(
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
        "bots/list": space.bots,
        "threads/get": {
          bot: space.bots[0],
          messages: [],
          runs: [],
          artifacts: [],
          skills: [],
          routines: [],
        },
      };
      return route.fulfill({ json: { json: fixtures[rpc] ?? [] } });
    },
  );
}

test("Ward Assignment checks names, preserves leave cells and sends both reviewed files to the manager", async ({
  page,
  browser,
}, testInfo) => {
  const managerContext = await browser.newContext();
  const manager = await managerContext.newPage();
  const anotherTab = await managerContext.newPage();
  const month = "2031-06";
  let shared:
    | {
        batchId: string;
        filename: string;
        contactsFilename: string;
        workbook: string;
        contacts: string;
        updatedAt: string;
      }
    | undefined;
  let expired = false;
  let revision = 3;
  let publishCalls = 0;
  const publicationToken = () =>
    createHash("sha256")
      .update(JSON.stringify([doctor, shared?.batchId]))
      .digest("hex");
  const doctor = {
    corpId: "DOC-01",
    name: "Alicia Chong",
    aliases: ["Ada Chong"],
    team: "Team B",
    priority: "2",
    eligibleCall: "Senior",
    participation: "Out2",
    position: "AC",
    specialty: "Cardiology",
    senior: true,
    monthConfirmed: false,
  };
  for (const actor of [page, manager, anotherTab]) {
    const userId = actor === page ? "secretary" : "manager";
    await mockWardAccount(actor, userId);
    await actor.route("**/api/hospital/**", (route) => {
      const request = route.request();
      if (request.url().endsWith("/appStatus")) return route.fallback();
      const input = request.postDataJSON();
      if (request.url().endsWith("/permissions"))
        return route.fulfill({ json: { ward: true, directory: actor !== page, leave: false } });
      const action = new URL(request.url()).pathname.split("/").at(-1);
      if (action === "ward" && input.month !== month)
        return route.fulfill({
          json: {
            doctors: [doctor],
            revision,
            publicationToken: publicationToken(),
            canPublish: actor === page,
            canDownload: actor !== page,
            handoff: null,
          },
        });
      expect(input.month).toBe(month);
      switch (action) {
        case "ward":
          return route.fulfill({
            json: {
              doctors: [doctor],
              revision,
              publicationToken: publicationToken(),
              canPublish: actor === page,
              canDownload: actor !== page,
              handoff: shared
                ? {
                    batchId: shared.batchId,
                    filename: shared.filename,
                    contactsFilename: shared.contactsFilename,
                    updatedAt: shared.updatedAt,
                    stale: expired,
                    publisher: "Secretary Example",
                  }
                : null,
            },
          });
        case "publish":
          expect(actor).toBe(page);
          if (input.publicationToken !== publicationToken()) {
            return route.fulfill({
              status: 409,
              json: { error: "The published handoff changed. Review again." },
            });
          }
          expect(input.revision).toBe(revision - 1);
          expect(input.publicationToken).toBe(publicationToken());
          expect(input.reviewedFiles).toEqual({
            workbookHash: createHash("sha256")
              .update(Buffer.from(input.workbook, "base64"))
              .digest("hex"),
            contactsHash: createHash("sha256")
              .update(Buffer.from(input.contacts, "base64"))
              .digest("hex"),
          });
          expect(input.acknowledgedUnconfirmed).toEqual(["DOC-01"]);
          publishCalls++;
          revision++;
          shared = {
            ...input,
            batchId: "batch-current",
            filename: "clinic-june - reviewed - 2031-06 - batch-current.xlsx",
            contactsFilename: "Doctor locations - 2031-06 - batch-current.xlsx",
            updatedAt: "2031-05-02T12:00:00Z",
          };
          return route.fulfill({ json: { ok: true, batchId: shared!.batchId, revision } });
        case "download":
          expect(actor).not.toBe(page);
          if (expired || input.batchId !== shared?.batchId)
            return route.fulfill({
              status: 409,
              json: {
                error: "This handoff changed. Refresh and download the complete pair again.",
              },
            });
          return route.fulfill({ json: { ...shared, archived: false } });
        default:
          return route.fulfill({ status: 403, json: { error: "Unauthorized" } });
      }
    });
  }
  const path = `/app/ward-assignment?month=${month}`;
  await page.goto(path);
  await page.locator('input[type="file"]').setInputFiles(
    workbook("clinic-june.xlsx", {
      Primary: { 1: { A: "Doctor", B: "Planned Leave" }, 2: { A: "Ada Chong" } },
      Cover: { 1: { A: "Doctor", B: "Planned Leave" }, 2: { A: "Alicia Chon", B: "3-4" } },
    }),
  );
  const publish = page.getByRole("button", { name: "Share with roster manager" });
  await expect(publish).toBeDisabled();
  await expect(page.getByRole("link", { name: /contact list/i })).toHaveCount(0);
  await expect(page.getByText(/Leave source|approved leave/i)).toHaveCount(0);
  await page.getByRole("button", { name: /Different spellings/ }).click();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "Correct selected names" }).click();
  await expect(publish).toBeEnabled();
  await expect(page.getByRole("status").filter({ hasText: "Changed cells: 1" })).toBeVisible();
  await captureScreenshot(page, testInfo, "ward-name-only");
  await publish.click();
  await expect(page.getByRole("button", { name: "Share files", exact: true })).toBeDisabled();
  await captureScreenshot(page, testInfo, "ward-monthly-confirmation");
  await page
    .getByRole("checkbox", {
      name: "I reviewed these participation settings and missing locations.",
    })
    .check();
  const remoteBytes = workbook("remote.xlsx", {
    Ward: { 1: { A: "Doctor", B: "Planned Leave" }, 2: { A: "Alicia Chong", B: "3AM, 4PM" } },
  }).buffer.toString("base64");
  doctor.participation = "Out1";
  revision++;
  shared = {
    batchId: "batch-remote",
    filename: "remote-layout.xlsx",
    contactsFilename: "remote-contacts.xlsx",
    workbook: remoteBytes,
    contacts: remoteBytes,
    updatedAt: "2031-05-02T11:00:00Z",
  };
  await regainWardFocus(page);
  await expect(
    page.getByRole("button", { name: "Review updated workbook", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Participation \/ Out2 → Out1/)).toBeVisible();
  await captureScreenshot(page, testInfo, "ward-review-changed");
  await expect(
    page.getByRole("heading", { name: "Workbook kept. Review the changes before sharing." }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Share files", exact: true })).toHaveCount(0);
  await expect(page.getByText("Previous confirmation details", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(publish).toBeDisabled();
  expect(publishCalls).toBe(0);
  await page.getByRole("button", { name: "Review updated workbook", exact: true }).click();
  await publish.click();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await page.getByRole("checkbox").check();
  // Without a focus refresh the stale submission must still fail at the API.
  shared = { ...shared, batchId: "batch-intervening", filename: "another-update.xlsx" };
  revision++;
  await page.getByRole("button", { name: "Share files", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Review updated workbook", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/Secretary Example.*another-update.xlsx/)).toBeVisible();
  expect(publishCalls).toBe(0);
  await page.getByRole("button", { name: "Review updated workbook", exact: true }).click();
  await publish.click();
  await expect(page.getByRole("checkbox")).not.toBeChecked();
  await page
    .getByRole("checkbox", {
      name: "I reviewed these participation settings and missing locations.",
    })
    .check();
  // An edit for a different month advances the directory revision only.
  revision++;
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/hospital/ward") &&
      response.request().postDataJSON().month === month,
  );
  await regainWardFocus(page);
  await refreshed;
  await expect(page.getByRole("checkbox")).toBeChecked();
  await page.getByRole("button", { name: "Share files", exact: true }).click();
  await expect(
    page.getByText("clinic-june - reviewed - 2031-06 - batch-current.xlsx", { exact: true }),
  ).toBeVisible();
  await expect(publish).toBeEnabled();
  await expect(page.getByRole("button", { name: "Review updated workbook" })).toHaveCount(0);
  await manager.goto(path);
  await expect(manager.getByText(/Leave source|approved leave/i)).toHaveCount(0);
  await expect(manager.getByRole("button", { name: "Share with roster manager" })).toHaveCount(0);
  await anotherTab.goto(path);
  await openIndividualWardFiles(anotherTab);
  const otherContacts = anotherTab.getByRole("button", {
    name: "Download doctor locations",
    exact: true,
  });
  await expect(otherContacts).toBeEnabled();
  await openIndividualWardFiles(manager);
  const downloaded = manager.waitForEvent("download");
  await manager.getByRole("button", { name: "Download Ward Assignment" }).click();
  const reviewed = unzipSync(await readFile(await (await downloaded).path()));
  expect(strFromU8(reviewed["xl/worksheets/sheet1.xml"]!)).not.toContain("B2");
  expect(strFromU8(reviewed["xl/worksheets/sheet2.xml"]!)).toContain("3-4");
  expect(strFromU8(reviewed["xl/worksheets/sheet2.xml"]!)).toContain("Alicia Chong");
  // The old contact response can arrive after a pair is taken in another tab.
  const responseHeld = deferred<void>();
  const release = deferred<void>();
  const previous = shared;
  const lateDownloads: string[] = [];
  const trackDownload = (file: { suggestedFilename(): string }) => {
    lateDownloads.push(file.suggestedFilename());
  };
  manager.on("download", trackDownload);
  await manager.route(
    "**/api/hospital/download",
    async (route) => {
      responseHeld.resolve();
      await release.promise;
      await route.fulfill({ json: { ...previous, archived: false } });
    },
    { times: 1 },
  );
  await manager.getByRole("button", { name: "Download doctor locations" }).click();
  await responseHeld.promise;
  shared = {
    ...shared!,
    batchId: "batch-reissued",
    filename: "clinic-june - batch-reissued.xlsx",
    contactsFilename: "Doctor locations - batch-reissued.xlsx",
    updatedAt: "2031-05-02T13:00:00Z",
  };
  revision++;
  await regainWardFocus(anotherTab);
  await expect(anotherTab.getByText(shared.filename, { exact: true })).toBeVisible();
  await expect(otherContacts).toHaveCount(0);
  await expect(anotherTab.getByRole("button", { name: "Download Ward Assignment" })).toHaveCount(0);
  await expect(anotherTab.getByText("Individual files", { exact: true })).toHaveCount(0);
  await anotherTab.reload();
  await expect(otherContacts).toHaveCount(0);
  await captureScreenshot(anotherTab, testInfo, "ward-cross-tab");
  const secondPair = anotherTab.waitForEvent("download");
  await anotherTab
    .getByRole("button", { name: /Download (latest )?pair \(\.zip\)/, exact: true })
    .click();
  expect(Object.keys(unzipSync(await readFile(await (await secondPair).path()))).sort()).toEqual(
    [shared.filename, shared.contactsFilename].sort(),
  );
  await openIndividualWardFiles(anotherTab);
  await expect(otherContacts).toBeEnabled();
  // The storage event must also block A on an already open tab, even before refocus.
  await expect(manager.getByText(/Your local copies are from an older batch/)).toBeVisible();
  release.resolve();
  await expect(
    manager.getByRole("button", { name: "Download latest pair (.zip)", exact: true }),
  ).toBeEnabled();
  await expect(manager.getByRole("alert")).toHaveCount(0);
  expect(lateDownloads).toEqual([]);
  manager.off("download", trackDownload);
  await anotherTab.close();
  await regainWardFocus(manager);
  await expect(
    manager.getByRole("button", { name: "Download doctor locations", exact: true }),
  ).toHaveCount(0);
  await expect(manager.getByText(/Your local copies are from an older batch/)).toBeVisible();
  await captureScreenshot(manager, testInfo, "ward-download-changed");
  await manager.goto(`/app/ward-assignment?month=2031-07`);
  await manager.goto(path);
  await expect(
    manager.getByRole("button", { name: "Download doctor locations", exact: true }),
  ).toHaveCount(0);
  await manager.reload();
  await expect(
    manager.getByRole("button", { name: "Download Ward Assignment", exact: true }),
  ).toHaveCount(0);
  const renewedPair = manager.waitForEvent("download");
  await manager
    .getByRole("button", { name: /Download (latest )?pair \(\.zip\)/, exact: true })
    .click();
  expect(Object.keys(unzipSync(await readFile(await (await renewedPair).path()))).sort()).toEqual(
    [shared.filename, shared.contactsFilename].sort(),
  );
  await openIndividualWardFiles(manager);
  await expect(
    manager.getByRole("button", { name: "Download doctor locations", exact: true }),
  ).toBeEnabled();
  const renewedWard = manager.waitForEvent("download");
  await manager.getByRole("button", { name: "Download Ward Assignment", exact: true }).click();
  const currentWard = unzipSync(await readFile(await (await renewedWard).path()));
  const primarySheet = strFromU8(currentWard["xl/worksheets/sheet1.xml"]!);
  expect(primarySheet).toContain("Ada Chong");
  expect(primarySheet).not.toContain("B2");
  expect(strFromU8(currentWard["xl/worksheets/sheet2.xml"]!)).toContain("3-4");
  expect(strFromU8(currentWard["xl/worksheets/sheet2.xml"]!)).toContain("Alicia Chong");
  const contacts = manager.waitForEvent("download");
  await manager.getByRole("button", { name: "Download doctor locations", exact: true }).click();
  const contactBook = unzipSync(await readFile(await (await contacts).path()));
  const text = strFromU8(contactBook["xl/worksheets/sheet1.xml"]!);
  expect(text).not.toMatch(/Planned Leave|Leave source|Leave locations|3-4/);
  // The accepted alias stays in the source workbook and contributes a location to the canonical doctor.
  for (const value of ["DOC-01", "Alicia Chong", "Team B", "Out1", "'Primary'!A2", "'Cover'!A2"])
    expect(text).toContain(value);
  await captureScreenshot(manager, testInfo, "shared-ward-files");
  shared = {
    ...shared,
    batchId: "batch-next",
    filename: "next.xlsx",
    contactsFilename: "next-contacts.xlsx",
  };
  revision++;
  await manager.getByRole("button", { name: "Download Ward Assignment" }).click();
  await expect(manager.getByText(/Your local copies are from an older batch/)).toBeVisible();
  await expect(manager.getByRole("button", { name: "Download doctor locations" })).toHaveCount(0);
  const retryPair = manager.waitForEvent("download");
  await manager
    .getByRole("button", { name: /Download (latest )?pair \(\.zip\)/, exact: true })
    .click();
  await retryPair;
  await manager.getByRole("button", { name: "Add pair to Agent draft" }).click();
  await expect(manager.getByRole("dialog")).toContainText(shared!.contactsFilename);
  await manager.getByRole("combobox", { name: "Agent" }).click();
  await manager.getByRole("option", { name: "Rostering" }).click();
  expired = true;
  await manager.getByRole("button", { name: "Add to draft" }).click();
  await expect(manager.getByRole("status")).toContainText("Monthly data changed");
  await expect(manager.getByRole("dialog")).toHaveCount(0);
  await expect(manager).toHaveURL(/\/app\/ward-assignment/);
  expired = false;
  await manager.reload();
  await manager.getByRole("button", { name: "Add pair to Agent draft" }).click();
  await manager.getByRole("combobox", { name: "Agent" }).click();
  await manager.getByRole("option", { name: "Rostering" }).click();
  await manager.getByRole("button", { name: "Add to draft" }).click();
  await expect(manager).toHaveURL(/\/app\/ward-bot$/);
  for (const filename of [shared!.filename, shared!.contactsFilename])
    await expect(manager.getByText(filename, { exact: true }).first()).toBeVisible();
  await expect(
    manager.getByRole("button", { name: "Ward Assignment Check", exact: true }),
  ).toBeVisible();
  await expect(manager.getByRole("button", { name: "Leave Management", exact: true })).toHaveCount(
    0,
  );
  await captureScreenshot(manager, testInfo, "ward-agent-draft");
  await managerContext.close();
});

function workbook(
  filename: string,
  sheets: Record<string, Record<number, Record<string, string>>>,
) {
  const names = Object.keys(sheets);
  const entries = names.map((name, index) => ({
    name,
    id: index + 1,
    path: `worksheets/sheet${index + 1}.xml`,
  }));
  const parts = {
    "[Content_Types].xml": strToU8(
      `<Types xmlns="${packageNs}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${entries.map(({ path }) => `<Override PartName="/xl/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    ),
    "_rels/.rels": strToU8(
      `<Relationships xmlns="${packageNs}/relationships"><Relationship Id="rId1" Type="${documentRel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    "xl/workbook.xml": strToU8(
      `<workbook xmlns="${spreadsheetNs}" xmlns:r="${documentRel}"><sheets>${entries.map(({ name, id }) => `<sheet name="${name}" sheetId="${id}" r:id="rId${id}"/>`).join("")}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships xmlns="${packageNs}/relationships">${entries.map(({ id, path }) => `<Relationship Id="rId${id}" Type="${documentRel}/worksheet" Target="${path}"/>`).join("")}</Relationships>`,
    ),
  };
  const worksheets = Object.fromEntries(
    entries.map(({ name, path }) => {
      const rows = Object.entries(sheets[name]!).map(([number, values]) => {
        const cells = Object.entries(values).map(
          ([column, value]) =>
            `<c r="${column}${number}" t="inlineStr"><is><t>${value}</t></is></c>`,
        );
        return `<row r="${number}">${cells.join("")}</row>`;
      });
      return [
        `xl/${path}`,
        strToU8(
          `<worksheet xmlns="${spreadsheetNs}"><sheetFormatPr defaultColWidth="14"/><sheetData>${rows.join("")}</sheetData></worksheet>`,
        ),
      ];
    }),
  );
  return {
    name: filename,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(zipSync({ ...parts, ...worksheets })),
  };
}

const names = [
  { corpId: "ALICIA", name: "Alicia Chong", aliases: ["Ada Chong"] },
  { corpId: "MALCOLM", name: "Malcolm Verne", aliases: [] },
];

async function mockNames(page: Page, doctors = names) {
  await mockWardAccount(page, "secretary");
  await page.route("**/api/hospital/**", (route) => {
    const url = route.request().url();
    if (url.endsWith("/appStatus")) return route.fallback();
    if (url.endsWith("/permissions"))
      return route.fulfill({ json: { ward: true, directory: false, leave: false } });
    if (url.endsWith("/ward"))
      return route.fulfill({
        json: {
          doctors,
          revision: 1,
          publicationToken: "a".repeat(64),
          canPublish: false,
          canDownload: true,
          handoff: null,
        },
      });
    return route.fulfill({ status: 403, json: { error: "Access denied" } });
  });
}

test("the four hospital tools stay in the same Bot workspace and browser history", async ({
  page,
}) => {
  await mockWardAccount(page, "manager", true);
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus") return route.fallback();
    const spaceId = "ward-space";
    const fixtures: Record<string, unknown> = {
      permissions: {
        ward: true,
        directory: true,
        leave: true,
        plannedLeave: true,
        canReview: true,
        canProxy: true,
      },
      ward: { doctors: names, revision: 1, canPublish: false, canDownload: true, handoff: null },
      directory: {
        spaceId,
        doctors: [],
        duplicates: [],
        members: [],
        revision: 1,
        monthly: {},
        canEdit: true,
        canSchedule: true,
      },
      plannedLeave: { spaceId, doctors: [], entries: [] },
    };
    if (!action || !(action in fixtures)) throw new Error("Unexpected hospital tool call");
    return route.fulfill({ json: fixtures[action] });
  });
  await page.route("**/api/call-requests/manage**", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      json: url.pathname.endsWith("/portal")
        ? { portal: null }
        : { spaceId: "ward-space", month: url.searchParams.get("month"), requests: [] },
    });
  });
  await page.goto("/app/ward-bot");
  const sidebar = page.getByTestId("bots-sidebar");
  const bot = sidebar.getByText("Rostering", { exact: true });
  const tools = [
    ["Ward Assignment Check", "/app/ward-assignment"],
    ["Doctor Contact List", "/app/doctor-directory"],
    ["Duty Requests", "/app/duty-requests"],
    ["Leave Management", "/app/leave"],
  ] as const;
  const assertTool = async (label: string, path: string) => {
    await expect(page).toHaveURL(path);
    await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
    await expect(sidebar).toBeVisible();
    await expect(bot).toBeVisible();
    expect(page.context().pages()).toHaveLength(1);
  };
  await expect(bot).toBeVisible();
  for (const [label, path] of tools) {
    await sidebar.getByRole("button", { name: label, exact: true }).click();
    await assertTool(label, path);
  }
  for (const [label, path] of tools.slice(0, -1).reverse()) {
    await page.goBack();
    await assertTool(label, path);
  }
  await page.goBack();
  await expect(page).toHaveURL("/app/ward-bot");
  await expect(bot).toBeVisible();
});

test("the legacy roster address returns to Ward, without a private directory fallback", async ({
  page,
}) => {
  const personal: string[] = [];
  page.on("request", (request) => {
    if (/wardDirectory|saveWardDirectory|doctorPrimaryKey/i.test(request.url()))
      personal.push(request.url());
  });
  await mockNames(page, []);
  await page.route(
    "**/api/hospital/ward",
    (route) => route.fulfill({ status: 503, json: { error: "Unavailable" } }),
    { times: 1 },
  );
  await page.goto("/app/ward-assignment/roster?month=2031-06");
  await expect(page).toHaveURL(/\/app\/ward-assignment\?month=2031-06$/);
  await expect(page.getByText("Could not load names from the Doctor Contact List.")).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByText("No verified, active doctors in the Doctor Contact List."),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Ward Assignment Check", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Doctor Contact List", exact: true })).toHaveCount(
    0,
  );
  expect(personal).toEqual([]);
});

test("a secretary can review a column with no leave mapping or corrections", async ({
  page,
}, testInfo) => {
  await mockNames(page);
  await page.goto("/app/ward-assignment?month=2031-06");

  const workbookPicker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload Ward Assignment" }).click();
  await (await workbookPicker).setFiles(
    workbook("june-ward-assignment.xlsx", {
      Primary: {
        1: { A: "Ward assignments" },
        11: { A: "Ward", C: "Doctors", E: "Planned Leave" },
        12: { A: "Ward 1", C: "Alicia Chong", E: "2–4" },
        13: { A: "Ward 2", C: "Malcolm Verne", E: "8 PM" },
      },
      Cover: {
        1: { A: "Cover assignments" },
        17: { A: "Ward", G: "Cover Doctors", H: "Holiday" },
        18: { A: "Ward 1", G: "Alicia Chong", H: "2, 3, 4" },
        19: { A: "Ward 2", G: "Malcolm Verne", H: "8PM" },
      },
    }),
  );
  await expect(page.getByRole("tab", { name: "Primary" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Worksheet editing tools" })).toHaveCount(0);
  await expect(page.getByText("No items to review.")).toBeVisible();
  await page.getByRole("tab", { name: "Cover" }).click();
  const worksheet = page.getByRole("tabpanel", { name: "Cover", exact: true });
  await wheelSheetZoom(page, worksheet, worksheet.locator("thead th").nth(1));
  await worksheet.getByRole("button", { name: /^Column H\./ }).click({ button: "right" });
  const dialog = page.getByRole("dialog", { name: "Review column H in Cover" });
  await expect(dialog).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  await worksheet.getByRole("button", { name: /^Column H\./ }).click({ button: "right" });
  await dialog.getByRole("combobox", { name: "Column contains" }).click();
  await expect(page.getByRole("option")).toHaveText([
    "Detect automatically",
    "Doctor names",
    "Ordinary worksheet text",
  ]);
  await page.getByRole("option", { name: "Ordinary worksheet text" }).click();
  await dialog.getByRole("button", { name: "Apply and recheck" }).click();
  await expect(
    page.getByText("No corrections needed. Keep using the original workbook."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Download corrected Excel" })).toHaveCount(0);
  await expect(worksheet.getByRole("button", { name: /^Column G, Doctors/ })).toBeVisible();
  await captureScreenshot(page, testInfo, "ward-assignment-review");
});

test("mobile pinch and single-finger scroll stay in the Ward worksheet", async ({
  browser,
  baseURL,
}, testInfo) => {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    await mockNames(page);
    await page.goto("/app/ward-assignment?month=2031-06");
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Upload Ward Assignment" }).click();
    await (await picker).setFiles(
      workbook("ward-zoom-synthetic.xlsx", {
        Primary: {
          1: { A: "Ward", C: "Doctors", E: "Planned Leave", H: "Other", M: "Notes", Z: "Last" },
          2: { A: "Ward 1", C: "Alicia Chong", E: "2–4", H: "synthetic", M: "synthetic", Z: "End" },
        },
      }),
    );
    const sheet = page.getByRole("tabpanel", { name: "Primary" });
    const corner = sheet.locator(".ward-review-sheet-corner");
    await expect(corner).toBeVisible();
    await pinchSheetZoom(page, sheet, sheet.locator("thead th").nth(2));
    const before = await corner.boundingBox();
    await swipeSheetLeft(page, sheet);
    const after = await corner.boundingBox();
    expect(before && after && Math.abs(before.x - after.x) < 2).toBe(true);
    await expect(corner).toHaveCSS("position", "sticky");
    await captureScreenshot(page, testInfo, "ward-sheet-mobile-zoom");
  } finally {
    await context.close();
  }
});

test("a secretary can search for a doctor, link a name and edit a name in the sheet", async ({
  page,
}, testInfo) => {
  await mockNames(page);
  await page.goto("/app/ward-assignment?month=2031-06");
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload Ward Assignment" }).click();
  await (await picker).setFiles(
    workbook("june-ward-assignment.xlsx", {
      Primary: {
        1: { A: "Doctor", B: "Planned Leave", C: "Priority" },
        2: { A: "Alicia Chong", B: "2–4", C: "High" },
        3: { A: "Malcolm Verne", B: "8 PM", C: "Low" },
      },
      Cover: {
        1: { A: "Doctor", B: "Planned Leave", C: "Priority" },
        2: { A: "Malcolm Verne", B: "8PM", C: "Low" },
        3: { A: "Alicia Chon  #", B: "unknown", C: "Low" },
        4: { A: "Malcolm Verne", B: "8PM", C: "Low" },
      },
    }),
  );
  const issues = page.getByRole("complementary", { name: "Review issues" });
  await issues.getByRole("button", { name: /Different spellings|Doctor name not matched/ }).click();
  const suggestion = issues.getByRole("region", { name: "Suggested doctor" });
  await expect(suggestion).toContainText("Alicia Chong");
  await expect(suggestion).toContainText("Corp ID ALICIA");
  await expect(issues.getByRole("button", { name: "Correct selected names" })).toBeDisabled();
  await captureScreenshot(page, testInfo, "ward-assignment-suggested-doctor");
  const reference = issues.getByRole("button", { name: /Alicia Chong.*Primary/ });
  await reference.getByText("Alicia Chong", { exact: true }).click();
  await expect(page.getByRole("tab", { name: "Primary" })).toHaveAttribute("aria-selected", "true");
  await issues
    .getByRole("button", { name: /Alicia Chon.*Cover/ })
    .getByText("Alicia Chon #")
    .click();
  await expect(page.getByRole("tab", { name: "Cover" })).toHaveAttribute("aria-selected", "true");
  const doctor = issues.getByRole("combobox", { name: "Doctor to confirm" });
  await expect(doctor).toHaveAttribute("placeholder", "Name or Corp ID");
  await doctor.click();
  await expect(page.getByRole("option").first()).toContainText("Alicia Chong");
  await doctor.fill("MALCOLM");
  await expect(page.getByRole("option", { name: /Malcolm Verne/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Alicia Chong/ })).toHaveCount(0);
  await doctor.fill("Alicia");
  await captureScreenshot(page, testInfo, "ward-assignment-doctor-picker");
  await doctor.press("ArrowDown");
  await doctor.press("Enter");
  await expect(doctor).toHaveValue("Alicia Chong (ALICIA)");
  await expect(suggestion.getByRole("button", { name: "Selected", exact: true })).toBeDisabled();
  await doctor.fill("MALCOLM");
  await page.getByRole("option", { name: /Malcolm Verne/ }).click();
  await expect(doctor).toHaveValue("Malcolm Verne (MALCOLM)");
  await suggestion.getByRole("button", { name: "Select", exact: true }).click();
  await expect(doctor).toHaveValue("Alicia Chong (ALICIA)");
  await issues.getByRole("button", { name: "Link doctor, keep Excel name" }).click();
  await expect(page.getByRole("button", { name: "Download corrected Excel" })).toHaveCount(0);

  const cover = page.getByRole("tabpanel", { name: "Cover" });
  const name = cover.getByRole("cell", { name: /Alicia Chon #/ });
  await name.dblclick();
  const editor = cover.getByRole("combobox", { name: "Doctor name in A3" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("Alicia Chon");
  await captureScreenshot(page, testInfo, "ward-assignment-edit-name");
  await editor.click();
  await expect(page.getByRole("option", { name: /Malcolm Verne/ })).toBeVisible();
  await editor.fill("ALICIA");
  await page.getByRole("option", { name: "Alicia Chong (ALICIA)" }).click();
  await cover.getByRole("button", { name: "Save name" }).click();
  const renamed = cover.getByRole("cell", { name: /Alicia Chong #/ });
  await expect(renamed).toHaveAttribute("data-review-changed", "true");
  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit full cell" }).click();
  await expect(page.getByRole("menuitem", { name: "Edit full cell" })).toBeHidden();
  const fullCell = cover.getByRole("textbox", { name: "Cell text in A3" });
  await expect(fullCell).toHaveValue("Alicia Chong  #");
  await captureScreenshot(page, testInfo, "ward-assignment-full-cell");
  await fullCell.fill("Alicia Chong  (QA) *");
  await fullCell.press("Enter");
  await expect(cover.getByRole("cell", { name: /Alicia Chong \(QA\) \*/ })).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download corrected Excel" }).click();
  const stream = await (await download).createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(chunk as Buffer);
  expect(strFromU8(unzipSync(Buffer.concat(chunks))["xl/worksheets/sheet2.xml"]!)).toContain(
    "Alicia Chong  (QA) *",
  );

  const xml = strFromU8(unzipSync(Buffer.concat(chunks))["xl/worksheets/sheet2.xml"]!);
  expect(xml).toContain("unknown");
  expect(xml).toContain("Low");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(cover.getByRole("cell", { name: /Alicia Chong #/ })).toBeVisible();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("button", { name: "Download corrected Excel" })).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(issues.getByRole("button", { name: /Different spellings/ })).toBeVisible();
});

test("an ambiguous alias must be resolved explicitly and only changes selected names", async ({
  page,
}, testInfo) => {
  await mockNames(page, [names[0]!, { ...names[1]!, aliases: ["Ada Chong"] }]);
  await page.goto("/app/ward-assignment?month=2031-06");
  await page.locator('input[type="file"]').setInputFiles(
    workbook("conflicts.xlsx", {
      Primary: {
        1: { A: "Doctor", B: "Planned Leave" },
        2: { A: "Ada Chong", B: "Alicia Chong" },
        3: { A: "Ada Chong", B: "3AM" },
      },
    }),
  );
  const issues = page.getByRole("complementary", { name: "Review issues" });
  await issues.getByRole("button", { name: /Several possible matches/ }).click();
  await expect(issues.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await expect(issues.getByRole("button", { name: "Correct selected names" })).toBeDisabled();
  await expect(page.locator('[data-review-changed="true"]')).toHaveCount(0);
  await issues.getByRole("combobox", { name: "Doctor to confirm" }).click();
  await expect(page.getByRole("option", { name: /Alicia Chong/ })).toBeVisible();
  await page.getByRole("option", { name: /Malcolm Verne/ }).click();
  await issues.getByRole("button", { name: "Correct selected names" }).click();
  await expect(page.locator('[data-review-changed="true"]')).toHaveCount(1);
  await expect(page.locator('[data-ward-cell="0:1:0"]')).toHaveText(/Malcolm Verne/);
  await expect(page.locator('[data-ward-cell="0:1:1"]')).not.toHaveAttribute(
    "data-review-region",
    "doctor",
  );
  await expect(issues.getByRole("button", { name: /Several possible matches/ })).toBeVisible();
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await captureScreenshot(page, testInfo, "ward-alias-conflict");
});
