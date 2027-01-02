import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { leaveBatchQuestion } from "@rakazo/adapters";
import type { HospitalDoctor, MonthlyDoctor } from "@rakazo/contracts";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { captureScreenshot } from "./helpers/helpers";

async function signIn(page: Page, userId: string, thread: unknown = null) {
  const me = {
    userId,
    spaceId: "clinic",
    name: userId,
    email: `${userId}@example.test`,
    managedServices: true,
    hospitalWorkflowsAvailable: true,
    billingEnabled: false,
    ticketBoardEnabled: false,
    labs: [],
    labsAvailable: [],
    sandboxProvider: "none",
    avatarStyle: "organic",
  };
  const space = {
    id: me.spaceId,
    name: "Clinic",
    hasContent: true,
    bots: thread
      ? [
          {
            id: "chief",
            name: "Chief",
            color: "blue",
            avatarSet: "organic",
            description: "",
            preview: "",
            unreadCount: 0,
            disabledBuiltinTools: [],
            createdAt: new Date().toISOString(),
          },
        ]
      : [],
    groups: [],
    botSections: [],
  };
  await page.route("**/api/hospital/appStatus", (route) =>
    route.fulfill({ json: { installed: true, canManage: false, canManageDutyRequests: false } }),
  );
  await page.route("**/api/hospital/permissions", (route) =>
    route.fulfill({ json: { directory: true } }),
  );
  await page.route("**/api/auth/**", (route) =>
    route.fulfill({
      json: route.request().url().includes("get-session")
        ? {
            user: { id: userId, name: userId, email: me.email, emailVerified: true },
            session: {
              id: `session-${userId}`,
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
      const procedure = new URL(route.request().url()).pathname.slice(5);
      const fixtures: Record<string, unknown> = {
        me,
        bootstrap: {
          me,
          ...space,
          spaces: [space],
          archivedBots: [],
          archivedGroups: [],
          thread,
          routines: [],
          firstBotDue: false,
        },
        "threads/get": thread,
        "spaces/list": { spaces: [space], firstBotDue: false, current: space },
      };
      return route.fulfill({ json: { json: fixtures[procedure] ?? [] } });
    },
  );
}

function doctor(id: string, name: string, verified: boolean): HospitalDoctor {
  return {
    id,
    corpId: `DR-${id}`,
    name,
    aliases: [],
    email: `${id}@example.test`,
    position: "RS",
    specialty: "Medicine",
    employee: true,
    senior: false,
    active: true,
    verified,
  };
}

function monthlyWorkbook(custom = false) {
  const rows = (
    custom
      ? [
          ["January"],
          ["Notes", "Staff ID", "Doctor Name", "Group", "Corp ID", "Grade", "Roster Priority"],
          ["Private note", "001", "Alex Smith", "A", "X01", "RS", "2"],
          ["", "", "Sam Lee", "B", "X02", "RS", "1"],
          ["", "003", "Taylor Test", "C", "X03", "RS", "1"],
        ]
      : [
          ["January"],
          [
            "Full Name (English)",
            "Short Name (English)",
            "Post",
            "CMS Code",
            "Priority",
            "Rotate Out",
            "Team",
          ],
          ["Alex Smith", "Alex", "RS", "001", "2", "", "A"],
          ["Sam Lee", "Sam", "RS", "", "1", "", "B"],
          ["Taylor Test", "Taylor", "RS", "003", "1", "", "C"],
        ]
  )
    .map(
      (values, i) =>
        `<row r="${i + 1}">${values.map((v, j) => `<c r="${"ABCDEFG"[j]}${i + 1}" t="inlineStr"><is><t>${v}</t></is></c>`).join("")}</row>`,
    )
    .join("");
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const bytes = zipSync({
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="${rel}"><sheets><sheet name="January" r:id="s"/></sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
  });
  return bytes;
}

test("a private workbook starts restricted and an explicit grant applies to just that file", async ({
  page,
}, testInfo) => {
  await signIn(page, "manager", {
    threadId: "thread",
    botId: "chief",
    cursor: 1,
    olderCursor: null,
    messages: [],
    run: null,
  });
  await page.goto("/app/chief");
  await expect(
    page.getByRole("button", { name: "Doctor Contact List", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Attach file", exact: true }).click();
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Contact List only" }).click();
  await (await picker).setFiles(
    ["Doctors.xlsx", "Ward.xlsx"].map((name) => ({
      name,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from(monthlyWorkbook()),
    })),
  );
  const grants = page.getByRole("checkbox", { name: "Allow the bot to read this entire workbook" });
  await expect(grants).toHaveCount(2);
  await expect(grants.first()).not.toBeChecked();
  await expect(grants.last()).not.toBeChecked();
  await grants.last().check();
  await expect(grants.last()).toBeChecked();
  await expect(grants.first()).not.toBeChecked();
  await expect(page.getByText("Contact List only", { exact: true })).toHaveCount(1);
  await captureScreenshot(page, testInfo, "private-workbooks");
});

test("past Guest profiles are read-only in the monthly directory", async ({ page }, testInfo) => {
  await signIn(page, "maintainer");
  await page.route("**/api/hospital/directory", (route) =>
    route.fulfill({
      json: {
        spaceId: "clinic",
        doctors: [
          { ...doctor("01", "Alex Smith", true), rotating: true },
          doctor("02", "Sam Lee", true),
        ],
        archivedDoctorIds: ["01"],
        monthly: {},
        duplicates: [],
        members: [],
        revision: 1,
        canEdit: true,
        canSchedule: true,
      },
    }),
  );
  await page.goto("/app/doctor-directory");
  await page.getByRole("button", { name: "Unlock Edit" }).click();
  const row = page.getByRole("row").filter({ hasText: "Alex Smith" });
  await expect(row).toContainText("Archived Guest");
  await expect(row.getByRole("button")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "guest-history");
});

test("a maintainer can check a monthly contact workbook locally without unlocking or saving", async ({
  page,
}, testInfo) => {
  await signIn(page, "maintainer");
  const writes: string[] = [];
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
    if (action === "permissions" || action === "appStatus") return route.fallback();
    if (action !== "directory") {
      writes.push(action);
      return route.abort();
    }
    return route.fulfill({
      json: {
        spaceId: "clinic",
        doctors: [
          { ...doctor("01", "Alex Smith", true), corpId: "001" },
          doctor("02", "Sam Lee", true),
        ],
        monthly: {},
        duplicates: [],
        members: [],
        revision: 1,
        canEdit: true,
        canSchedule: false,
      },
    });
  });
  await page.goto("/app/doctor-directory");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download Excel template" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Contact-List-template.xlsx");
  const parts = unzipSync(await readFile(await file.path()));
  const path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(parts[path]!);
  expect(xml.match(/<row /g)).toHaveLength(1);
  expect(xml).toContain('sqref="I2:I1001"');
  expect(strFromU8(parts["xl/styles.xml"]!)).toContain('numFmtId="49"');
  await captureScreenshot(page, testInfo, "contact-template");
  const bytes = monthlyWorkbook();
  const choose = async (buffer: Buffer) => {
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Check Excel" }).click();
    await (await picker).setFiles({
      name: "example.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer,
    });
  };
  const cells = ["001", "Alex Smith", "Alex", "RS", "Medicine", "A", "2", "A/B", "Out2"]
    .map((v, i) => `<c r="${String.fromCharCode(65 + i)}2" t="inlineStr"><is><t>${v}</t></is></c>`)
    .join("");
  parts[path] = strToU8(xml.replace("</sheetData>", `<row r="2">${cells}</row></sheetData>`));
  await choose(Buffer.from(zipSync(parts)));
  const preview = page.getByRole("dialog");
  await expect(preview.getByRole("row").last().getByRole("cell")).toHaveText([
    "One name match",
    "001",
    "Alex Smith",
    "Alex",
    "RS",
    "Medicine",
    "A",
    "2",
    "A/B",
    "Out2",
  ]);
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await choose(Buffer.from(bytes));
  const dialog = page.getByRole("dialog", { name: "Contact list check" });
  await expect(dialog.getByRole("status")).toContainText("2 of 3 rows need review");
  await expect(dialog.getByText("Missing CMS code", { exact: true })).toBeVisible();
  await expect(dialog.getByText("No name match")).toBeVisible();
  await expect(dialog.getByText("001")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "contact-list-check");
  await dialog.getByRole("button", { name: "CMS code issues (1)" }).click();
  await expect(dialog.getByText("No name match")).toHaveCount(0);
  await expect(dialog.getByText("Missing CMS code", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Show all rows" }).click();
  await expect(dialog.getByText("001")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await choose(Buffer.from("bad file"));
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByText("Taylor Test")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Unlock Edit" })).toBeVisible();
  expect(writes).toEqual([]);
});

test("a manager reviews Excel conflicts and Guest designations without manual Bot setup", async ({
  page,
}, testInfo) => {
  await signIn(page, "manager");
  const draftId = "00000000-0000-4000-8000-000000000111";
  const reviewKey = "00000000-0000-4000-8000-000000000222";
  const selected: unknown[] = [];
  let pending = false;
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus" || action === "permissions") return route.fallback();
    const input = route.request().postDataJSON();
    if (action === "directory")
      return route.fulfill({
        json: {
          spaceId: "clinic",
          revision: 1,
          doctors: [
            { ...doctor("01", "Alex Smith", true), corpId: "001" },
            doctor("02", "Sam Lee", true),
          ],
          monthly: {},
          members: [],
          duplicates: [],
          canEdit: true,
          canSchedule: true,
          canManageDirectory: true,
          missingDoctors: pending ? ["02"] : [],
        },
      });
    if (action === "prepareContacts") {
      expect(input.changes.map((c: { corpId: string }) => c.corpId)).toEqual(["001", "003"]);
      expect(input.scope).toBe("full");
      expect(input.changes[0].participation).toBe("In");
      expect(input.month).toBe("2031-01");
      return route.fulfill({
        json: {
          draftId,
          reviewKey,
          revision: 1,
          source: "excel",
          month: input.month,
          rows: [
            {
              corpId: "001",
              name: "Alex Smith",
              isNew: false,
              fields: [
                { field: "team", before: "B", after: "A" },
                { field: "priority", before: "1", after: "2" },
              ],
            },
            {
              corpId: "003",
              name: "Taylor Test",
              isNew: true,
              fields: [
                { field: "name", before: "", after: "Taylor Test" },
                { field: "team", before: "", after: "C" },
              ],
            },
          ],
          missing: [{ corpId: "DR-02", name: "Sam Lee" }],
        },
      });
    }
    if (action === "confirmContacts") {
      expect(input.reviewKey).toBe(reviewKey);
      selected.push(input.selections);
      pending = selected.length === 1;
      return route.fulfill({
        json: { updated: input.selections.length, issued: [], pending: Number(pending) },
      });
    }
    if (action === "resolveAbsent") {
      expect(input).toMatchObject({ decision: "keep", doctorId: "02" });
      pending = false;
      return route.fulfill({ json: { ok: true } });
    }
    return route.abort();
  });
  await page.goto("/app/doctor-directory");
  await page.getByLabel("Roster month").fill("2031-01");
  await page.getByRole("button", { name: "Unlock Edit" }).click();
  const choose = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Check Excel" }).click();
  await (await choose).setFiles({
    name: "example.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(monthlyWorkbook()),
  });
  const dialog = page.getByRole("dialog");
  const scope = dialog.getByRole("combobox", { name: "Import scope" });
  await expect(scope).toContainText("Partial update");
  await scope.click();
  await page.getByRole("option", { name: "Complete list" }).click();
  await page.getByRole("button", { name: "Review import for 2031-01" }).click();
  await expect(dialog).toContainText("Excluded Excel row numbers: 4");
  await expect(dialog).toContainText("New doctors 1, Guests 0, Temporary passwords 1");
  await dialog.getByRole("checkbox", { name: /Priority/ }).uncheck();
  await dialog.getByRole("checkbox", { name: /Rotating doctor/ }).check();
  await expect(dialog).toContainText("New doctors 1, Guests 1, Temporary passwords 0");
  await captureScreenshot(page, testInfo, "contact-import-review");
  expect(selected).toHaveLength(0);
  await dialog.getByRole("button", { name: "Confirm changes (2)" }).click();
  const missing = page.getByText(/Missing from the latest list/);
  await missing.click();
  expect(selected[0]).toEqual([
    { corpId: "001", fields: ["team"] },
    { corpId: "003", fields: ["name", "team"], rotating: true },
  ]);
  await page.getByRole("button", { name: "Confirm review" }).click();
  await expect(missing).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Review Bot draft|Contact List MCP/ })).toHaveCount(
    0,
  );
});

test("a manager can reload a conflicting import without re-uploading or accepting changed values", async ({
  page,
}, testInfo) => {
  await signIn(page, "manager");
  let reviews = 0;
  let confirms = 0;
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    const input = route.request().postDataJSON();
    if (action === "directory")
      return route.fulfill({
        json: {
          spaceId: "clinic",
          revision: 1,
          doctors: [{ ...doctor("01", "Alex Smith", true), corpId: "001" }],
          monthly: {},
          members: [],
          duplicates: [],
          canEdit: true,
          canSchedule: true,
          canManageDirectory: true,
        },
      });
    if (action === "prepareContacts") {
      reviews++;
      return route.fulfill({
        json: {
          draftId: `draft-${reviews}`,
          reviewKey: `review-${reviews}`,
          revision: reviews,
          source: "excel",
          month: input.month,
          rows: [
            {
              corpId: "001",
              name: "Alex Smith",
              isNew: false,
              fields: [
                { field: "team", before: reviews === 1 ? "B" : "D", after: "A" },
                { field: "priority", before: "1", after: "2" },
              ],
            },
          ],
          missing: [],
        },
      });
    }
    if (action === "confirmContacts") {
      confirms++;
      if (confirms === 1)
        return route.fulfill({ status: 409, json: { error: "The contact list changed." } });
      expect(input).toEqual({
        draftId: `draft-${confirms}`,
        reviewKey: `review-${confirms}`,
        selections: [{ corpId: "001", fields: ["team"] }],
      });
      if (confirms === 2) return route.abort("failed");
      return route.fulfill({ json: { updated: 1, issued: [], pending: 0 } });
    }
    return route.fallback();
  });
  await page.goto("/app/doctor-directory");
  await page.getByRole("button", { name: "Unlock Edit" }).click();
  const choose = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Check Excel" }).click();
  await (await choose).setFiles({
    name: "example.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(monthlyWorkbook()),
  });
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Review import for/ }).click();
  const confirm = dialog.getByRole("button", { name: /Confirm changes/ });
  const priority = dialog.getByRole("checkbox", { name: /Priority/ });
  await priority.uncheck();
  await confirm.click();
  await expect(confirm).toBeDisabled();
  const reload = dialog.getByRole("button", { name: "Reload review" });
  await expect(reload).toBeVisible();
  await captureScreenshot(page, testInfo, "contact-review-conflict");
  await reload.click();
  const team = dialog.getByRole("checkbox", { name: /Team.*D/ });
  await expect(team).not.toBeChecked();
  await expect(priority).not.toBeChecked();
  expect(confirms).toBe(1);
  await team.check();
  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText(
    "reset them individually in Doctor accounts",
  );
  await expect(confirm).toBeDisabled();
  await reload.click();
  await expect(confirm).toBeEnabled();
  expect(confirms).toBe(2);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  expect(confirms).toBe(3);
});

async function editField(page: Page, row: Locator, field: string) {
  await row.getByRole("button", { name: new RegExp(`^Edit ${field} for `) }).click();
  const dialog = page.getByRole("dialog", { name: `Edit ${field}`, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function confirm(dialog: Locator) {
  await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

async function editEligibleCall(page: Page, row: Locator) {
  await row.getByRole("button", { name: /^More fields/ }).click();
  await page.getByRole("menuitem", { name: "Eligible call", exact: true }).click();
  return page.getByRole("dialog", { name: "Edit Eligible call", exact: true });
}

test("directory verification and duplicate decisions survive refresh, while roster eligibility stays monthly", async ({
  page,
  browser,
}, testInfo) => {
  const roster = await browser.newPage();
  let doctors = [
    doctor("01", "Alex Smith", true),
    { ...doctor("02", "Alex Smith", false), email: "" },
    doctor("03", "Casey Lee", true),
    doctor("04", "Casey Lee", false),
  ];
  let duplicates = [
    ["01", "02"],
    ["03", "04"],
  ];
  let revision = 1;
  let profileChanges = 0;
  const rosterChanges = [
    { team: "B" },
    { priority: "3" },
    { eligibleCall: "Night" },
    { participation: "Out2" },
  ];
  const monthly: Record<string, Record<string, MonthlyDoctor>> = {
    "2031-02": { "04": { team: "A", priority: "2", eligibleCall: "Day", participation: "Out1" } },
  };
  for (const actor of [page, roster]) {
    const maintainer = actor === page;
    await signIn(actor, maintainer ? "maintainer" : "roster");
    await actor.route("**/api/monitoring/config", (route) =>
      route.fulfill({ json: { enabled: false } }),
    );
    await actor.route("**/api/hospital/**", (route) => {
      const input = route.request().postDataJSON();
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      if (action === "permissions" || action === "appStatus") return route.fallback();
      if (action === "directory")
        return route.fulfill({
          json: {
            doctors,
            spaceId: "clinic",
            members: [],
            duplicates: maintainer ? duplicates : [],
            revision,
            monthly: monthly[input.month] ?? {},
            canEdit: maintainer,
            canSchedule: !maintainer,
          },
        });
      expect(input.revision).toBe(revision);
      if (action === "resolve") {
        expect(maintainer).toBeTruthy();
        expect(input).toMatchObject(
          revision === 1
            ? { keep: "01", other: "02", merge: true }
            : { keep: "03", other: "04", merge: false },
        );
        duplicates = duplicates.filter(([id]) => id !== input.keep);
        if (input.merge) doctors = doctors.filter((d) => d.id !== input.other);
      } else if (action === "saveDoctor") {
        expect(maintainer).toBeTruthy();
        const current = doctors.find((item) => item.id === "04")!;
        expect(input.base).toEqual(current);
        expect(input.doctor).toEqual(
          profileChanges++ === 0
            ? { ...current, aliases: ["C Lee", "Casey L."] }
            : { ...current, verified: true },
        );
        doctors = doctors.map((d) => (d.id === input.doctor.id ? input.doctor : d));
      } else if (action === "saveMonth") {
        expect(maintainer).toBeFalsy();
        expect(input).toMatchObject({ month: "2031-03", doctorId: "04" });
        const base = monthly[input.month]?.[input.doctorId] ?? null;
        expect(input.base).toEqual(base);
        expect(input.fields).toEqual({
          ...(base ?? { team: "", priority: "", eligibleCall: "", participation: "" }),
          ...rosterChanges.shift(),
        });
        monthly[input.month] = { [input.doctorId]: input.fields };
      } else throw new Error("Unexpected hospital action");
      revision++;
      return route.fulfill({ json: { ok: true } });
    });
  }
  await page.goto("/app/doctor-directory");
  await expect(
    page.getByRole("heading", { name: "Doctor Contact List", exact: true }),
  ).toBeVisible();
  const unlock = page.getByRole("button", { name: "Unlock Edit", exact: true });
  const duplicate = page.getByText(/Possible duplicates/);
  await expect(unlock).toBeVisible();
  await expect(duplicate).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add doctor", exact: true })).toHaveCount(0);
  await expect(page.getByRole("table").getByRole("columnheader")).toHaveText([
    "Doctor",
    "Alias",
    "Corp ID",
    "Status",
    "Position",
    "Team",
    "Priority",
    "Participation",
  ]);
  await expect(page.getByLabel("Aliases (comma separated)")).toHaveCount(0);
  const blankAlias = page.getByRole("row").filter({ hasText: "DR-01" }).getByRole("cell").nth(1);
  await expect(blankAlias).toHaveText("—");
  await unlock.click();
  await expect(page.getByRole("button", { name: "Fill blanks from last month" })).toHaveCount(0);
  await duplicate.click();
  const keep = page.getByRole("button", { name: "Keep this profile" });
  await expect(keep.nth(1)).toBeDisabled();
  await expect(keep.nth(2)).toBeDisabled();
  await expect(page.getByText(/verify which email to keep/)).toBeVisible();
  await keep.first().click();
  await expect(page.getByText(/Move all leave records to Alex Smith/)).toContainText("DR-01");
  await captureScreenshot(page, testInfo, "directory-review");
  await page.getByRole("button", { name: "Confirm merge" }).click();
  await expect(duplicate).toContainText("(1)");
  await page.getByRole("button", { name: "Different people" }).click();
  await expect(duplicate).toHaveCount(0);
  const profile = page.getByRole("row").filter({ hasText: "DR-04" });
  const alias = await editField(page, profile, "Alias");
  await alias.getByLabel("Aliases (comma separated)").fill("C Lee, Casey L.");
  expect(profileChanges).toBe(0);
  await confirm(alias);
  await expect(profile).toContainText("C Lee, Casey L.");
  const status = await editField(page, profile, "Status");
  await status.getByLabel("Identity verified").check();
  await confirm(status);
  await expect(profile).toContainText("Verified");
  await page.reload();
  await expect(profile).toContainText("Verified");
  await expect(profile.getByRole("cell").first()).toHaveText("Casey Lee");
  await expect(profile.getByRole("cell").nth(1)).toHaveText("C Lee, Casey L.");
  await expect(page.getByLabel("Aliases (comma separated)")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "directory-alias-locked");
  await expect(duplicate).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: "DR-02" })).toHaveCount(0);
  await expect(unlock).toBeVisible();
  await expect(profile.getByRole("button", { name: /^Edit Alias/ })).toHaveCount(0);
  await unlock.click();
  await expect(profile.getByRole("cell", { name: "DR-04", exact: true })).toBeVisible();
  await expect(profile.getByRole("button", { name: /^Edit Corp ID/ })).toHaveCount(0);
  await roster.goto("/app/doctor-directory");
  await roster.getByLabel("Roster month").fill("2031-03");
  const searchDoctors = roster.getByLabel("Find a doctor");
  await searchDoctors.fill("Casey L.");
  await searchDoctors.press("Escape");
  const selected = roster.getByRole("row").filter({ hasText: "DR-04" });
  await expect(selected.getByRole("cell").last()).toHaveText("—");
  await expect(selected.getByRole("button", { name: /^Edit Team/ })).toHaveCount(0);
  const rosterUnlock = roster.getByRole("button", { name: "Unlock Edit", exact: true });
  await rosterUnlock.click();
  await expect(roster.getByRole("button", { name: "Check Excel" })).toHaveCount(0);
  await expect(selected.getByRole("button", { name: /^Edit (Full name|Alias)/ })).toHaveCount(0);
  await expect(roster.getByRole("button", { name: "Add doctor" })).toHaveCount(0);
  const team = await editField(roster, selected, "Team");
  await team.getByLabel("Team", { exact: true }).fill("B");
  expect(rosterChanges).toHaveLength(4);
  await confirm(team);
  const priority = await editField(roster, selected, "Priority");
  await priority.getByLabel("Priority", { exact: true }).fill("3");
  await confirm(priority);
  const eligible = await editEligibleCall(roster, selected);
  await eligible.getByLabel("Eligible call", { exact: true }).fill("Night");
  await confirm(eligible);
  const participation = await editField(roster, selected, "Participation");
  await expect(participation.getByRole("combobox")).toHaveText("Not set");
  await expect(participation.getByRole("button", { name: "Confirm" })).toBeDisabled();
  await participation.getByRole("combobox", { name: "Participation" }).click();
  await roster.getByRole("option", { name: "Out2 (weekends)" }).click();
  await captureScreenshot(roster, testInfo, "directory-roster");
  await confirm(participation);
  expect(rosterChanges).toHaveLength(0);
  await expect(selected).toContainText("Out2");
  await roster.reload();
  await roster.getByLabel("Roster month").fill("2031-02");
  await expect(selected).toContainText("Out1");
  await rosterUnlock.click();
  const oldMonth = await editEligibleCall(roster, selected);
  await expect(oldMonth.getByLabel("Eligible call", { exact: true })).toHaveValue("Day");
  await oldMonth.getByRole("button", { name: "Cancel" }).click();
  await roster.getByLabel("Roster month").fill("2031-03");
  await expect(selected).toContainText("Out2");
  const newMonth = await editEligibleCall(roster, selected);
  await expect(newMonth.getByLabel("Eligible call", { exact: true })).toHaveValue("Night");
  await roster.close();
});

test("directory search and editing return to the selected row in a long list", async ({
  page,
}, testInfo) => {
  await signIn(page, "owner");
  const doctors = Array.from({ length: 50 }, (_, i) =>
    doctor(String(i + 10), `Doctor ${i + 10}`, true),
  );
  await page.route("**/api/hospital/directory", (route) =>
    route.fulfill({
      json: {
        doctors,
        spaceId: "clinic",
        members: [],
        duplicates: [],
        revision: 1,
        canEdit: true,
        canSchedule: true,
        monthly: {},
      },
    }),
  );
  await page.goto("/app/doctor-directory");
  await page.getByRole("button", { name: "Unlock Edit", exact: true }).click();
  const search = page.getByRole("combobox", { name: "Find a doctor" });
  await search.click();
  await expect(page.getByRole("option", { name: "Doctor 10 (DR-10)" })).toBeVisible();
  await search.fill("dr-59");
  await expect(page.getByRole("option")).toHaveCount(1);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(search).toHaveValue("Doctor 59 (DR-59)");
  await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
  await search.fill("absent");
  await expect(page.getByText("No doctors match this search.")).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await search.press("Escape");
  await page.getByRole("button", { name: "Clear doctor" }).click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await search.press("Escape");
  const row = page.getByRole("button", { name: /^Edit Full name for Doctor 59/ });
  const dialog = page.getByRole("dialog", { name: "Edit Full name", exact: true });
  const name = dialog.getByLabel("Full name");
  await row.click();
  await expect(name).toBeInViewport();
  await name.fill("Edited");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  await row.press("Enter");
  await expect(name).toHaveValue("Doctor 59");
  await name.fill("Edited again");
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await row.click();
  await expect(name).toHaveValue("Doctor 59");
  await name.fill("Still not saved");
  await captureScreenshot(page, testInfo, "directory-field-dialog");
  await page.mouse.click(4, 4);
  await expect(dialog).toHaveCount(0);
  expect(doctors.at(-1)?.name).toBe("Doctor 59");
  doctors.length = 0;
  await page.reload();
  await expect(page.getByText("No registered doctors in this space.")).toBeVisible();
});

test("carry forward respects the edit lock, fills only January blanks and never overwrites concurrent edits", async ({
  page,
}, testInfo) => {
  await page.clock.setFixedTime(new Date("2031-01-05T12:00:00Z"));
  await signIn(page, "roster");
  await page.route("**/api/monitoring/config", (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
  const doctors = [
    doctor("01", "Alex Mixed", true),
    doctor("02", "Casey New", true),
    doctor("03", "Ellie Race", true),
    doctor("04", "Dana No History", true),
    { ...doctor("05", "Inactive Record", true), active: false },
    doctor("06", "Unverified Record", false),
  ];
  const previous: Record<string, MonthlyDoctor> = Object.fromEntries(
    ["01", "02", "03", "05", "06"].map((id) => [
      id,
      {
        team: "Previous team",
        priority: id === "02" ? "" : "2",
        eligibleCall: "Day",
        participation: "Out1",
      },
    ]),
  );
  const january: Record<string, MonthlyDoctor> = {
    "01": { team: "Current team", priority: "0", eligibleCall: "", participation: "Out2" },
    "03": { team: "Current team", priority: "No", eligibleCall: "", participation: "In" },
  };
  const firstRow = { ...january["01"]! };
  const racedRow = { ...january["03"]! };
  const reads: string[] = [];
  const writes: string[] = [];
  let revision = 9;
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "permissions" || action === "appStatus") return route.fallback();
    const input = route.request().postDataJSON();
    if (action === "directory") {
      expect(["2030-12", "2031-01"]).toContain(input.month);
      if (input.month === "2030-12")
        expect(route.request().headers()["x-rakazo-space-id"]).toBe("clinic");
      reads.push(input.month);
      return route.fulfill({
        json: {
          doctors,
          monthly: input.month === "2030-12" ? previous : january,
          spaceId: "clinic",
          plannedLeave: {},
          revision,
          canEdit: false,
          canSchedule: true,
          members: [],
          duplicates: [],
        },
      });
    }
    expect(action).toBe("saveMonth");
    expect(input.month).toBe("2031-01");
    expect(route.request().headers()["x-rakazo-space-id"]).toBe("clinic");
    writes.push(input.doctorId);
    if (input.doctorId === "03") {
      // Someone completed this blank between the fresh Directory read and this save.
      expect(input.base).toEqual(racedRow);
      january["03"] = { ...racedRow, eligibleCall: "Remote-only" };
      revision++;
      return route.fulfill({ status: 409, json: { error: "This monthly roster changed." } });
    }
    expect(input.base).toEqual(january[input.doctorId] ?? null);
    expect(input.fields).toEqual(
      input.doctorId === "01" ? { ...firstRow, eligibleCall: "Day" } : previous["02"],
    );
    january[input.doctorId] = input.fields;
    revision++;
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto("/app/doctor-directory");
  const row = (id: string) => page.getByRole("row").filter({ hasText: `DR-${id}` });
  const fill = page.getByRole("button", { name: "Fill blanks from last month", exact: true });
  const unlock = page.getByRole("button", { name: "Unlock Edit", exact: true });
  const result = page.getByRole("status").filter({ hasText: /Monthly fields filled|No blanks/ });
  await expect(page.getByLabel("Roster month")).toHaveValue("2031-01");
  await expect(row("02").getByRole("cell").last()).toHaveText("—");
  await expect(fill).toHaveCount(0);
  await unlock.click();
  await expect(fill).toBeEnabled();
  await fill.click();
  await expect(result).toContainText("Monthly fields filled: 4. Doctors updated: 2.");
  await expect(result).toContainText("Updates not confirmed: 1.");
  await expect(fill).toBeEnabled();
  expect(writes).toEqual(["01", "02", "03"]);
  expect(reads).toContain("2030-12");
  expect(january).toEqual({
    "01": { ...firstRow, eligibleCall: "Day" },
    "02": previous["02"],
    "03": { ...racedRow, eligibleCall: "Remote-only" },
  });
  await expect(row("01")).toContainText("Current team");
  await expect(row("01")).toContainText("Out2");
  await expect(row("02")).toContainText("Previous team");
  await expect(row("02")).toContainText("Out1");
  await expect(row("04").getByRole("cell").last()).toHaveText("—");
  await captureScreenshot(page, testInfo, "directory-carry-forward");
  await fill.click();
  await expect(result).toContainText("No blanks could be filled from last month.");
  await expect(fill).toBeEnabled();
  expect(writes).toHaveLength(3);
  await page.reload();
  await expect(row("02")).toContainText("Out1");
  await expect(fill).toHaveCount(0);
});

test("field edits validate, preserve a failed draft, and rebase only the confirmed field", async ({
  page,
}) => {
  await signIn(page, "owner");
  await page.route("**/api/monitoring/config", (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
  let person = doctor("10", "Jordan Test", false);
  let revision = 1;
  let failed = false;
  let rejectedName = false;
  const writes: string[] = [];
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "permissions" || action === "appStatus") return route.fallback();
    const body = route.request().postDataJSON();
    if (action === "directory") {
      if (failed) return route.fulfill({ status: 503, json: { error: "Refresh failed" } });
      return route.fulfill({
        json: {
          doctors: [person],
          spaceId: "clinic",
          members: [],
          duplicates: [],
          revision,
          canEdit: true,
          canSchedule: true,
          monthly: {},
        },
      });
    }
    if (action !== "saveDoctor") throw new Error("Unexpected directory write");
    expect(body.base).toEqual(person);
    writes.push(body.doctor.name);
    if (body.doctor.name === "Local edit" && !rejectedName) {
      rejectedName = true;
      failed = true;
      person = { ...person, name: "Remote edit", specialty: "Surgery" };
      revision++;
      return route.fulfill({ status: 409, json: { error: "Profile changed on the server." } });
    }
    expect(body.doctor).toEqual(
      writes.length === 1 ? { ...person, corpId: "NEW-10" } : { ...person, name: "Local edit" },
    );
    person = body.doctor;
    revision++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/app/doctor-directory");
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader", { name: "Doctor", exact: true })).toHaveCSS(
    "border-inline-end-width",
    "1px",
  );
  await expect(table.getByRole("columnheader", { name: "Participation", exact: true })).toHaveCSS(
    "border-inline-end-width",
    "0px",
  );
  await expect(table.getByRole("row").nth(1).getByRole("cell").first()).toHaveCSS(
    "border-inline-end-width",
    "1px",
  );
  await expect(table.getByRole("row").nth(1).getByRole("cell").last()).toHaveCSS(
    "border-inline-end-width",
    "0px",
  );
  const row = table.getByRole("row").nth(1);
  await expect(row.getByRole("button", { name: /^Edit / })).toHaveCount(0);
  await page.getByRole("button", { name: "Unlock Edit", exact: true }).click();
  const id = await editField(page, row, "Corp ID");
  await id.getByLabel("Corp ID").fill("bad id");
  await id.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(id.getByRole("alert")).toContainText("Corp ID");
  expect(writes).toEqual([]);
  await id.getByLabel("Corp ID").fill("new-10");
  await confirm(id);
  await expect(row).toContainText("NEW-10");

  const profile = await editField(page, row, "Full name");
  const name = profile.getByLabel("Full name");
  await name.fill("Local edit");
  await profile.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(profile.getByText("Refresh failed", { exact: true })).toBeVisible();
  await expect(name).toHaveValue("Local edit");
  failed = false;
  await profile.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(profile.getByText("Full name changed", { exact: true })).toBeVisible();
  await expect(profile.getByRole("button", { name: "Confirm", exact: true })).toBeDisabled();
  await profile.getByRole("button", { name: "Keep mine (Local edit)" }).click();
  await confirm(profile);

  expect(person).toMatchObject({ name: "Local edit", specialty: "Surgery", corpId: "NEW-10" });
  expect(writes).toHaveLength(3);
  await page.reload();
  await expect(row).toContainText("Local edit");
  await expect(row).toContainText("NEW-10");
  await expect(row.getByRole("button", { name: /^Edit / })).toHaveCount(0);
});

for (const custom of [false, true]) {
  test(
    custom
      ? "a manager resolves conflicting columns in private chat before reviewing changes"
      : "a manager selects the month and confirms an attached workbook in the private chat",
    async ({ page }, testInfo) => {
      const requestId = "10000000-0000-4000-8000-000000000001",
        draftId = "10000000-0000-4000-8000-000000000002",
        reviewKey = "10000000-0000-4000-8000-000000000003";
      const createdAt = new Date().toISOString();
      const threadId = "thread",
        botId = "chief",
        runId = "run",
        userId = "manager",
        artifactId = "sheet";
      const ref = { threadId, botId, runId, createdAt };
      const thread = {
        threadId,
        botId,
        cursor: 1,
        olderCursor: null,
        run: {
          ...ref,
          id: runId,
          userId,
          status: "running",
          trigger: "user",
          startedAt: createdAt,
        },
        messages: [
          {
            ...ref,
            id: "request",
            seq: 0,
            role: "user",
            blocks: [{ kind: "text", text: "Update the doctor contact list using this workbook." }],
          },
          {
            ...ref,
            id: "question",
            seq: 1,
            role: "bot",
            blocks: [
              {
                kind: "tool_question",
                status: "pending",
                expiresAt: new Date(Date.now() + 600000).toISOString(),
                publicKey: "fixture",
                question: {
                  source: "Doctor Contact List",
                  message: "Review changes before saving.",
                  fields: [],
                  contactReview: { requestId, artifactId, fileName: "Doctors.xlsx" },
                },
              },
            ],
          },
        ],
      };
      if (custom) await page.setViewportSize({ width: 1280, height: 960 });
      await signIn(page, userId, thread);
      const approved: unknown[] = [];
      await page.route("**/rpc/artifacts/get", (route) =>
        route.fulfill({
          json: {
            json: {
              id: artifactId,
              name: "Doctors.xlsx",
              contentBase64: Buffer.from(monthlyWorkbook(custom)).toString("base64"),
            },
          },
        }),
      );
      await page.route("**/api/hospital/directory", (route) =>
        route.fulfill({
          json: { revision: 7, spaceId: "clinic", canManageDirectory: true, doctors: [] },
        }),
      );
      let opened = false;
      await page.route("**/api/hospital/chatContacts", (route) => {
        const data = route.request().postDataJSON();
        expect(data).toMatchObject({
          messageId: "question",
          requestId,
          workbook: {
            month: "2031-01",
            scope: "full",
            revision: 7,
            changes: [{ corpId: "001" }, { corpId: "003" }],
          },
        });
        expect(data.workbook.changes[0].participation).toBe(custom ? undefined : "In");
        if (custom) {
          expect(JSON.stringify(data)).not.toMatch(/Private note|X0[1-3]/);
          expect(data.workbook.changes[0]).toMatchObject({
            name: "Alex Smith",
            team: "A",
            position: "RS",
          });
        }
        opened = true;
        return route.fulfill({
          json: {
            draftId,
            reviewKey,
            revision: 7,
            source: "excel",
            month: "2031-01",
            rows: [
              {
                corpId: "001",
                name: "Alex Smith",
                isNew: false,
                fields: [{ field: "team", before: "B", after: "A" }],
              },
              {
                corpId: "003",
                name: "Taylor Test",
                isNew: true,
                fields: [{ field: "name", before: "", after: "Taylor Test" }],
              },
            ],
            missing: [],
            returned: [],
          },
        });
      });
      await page.route("**/api/hospital/confirmContacts", (route) => {
        approved.push(route.request().postDataJSON());
        return route.fulfill({ json: { updated: 1, pending: 0, issued: [] } });
      });
      await page.goto("/app/chief");
      const card = page.getByTestId("contact-review");
      await expect(card).toContainText("Doctors.xlsx");
      expect(opened).toBe(false);
      await card.getByLabel("Roster month").fill("2031-01");
      if (custom) {
        const accept = card.getByRole("button", { name: "Confirm columns" });
        const corp = card.getByRole("combobox", { name: "Corp ID" });
        await expect(accept).toBeDisabled();
        await expect(card.getByLabel("Header row")).toHaveValue("2");
        await card.getByText("Match Excel columns").click();
        await expect(
          card.getByText(/Check the suggested columns.*Staff ID.*Corp ID/),
        ).toBeVisible();
        await captureScreenshot(page, testInfo, "doctor-column-review");
        await corp.click();
        await page.getByRole("option", { name: /Doctor Name/ }).click();
        await expect(card).toContainText("Use each Excel column only once");
        await expect(accept).toBeDisabled();
        await corp.click();
        await page.getByRole("option", { name: /Staff ID/ }).click();
        expect(opened).toBe(false);
        await accept.click();
        await expect(card.getByRole("button", { name: /Confirm changes/ })).toBeVisible();
        await card.getByRole("button", { name: "Change columns" }).click();
        await expect(corp).toContainText("Staff ID");
        await expect(card.getByRole("button", { name: /Confirm changes/ })).toHaveCount(0);
        await accept.click();
      }
      await expect(card).toContainText("Excluded Excel row numbers: 4");
      await card
        .getByRole("checkbox", { name: /Taylor Test/ })
        .first()
        .uncheck();
      expect(approved).toEqual([]);
      if (!custom) await captureScreenshot(page, testInfo, "doctor-chat-review");
      await card.getByRole("button", { name: "Confirm changes (1)" }).click();
      await expect(page.getByText("Contact list saved")).toBeVisible();
      expect(approved).toEqual([
        { draftId, reviewKey, requestId, selections: [{ corpId: "001", fields: ["team"] }] },
      ]);
    },
  );
}

test("a manager reviews a complete leave batch and chooses its destination", async ({
  page,
}, testInfo) => {
  const createdAt = new Date().toISOString();
  const rows = Array.from({ length: 20 }, (_, index) => ({
    doctorId: `doctor-${index + 1}`,
    corpId: `EXAMPLE${index + 1}`,
    name: `Example Doctor ${index + 1}`,
    application: {
      type: "L6",
      start: "2031-02-05",
      end: "2031-02-05",
      startHalf: "FULL" as const,
      endHalf: "FULL" as const,
      notes: index === 19 ? "Final record <b>plain text</b>" : "Fictional leave",
    },
    warnings: index === 19 ? ["Review the daily staffing limit"] : [],
  }));
  const question = leaveBatchQuestion({
    status: "prepared",
    actorId: "manager",
    spaceId: "clinic",
    revision: 1,
    input: { operationId: "10000000-0000-4000-8000-000000000001", rows },
    payloadHash: "fixture",
    basis: "fixture",
    rulesVersion: "fixture",
    rows,
    legacyMonths: ["2031-02"],
    canApprove: true,
    directIssues: [],
  });
  const ref = { threadId: "thread", botId: "chief", runId: "run", createdAt };
  const thread = {
    ...ref,
    cursor: 1,
    olderCursor: null,
    run: {
      ...ref,
      id: "run",
      userId: "manager",
      status: "running",
      trigger: "user",
      startedAt: createdAt,
    },
    messages: [
      {
        ...ref,
        id: "request",
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: "Record this fictional leave batch." }],
      },
      {
        ...ref,
        id: "question",
        seq: 1,
        role: "bot",
        blocks: [
          {
            kind: "tool_question",
            status: "pending",
            expiresAt: "2099-01-01T00:00:00.000Z",
            publicKey: "fixture",
            question,
          },
        ],
      },
    ],
  };
  await page.setViewportSize({ width: 1280, height: 960 });
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "Offline fixture" } }),
  );
  await signIn(page, "manager", thread);
  const answers: unknown[] = [];
  await page.route("**/rpc/threads/answerToolQuestion", async (route) => {
    answers.push(route.request().postDataJSON());
    await route.fulfill({ json: { json: { ok: true } } });
  });
  await page.goto("/app/chief");
  const card = page.getByTestId("tool-question-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Either entry option switches 1 whole month(s)");
  await expect(card).toContainText("20. Example Doctor 20");
  await expect(card).toContainText("Review the daily staffing limit");
  await expect(card.locator("b")).toHaveCount(0);
  await expect(card.getByRole("combobox", { name: "Record this batch" })).toContainText("Cancel");
  await captureScreenshot(page, testInfo, "leave-batch-review");
  const details = card.locator('[data-slot="scroll-area-viewport"]');
  await details.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await captureScreenshot(page, testInfo, "leave-batch-review-last-row");
  await page.emulateMedia({ colorScheme: "dark" });
  await captureScreenshot(page, testInfo, "leave-batch-review-dark");
  await card.getByRole("combobox", { name: "Record this batch" }).click();
  await expect(page.getByRole("option")).toHaveText(["Direct entry", "Send for review", "Cancel"]);
  await page.getByRole("option", { name: "Send for review", exact: true }).click();
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  await expect
    .poll(() => answers)
    .toEqual([
      {
        json: {
          botId: "chief",
          messageId: "question",
          action: "accept",
          values: { decision: { choice: "pending" } },
        },
      },
    ]);
});
