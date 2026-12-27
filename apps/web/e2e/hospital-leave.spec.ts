import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { HospitalDoctor, LeaveEntry, LeaveRequest, LeaveSettings } from "@rakazo/contracts";
import { checkLeaveDecisions, checkLeaveRequests, defaultLeaveSettings } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { strFromU8, unzipSync } from "fflate";
import { captureScreenshot, refocus } from "./helpers/helpers";
import { pinchSheetZoom, swipeSheetLeft, wheelSheetZoom } from "./helpers/sheet-zoom";

async function signIn(page: Page, userId: string) {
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
  await page.route("**/api/hospital/appStatus", (route) =>
    route.fulfill({ json: { installed: true, canManage: false, canManageDutyRequests: false } }),
  );
  const space = {
    id: me.spaceId,
    name: "Clinic",
    hasContent: true,
    bots: [],
    groups: [],
    botSections: [],
  };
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
          thread: null,
          routines: [],
          firstBotDue: false,
        },
        "spaces/list": { spaces: [space], firstBotDue: false, current: space },
      };
      return route.fulfill({ json: { json: fixtures[procedure] ?? [] } });
    },
  );
}

test("the manager issues a temporary password once, excluding rotating doctors", async ({
  page,
}, testInfo) => {
  await signIn(page, "manager");
  const doctor = {
    id: "regular",
    name: "Example Doctor",
    corpId: "EX-1",
    aliases: [],
    email: "",
    verified: true,
    active: true,
    position: "RS",
    employee: true,
    senior: false,
    specialty: "",
  };
  const password = "fixture-temporary";
  let resets = 0;
  let directoryUnavailable = false;
  await page.route("**/api/hospital/permissions", (route) =>
    route.fulfill({ json: { directory: true } }),
  );
  await page.route("**/api/hospital/directory", (route) =>
    directoryUnavailable
      ? route.fulfill({ status: 503, json: { error: "Temporary directory error" } })
      : route.fulfill({
          json: {
            spaceId: "clinic",
            revision: 3 + resets,
            passwordReviewKeys: { regular: String(resets).repeat(64) },
            canEdit: true,
            canSchedule: true,
            canManageDirectory: true,
            duplicates: [],
            monthly: {},
            members: [],
            plannedLeave: {},
            doctors: [
              doctor,
              { ...doctor, id: "rotation", corpId: "EX-2", name: "Guest Doctor", rotating: true },
            ],
          },
        }),
  );
  await page.route("**/api/hospital/resetDoctorPassword", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      revision: 3 + resets,
      doctorId: doctor.id,
      reviewKey: String(resets).repeat(64),
    });
    resets++;
    if (resets === 1) directoryUnavailable = true;
    if (resets === 2) return route.abort();
    return route.fulfill({ json: { doctorId: doctor.id, corpId: doctor.corpId, password } });
  });
  await page.goto("/app/doctor-directory");
  const accounts = page.getByRole("button", { name: "Doctor accounts", exact: true });
  const unlock = page.getByRole("button", { name: "Unlock Edit", exact: true });
  await expect(unlock).toBeVisible();
  await expect(accounts).toHaveCount(0);
  await unlock.click();
  await accounts.click();
  const manage = page.getByRole("dialog", { name: "Doctor accounts" });
  await expect(manage.getByLabel("Leave and duty sign-in link")).toHaveValue(
    new URL("/leave/clinic", page.url()).href,
  );
  await manage.getByRole("combobox", { name: "Doctor", exact: true }).click();
  await expect(page.getByRole("option", { name: /Example Doctor/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Guest Doctor/ })).toHaveCount(0);
  await page.getByRole("option", { name: /Example Doctor/ }).click();
  const issue = manage.getByRole("button", { name: "Issue temporary password" });
  await issue.click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(resets).toBe(0);
  await issue.click();
  const failedRead = page.waitForResponse(
    (r) => r.url().endsWith("/hospital/directory") && r.status() === 503,
  );
  await page.getByRole("button", { name: "Issue password", exact: true }).click();
  await failedRead;
  await expect(page.getByText("Temporary directory error")).toBeAttached();
  const passwords = page.getByRole("dialog", { name: "Temporary passwords" });
  const secret = passwords.getByLabel("Temporary password for EX-1", { exact: true });
  await expect(secret).toHaveValue(password);
  await expect(secret).toHaveAttribute("type", "password");
  await expect(passwords.getByRole("button", { name: "Done" })).toBeInViewport();
  await captureScreenshot(page, testInfo, "doctor-issued-password");
  await passwords.getByRole("button", { name: "Done" }).click();
  await expect(secret).toHaveCount(0);
  directoryUnavailable = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await accounts.click();
  await expect(manage).toBeVisible();
  await expect(secret).toHaveCount(0);
  expect(resets).toBe(1);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(
    password,
  );
  await page.keyboard.press("Escape");
  await page.route("**/api/hospital/saveDoctor", (route) => {
    const input = route.request().postDataJSON();
    expect(input.doctor.id).toBe(doctor.id);
    doctor.email = input.doctor.email;
    return route.fulfill({ json: { ok: true } });
  });
  await page.getByRole("button", { name: /More fields for Example Doctor/ }).click();
  await page.getByRole("menuitem", { name: "HA email" }).click();
  const edit = page.getByRole("dialog", { name: "Edit HA email" });
  await edit.getByLabel("HA email").fill("update@example.test");
  await expect(edit).toContainText("invalidates the current password");
  await edit.getByRole("button", { name: "Confirm", exact: true }).click();
  const reissue = page.getByRole("status").filter({ hasText: /Email updated for Example Doctor/ });
  await reissue.getByRole("button", { name: "Issue temporary password" }).click();
  expect(resets).toBe(1);
  await page.getByRole("button", { name: "Issue password", exact: true }).click();
  await expect(manage).toContainText("The password may have changed");
  await expect(secret).toHaveCount(0);
  await captureScreenshot(page, testInfo, "doctor-password-recovery");
  await manage.getByRole("button", { name: "Refresh contact list" }).click();
  await issue.click();
  expect(resets).toBe(2);
  await page.getByRole("button", { name: "Issue password", exact: true }).click();
  await expect(secret).toHaveValue(password);
  await passwords.getByRole("button", { name: "Done" }).click();
  await expect(reissue).toHaveCount(0);
  expect(resets).toBe(3);
});

function exportedCalendar(parts: Record<string, Uint8Array>) {
  expect(parts["xl/worksheets/sheet2.xml"]).toBeUndefined();
  expect(strFromU8(parts["xl/workbook.xml"]!).match(/<sheet /g)).toHaveLength(1);
  const drawing = strFromU8(parts["xl/drawings/drawing1.xml"]!);
  const boundaries = Array.from(
    drawing.matchAll(/<xdr:twoCellAnchor>(.*?)<\/xdr:twoCellAnchor>/gs),
    (m) => m[1]!,
  )
    .filter((o) => o.includes('name="Leave span '))
    .map((o) =>
      Array.from(
        o.matchAll(/<xdr:col>(\d+)<\/xdr:col><xdr:colOff>(\d+)<\/xdr:colOff>/g),
        ([, col, offset]) => Number(col) - 1 + (Number(offset) ? 0.5 : 0),
      ),
    )
    .sort((a, b) => a[0]! - b[0]!);
  return { drawing, boundaries };
}

async function choose(page: Page, name: string, option: string) {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

async function openLeaveEditor(page: Page, path = "/app/leave") {
  await page.goto(path);
  await page.getByRole("button", { name: "Unlock Edit", exact: true }).click();
}

async function doctorSignIn(page: Page, corpId: string) {
  await expect(page.getByLabel("Corp ID", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /email|send code/i })).toHaveCount(0);
  await page.getByLabel("Corp ID", { exact: true }).fill(corpId);
  await page.getByLabel("Password", { exact: true }).fill("example personal password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("a doctor can amend approved leave and only the reapproved dates reach the calendar and Excel", async ({
  page,
  browser,
}, testInfo) => {
  const manager = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await signIn(manager, "reviewer");
  const month = "2031-03";
  const doctor: HospitalDoctor = {
    id: "staff",
    corpId: "DR-01",
    name: "Jamie Park",
    verified: true,
    aliases: [],
    position: "RS",
    active: true,
    senior: false,
    specialty: "Medicine",
    employee: true,
    email: "jamie@example.test",
  };
  const requests: LeaveRequest[] = [];
  const operations = new Set<string>();
  let loseFirstReply = true;
  let settings: LeaveSettings = {
    dailyJunior: 6,
    dailySenior: 6,
    totalDays: 60,
    limits: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`L${index + 1}`, 30])),
    holidays: [],
    majorHolidays: [],
  };
  for (const actor of [page, manager]) {
    await actor.clock.setFixedTime(new Date("2031-03-01T02:00:00Z"));
    await actor.route("**/api/monitoring/config", (route) =>
      route.fulfill({ json: { enabled: false } }),
    );
    await actor.route("**/api/hospital/**", (route) => {
      const input = route.request().postDataJSON();
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      if (action === "appStatus") return route.fallback();
      if (action === "permissions")
        return route.fulfill({
          json: { canReview: true, canProxy: true, directory: true, ward: false, leave: true },
        });
      if (["doctorLogin", "mine", "apply"].includes(action ?? "")) {
        expect(actor).toBe(page);
        expect(input.spaceId).toBe("clinic");
      } else expect(actor).toBe(manager);
      switch (action) {
        case "doctorLogin":
          expect(input.corpId).toBe(doctor.corpId);
          return route.fulfill({ json: { doctorId: doctor.id, mustChange: false } });
        case "mine":
          return route.fulfill({ json: { doctor, requests, firstStart: "2031-03-01" } });
        case "leave":
          expect(input.month).toBe(month);
          return route.fulfill({
            json: {
              spaceId: "clinic",
              doctors: [doctor],
              requests,
              settings,
              rulesVersion: createHash("sha256").update(JSON.stringify(settings)).digest("hex"),
              checks: Object.fromEntries(checkLeaveDecisions([doctor], requests, settings)),
              proposalChecks: Object.fromEntries(checkLeaveRequests([doctor], requests, settings)),
              reviewTokens: Object.fromEntries(requests.map((r) => [r.id, "a".repeat(64)])),
            },
          });
        case "apply":
        case "proxy": {
          expect(input.operationId).toMatch(/^[a-f0-9-]{36}$/);
          if (operations.has(input.operationId)) break;
          operations.add(input.operationId);
          if (action === "proxy") expect(input.corpId).toBe(doctor.corpId);
          const request: LeaveRequest = input.requestId
            ? requests.find((r) => r.id === input.requestId)!
            : { id: `request-${requests.length}`, doctorId: doctor.id, versions: [] };
          if (!input.requestId) requests.push(request);
          request.versions.push({
            ...input.entry,
            version: request.versions.length + 1,
            status: "pending",
            submittedAt: "2031-02-01T04:00:00Z",
          });
          if (action === "apply" && loseFirstReply) {
            loseFirstReply = false;
            return route.abort("failed");
          }
          break;
        }
        case "review": {
          const entry = requests.find((r) => r.id === input.id)?.versions.at(-1);
          if (!entry) throw new Error("No request to review");
          expect(input.version).toBe(entry.version);
          expect(input.reviewToken).toBe("a".repeat(64));
          expect(entry.status).toBe("pending");
          if (input.decision === "approved") expect(doctor.verified).toBeTruthy();
          entry.status = input.decision;
          entry.reason = input.reason;
          entry.reviewedAt = "2031-02-02T05:00:00Z";
          break;
        }
        case "settings":
          expect(input.rulesVersion).toBe(
            createHash("sha256").update(JSON.stringify(settings)).digest("hex"),
          );
          settings = input.settings;
          break;
        default:
          throw new Error("Unexpected hospital action");
      }
      return route.fulfill({ json: { ok: true } });
    });
  }
  await page.setViewportSize({ width: 430, height: 890 });
  await page.goto("/leave/clinic");
  await doctorSignIn(page, doctor.corpId);
  await page.getByRole("button", { name: "Apply for leave" }).click();
  await expect(page.getByLabel("From", { exact: true })).toHaveAttribute("min", "2031-03-01");
  await page.getByLabel("From", { exact: true }).fill("2031-03-03");
  await page.getByLabel("To", { exact: true }).fill("2031-03-05");
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Your request may have been saved. Retry here",
  );
  await page.getByRole("button", { name: "Submit for approval" }).click();
  expect(requests).toHaveLength(1);
  await expect(page.getByText(/Pending review/)).toBeVisible();
  // A manager must reverify a profile flagged after submission before approval.
  doctor.verified = false;
  await openLeaveEditor(manager);
  await expect(manager).toHaveURL("/app/leave");
  await expect(manager.getByRole("button", { name: /^Approve/ })).toBeDisabled();
  await expect(manager.getByText("Pending review")).toHaveCount(0);
  doctor.verified = true;
  await manager.reload();
  await manager.getByRole("button", { name: "Unlock Edit", exact: true }).click();
  const approve = manager.getByRole("button", { name: "Approve", exact: true });
  await approve.click();
  await expect(manager.getByText("Decision saved.")).toBeVisible();
  await page.reload();
  await doctorSignIn(page, doctor.corpId);
  await expect(page.getByText("Approved", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  await choose(page, "Last day", "AM");
  await page.getByText("Remove dates or cancel leave").click();
  await page.getByRole("button", { name: "2031-03-04", exact: true }).click();
  await page.getByLabel("To", { exact: true }).fill("2031-03-03");
  await page.getByLabel("To", { exact: true }).fill("2031-03-05");
  await expect(page.getByRole("combobox", { name: "Last day", exact: true })).toContainText("AM");
  await expect(page.getByText(/Except 2031-03-04/)).toBeVisible();
  await expect(page.getByText(/1.5 calendar days/)).toBeVisible();
  await page.getByRole("button", { name: "Removed 2031-03-04", exact: true }).click();
  await page.getByText("Remove dates or cancel leave").click();
  await captureScreenshot(page, testInfo, "doctor-amendment");
  await page.getByRole("button", { name: "Submit change" }).click();
  await expect(page.locator('[data-leave-period="request"]')).toContainText("2.5 days");
  await manager.reload();
  await manager.getByRole("button", { name: "Unlock Edit", exact: true }).click();
  await expect(manager.locator('[data-leave-period="current"]')).toContainText("3 days");
  await expect(manager.locator('[data-leave-period="request"]')).toContainText("2.5 days");
  await choose(manager, "Request status", "Currently in effect");
  await expect(manager.locator('[data-leave-period="current"]')).toContainText("3 days");
  await captureScreenshot(manager, testInfo, "leave-review");
  const calendar = manager.getByRole("tab", { name: "Calendar" });
  const list = manager.getByRole("tab", { name: "Requests" });
  await calendar.click();
  const worksheet = manager.getByRole("region", { name: "Approved leave calendar" });
  const dates = worksheet.locator("[data-leave-date]");
  await expect(dates).toHaveCount(31);
  const header = worksheet.locator("[data-leave-sheet-header]");
  await expect(header.getByText("March", { exact: true })).toBeVisible();
  await expect(header.getByText("2031", { exact: true })).toBeVisible();
  for (const grade of ["CON / SMO / AC", "Junior AC / RS / RT"]) {
    const group = worksheet.getByRole("region", { name: grade, exact: true });
    await expect(group.locator("[data-leave-grade]")).toHaveText(grade);
    await expect(group.locator("[data-leave-misc]")).toHaveText("Misc");
  }
  expect(await worksheet.evaluate((grid) => grid.scrollWidth - grid.clientWidth)).toBeLessThan(3);
  await expect(manager.getByRole("button", { name: /Jamie Park/ })).not.toContainText("AM");
  await list.click();
  await approve.click();
  await expect(manager.getByText("Decision saved.")).toBeVisible();
  await calendar.click();
  await choose(manager, "Show leave", "Annual leave only");
  await expect(manager.getByRole("button", { name: /Jamie Park/ })).toContainText("AM");
  await captureScreenshot(manager, testInfo, "approved-leave");
  const download = manager.waitForEvent("download");
  await manager.getByRole("button", { name: "Export Leave Calendar", exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("Approved-leave-2031-03-annual-only.xlsx");
  const parts = unzipSync(await readFile(await file.path()));
  expect(exportedCalendar(parts).boundaries).toEqual([[3, 5.5]]);
  await manager.getByRole("tab", { name: "Rules" }).click();
  await manager.getByLabel("Juniors per day").fill("4");
  await manager.getByLabel(/Monthly deadline/).fill("15");
  await captureScreenshot(manager, testInfo, "monthly-deadline");
  await manager.getByRole("button", { name: "Save rules" }).click();
  await expect(manager.getByText("Rules saved")).toBeVisible();
  expect(settings.dailyJunior).toBe(4);
  expect(settings.deadlineDay).toBe(15);
  await list.click();
  await choose(manager, "Request status", "All requests");
  await manager.getByRole("button", { name: "Enter leave" }).click();
  await choose(manager, "Doctor", "Jamie Park (DR-01)");
  await manager.getByRole("button", { name: "Submit for approval" }).click();
  await manager.getByRole("button", { name: "Decline", exact: true }).click();
  await manager.getByLabel("Reason for declining").fill("Check the date");
  await manager.getByRole("button", { name: "Confirm decline" }).click();
  await expect(manager.getByText("Decision / Check the date").first()).toBeVisible();
  for (const date of ["2031-03-14", "2031-03-15"]) {
    requests.push({
      id: date,
      doctorId: doctor.id,
      versions: [
        {
          start: date,
          end: date,
          type: "L6",
          startHalf: "FULL",
          endHalf: "FULL",
          notes: "",
          status: "approved",
          version: 1,
          submittedAt: "2031-02-01T04:00:00Z",
        },
      ],
    });
  }
  await manager.reload();
  await manager.getByRole("button", { name: "Unlock Edit", exact: true }).click();
  const friday = manager.getByRole("article").filter({ hasText: "Mar 14, 2031" });
  await friday.getByRole("button", { name: "Amend" }).click();
  await manager.getByText("Remove dates or cancel leave").click();
  await manager.getByRole("button", { name: "Remove all days" }).click();
  await manager.getByRole("button", { name: "Submit change" }).click();
  await expect(
    friday.getByText("Approved weekend leave loses its full Friday or Monday: Mar 15."),
  ).toBeVisible();
  const override = friday.getByRole("button", { name: "Approve despite warnings" });
  const approvalReason = friday.getByLabel("Reason for approving despite warnings");
  const confirmApproval = friday.getByRole("button", { name: "Confirm approval", exact: true });
  const back = friday.getByRole("button", { name: "Back to review", exact: true });
  await expect(friday.getByText(/0 d/)).toHaveCount(0);
  await expect(approvalReason).toHaveCount(0);
  await override.scrollIntoViewIfNeeded();
  await captureScreenshot(manager, testInfo, "leave-weekend-cancellation");
  await override.click();
  await expect(confirmApproval).toBeDisabled();
  await approvalReason.fill("Weekend exception confirmed");
  await back.click();
  await expect(override).toBeFocused();
  await friday.getByRole("button", { name: "Decline cancellation", exact: true }).click();
  await expect(friday.getByLabel("Reason for declining")).toHaveValue("");
  await expect(friday.getByRole("button", { name: "Confirm decline", exact: true })).toBeDisabled();
  await friday.getByLabel("Reason for declining").fill("Cancellation needs further cover");
  await back.click();
  await expect(approvalReason).toHaveCount(0);
  await override.click();
  await expect(approvalReason).toHaveValue("Weekend exception confirmed");
  await confirmApproval.click();
  await expect(friday.getByText("Decision / Weekend exception confirmed").first()).toBeVisible();
  await manager.close();
});

test("a stale rules editor keeps its draft and requires reloading the saved version", async ({
  page,
  browser,
}, testInfo) => {
  const second = await browser.newPage();
  const hold = deferred<void>();
  let readError = 0;
  let delay = true;
  let settings: LeaveSettings = {
    dailyJunior: 6,
    dailySenior: 6,
    totalDays: 60,
    limits: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`L${i + 1}`, 30])),
    holidays: [],
    majorHolidays: [],
  };
  const version = () => createHash("sha256").update(JSON.stringify(settings)).digest("hex");
  try {
    for (const actor of [page, second]) {
      await signIn(actor, "rules-manager");
      await actor.route("**/api/hospital/**", async (route) => {
        const action = new URL(route.request().url()).pathname.split("/").at(-1);
        const input = route.request().postDataJSON();
        if (action === "appStatus") return route.fallback();
        if (action === "permissions")
          return route.fulfill({
            json: { canReview: true, canProxy: true, leave: true, ward: false, directory: false },
          });
        if (action === "leave" && readError)
          return route.fulfill({ status: readError, json: { error: "Failed to read leave." } });
        if (action === "leave")
          return route.fulfill({
            json: {
              spaceId: "clinic",
              doctors: [],
              requests: [],
              settings,
              rulesVersion: version(),
              checks: {},
              proposalChecks: {},
              reviewTokens: {},
            },
          });
        if (action !== "settings") throw new Error("Unexpected action");
        if (input.rulesVersion !== version())
          return route.fulfill({
            status: 409,
            json: { error: "Rules changed in another session. Refresh them before saving." },
          });
        settings = input.settings;
        if (delay) {
          delay = false;
          await hold.promise;
        }
        return route.fulfill({ json: { ok: true } });
      });
      await openLeaveEditor(actor);
      await actor.getByRole("tab", { name: "Rules", exact: true }).click();
    }
    await second.getByLabel("Juniors per day").fill("3");
    await page.getByLabel("Seniors per day").fill("2");
    await page.getByLabel("Use approved leave in Ward Assignment from").fill("2030-04");
    await page.getByRole("button", { name: "Save rules", exact: true }).click();
    await expect(page.getByLabel("Seniors per day")).toBeDisabled();
    hold.resolve();
    await expect(page.getByText("Rules saved", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Seniors per day")).toHaveValue("2");
    await second.getByRole("button", { name: "Save rules", exact: true }).click();
    await expect(
      second
        .getByRole("alert")
        .filter({ hasText: /Rules changed/ })
        .last(),
    ).toBeVisible();
    await expect(second.getByLabel("Juniors per day")).toHaveValue("3");
    expect(settings.dailySenior).toBe(2);
    expect(settings.dailyJunior).toBe(6);
    await second.getByRole("button", { name: "Refresh saved values", exact: true }).click();
    await expect(second.getByLabel("Seniors per day")).toHaveValue("2");
    await expect(second.getByLabel("Use approved leave in Ward Assignment from")).toHaveValue(
      "2030-04",
    );
    await expect(second.getByLabel("Juniors per day")).toHaveValue("3");
    const save = second.getByRole("button", { name: "Save rules", exact: true });
    await save.click();
    await expect(second.getByText("Rules saved", { exact: true })).toBeVisible();
    expect([settings.dailySenior, settings.dailyJunior]).toEqual([2, 3]);
    expect(settings.wardLeaveFrom).toBe("2030-04");
    settings.dailySenior = 4;
    await refocus(second);
    await expect(second.getByLabel("Seniors per day")).toHaveValue("4");
    await expect(second.getByText("Rules saved", { exact: true })).toHaveCount(0);
    await second.getByLabel("Juniors per day").fill("5");
    await second.getByLabel("Seniors per day").fill("8");
    await second.getByText("Day limits by leave type").click();
    await second.locator('input[name="L6"]').fill("7.5");
    await second.getByText("Day limits by leave type").click();
    readError = 503;
    await refocus(second);
    const retry = second.getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(second.getByLabel("Juniors per day")).toHaveValue("5");
    settings.dailySenior = 9;
    settings.dailyJunior = 7;
    settings.limits.L5 = 12;
    settings.limits.L6 = 10;
    readError = 0;
    await retry.click();
    await expect(second.getByText("3 conflicts to resolve")).toBeVisible();
    await expect(second.locator('input[name="L6"]')).toHaveValue("7.5");
    await expect(second.locator('input[name="L5"]')).toHaveValue("12");
    await expect(save).toBeDisabled();
    await captureScreenshot(second, testInfo, "leave-rules-conflict");
    await second.getByRole("button", { name: "Use saved (9)" }).click();
    await expect(save).toBeDisabled();
    await second
      .getByRole("group", { name: "Resolve Juniors per day" })
      .getByRole("button", { name: "Keep mine" })
      .click();
    await expect(save).toBeDisabled();
    await second.getByRole("button", { name: "Go to conflict" }).click();
    await expect(second.locator('input[name="L6"]')).toBeFocused();
    await expect(second.locator('input[name="L6"]')).toBeInViewport();
    await captureScreenshot(second, testInfo, "leave-rules-limit");
    await second
      .getByRole("group", { name: /Resolve AL/ })
      .getByRole("button", { name: "Keep mine" })
      .click();
    await save.click();
    await expect(second.getByText("Rules saved", { exact: true })).toBeVisible();
    expect([
      settings.dailySenior,
      settings.dailyJunior,
      settings.limits.L5,
      settings.limits.L6,
    ]).toEqual([9, 5, 12, 7.5]);
    readError = 403;
    await refocus(second);
    await expect(retry).toBeVisible();
    await expect(second.getByLabel("Juniors per day")).toHaveCount(0);
  } finally {
    hold.resolve();
    await second.close();
  }
});

test("a secretary can enter leave with a minimal doctor list and no review history", async ({
  page,
}, testInfo) => {
  await signIn(page, "secretary");
  const writes: unknown[] = [];
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus") return route.fallback();
    if (action === "permissions")
      return route.fulfill({
        json: { canReview: false, canProxy: true, leave: true, ward: true, directory: false },
      });
    if (action === "proxyDoctors")
      return route.fulfill({
        json: { doctors: [{ id: "doctor", corpId: "D1", name: "Jamie Park" }] },
      });
    if (action !== "proxy") throw new Error("Secretary must not fetch leave history or rules");
    const input = route.request().postDataJSON();
    expect(input.operationId).toMatch(/^[a-f0-9-]{36}$/);
    expect(input.requestId).toBeUndefined();
    expect(input.doctorId).toBe("doctor");
    expect(input.corpId).toBe("D1");
    writes.push(input);
    return route.fulfill({ json: { ok: true } });
  });
  await openLeaveEditor(page);
  await choose(page, "Doctor", "Jamie Park (D1)");
  await page.getByLabel("From", { exact: true }).fill("2031-03-14");
  await choose(page, "Duration", "AM");
  await page.getByLabel("To", { exact: true }).fill("2031-03-15");
  await expect(page.getByRole("status")).toContainText("changed from AM to full day");
  await captureScreenshot(page, testInfo, "multi-day-period-change");
  await page.getByLabel("To", { exact: true }).fill("2031-03-14");
  await expect(page.getByRole("combobox", { name: "Duration", exact: true })).toContainText("AM");
  await captureScreenshot(page, testInfo, "secretary-proxy-entry");
  await page.getByRole("button", { name: "Submit for approval", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Leave submitted for approval");
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(writes).toHaveLength(1);
});

async function leaveManagerFixture(page: Page) {
  await signIn(page, "leave-ux-manager");
  await page.clock.setFixedTime(new Date("2031-03-01T02:00:00Z"));
  const doctor: HospitalDoctor = {
    id: "doctor",
    corpId: "D1",
    name: "Jamie Park",
    aliases: [],
    email: "",
    active: true,
    verified: true,
    employee: true,
    senior: false,
    position: "RS",
    specialty: "",
  };
  const request: LeaveRequest = {
    id: "leave",
    doctorId: doctor.id,
    versions: [
      {
        start: "2031-03-14",
        end: "2031-03-14",
        startHalf: "FULL",
        endHalf: "FULL",
        type: "L6",
        notes: "Original details",
        status: "pending",
        version: 1,
        submittedAt: "2031-02-01T00:00:00Z",
      },
    ],
  };
  const model = {
    doctor,
    request,
    issues: [] as string[],
    additionalRequests: [] as LeaveRequest[],
    beforeProxy: undefined as (() => Promise<unknown>) | undefined,
    canEdit: true,
    writes: [] as Record<string, unknown>[],
  };
  await page.route("**/api/hospital/**", async (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    const input = route.request().postDataJSON();
    if (action === "appStatus") return route.fallback();
    if (action === "permissions")
      return route.fulfill({
        json: {
          canReview: true,
          canProxy: true,
          leave: true,
          ward: false,
          directory: model.canEdit,
        },
      });
    if (action === "leave")
      return route.fulfill({
        json: {
          spaceId: "clinic",
          doctors: [doctor],
          requests: [request, ...model.additionalRequests].filter((row) =>
            row.versions.some((entry) => entry.start.startsWith(input.month)),
          ),
          settings: defaultLeaveSettings,
          rulesVersion: "c".repeat(64),
          checks: { leave: model.issues },
          proposalChecks: {},
          reviewTokens: { leave: "d".repeat(64) },
          canEdit: model.canEdit,
        },
      });
    if (action === "review") {
      model.writes.push(input);
      const current = request.versions.at(-1)!;
      current.status = input.decision;
      current.reason = input.reason;
      current.reviewedAt = "2031-03-01T03:00:00Z";
      return route.fulfill({ json: { ok: true } });
    }
    if (action === "proxy") {
      model.writes.push(input);
      await model.beforeProxy?.();
      request.versions.push({
        ...input.entry,
        version: request.versions.length + 1,
        status: "pending",
        submittedAt: "2031-03-01T04:00:00Z",
      });
      return route.fulfill({ json: { ok: true } });
    }
    throw new Error("Unexpected leave UX action");
  });
  return model;
}

async function openDoctorPortal(
  page: Page,
  model: Awaited<ReturnType<typeof leaveManagerFixture>>,
) {
  await page.route("**/api/hospital/doctorLogin", (route) =>
    route.fulfill({ json: { doctorId: model.doctor.id, mustChange: false } }),
  );
  await page.route("**/api/hospital/mine", (route) =>
    route.fulfill({ json: { doctor: model.doctor, requests: [model.request] } }),
  );
  await page.route("**/api/hospital/apply", (route) => {
    model.writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/leave/clinic");
  await doctorSignIn(page, model.doctor.corpId);
}

for (const width of [1440, 390]) {
  test(`doctor self-service shares compact review and draft-safe dialogs at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width < 400 ? 600 : 900 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const model = await leaveManagerFixture(page);
    const current = model.request.versions[0]!;
    Object.assign(current, { status: "approved", end: "2031-03-15", notes: "" });
    model.request.versions.push({
      ...current,
      end: "2031-03-16",
      status: "pending",
      version: 2,
    });
    await openDoctorPortal(page, model);
    const row = page.getByRole("article");
    const old = row.locator('[data-leave-period="current"]');
    const next = row.locator('[data-leave-period="request"]');
    await expect(old).toHaveClass(/text-destructive/);
    await expect(next).toHaveClass(/text-success/);
    await expect(old.locator("strong")).toHaveText("14–15");
    await expect(next.locator("strong")).toHaveText("14–16");
    await expect(row.getByText("Pending review", { exact: true })).toBeVisible();
    await expect(page.getByRole("tab")).toHaveText(["Leave", "Duty requests"]);
    await expect(page.getByRole("tab", { name: "Leave" })).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("button", { name: /^(Approve|Decline|Enter leave|Export|Rules)$/ }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await captureScreenshot(page, testInfo, `doctor-list-${width}px`);

    await row.getByRole("button", { name: "Amend", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Amend leave" });
    const amendmentNotes = edit.getByLabel("Notes", { exact: true });
    await expect(edit.getByRole("combobox", { name: "Doctor", exact: true })).toHaveCount(0);
    await amendmentNotes.fill("Unsaved amendment");
    await hitBackdrop(page);
    await expect(edit).toHaveCount(0);
    const resumeEdit = row.getByRole("button", { name: "Resume amendment" });
    await expect(resumeEdit).toBeFocused();
    expect(model.writes).toHaveLength(0);
    await resumeEdit.click();
    await expect(amendmentNotes).toHaveValue("Unsaved amendment");
    await edit.getByRole("button", { name: "Discard edits" }).click();
    await expect(amendmentNotes).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(edit).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Amend", exact: true })).toBeFocused();

    await page.getByRole("button", { name: "Apply for leave", exact: true }).click();
    const apply = page.getByRole("dialog", { name: "Apply for leave" });
    await captureScreenshot(page, testInfo, `doctor-application-${width}px`);
    await apply.getByLabel("Notes", { exact: true }).fill("Unsaved new application");
    await hitBackdrop(page);
    await expect(apply).toHaveCount(0);
    const resumeApply = page.getByRole("button", { name: "Resume application" });
    await expect(resumeApply).toBeFocused();
    expect(model.writes).toHaveLength(0);
    await resumeApply.click();
    await expect(apply.getByLabel("Notes", { exact: true })).toHaveValue("Unsaved new application");
    await apply.getByRole("button", { name: "Submit for approval" }).click();
    await expect(apply).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("Submitted for review.");
    expect(model.writes).toHaveLength(1);
    expect(model.writes[0]).toMatchObject({ entry: { notes: "Unsaved new application" } });
    expect(model.writes[0]).not.toHaveProperty("corpId");
    expect(model.writes[0]).not.toHaveProperty("requestId");
  });
}

for (const scenario of ["doctor date first", "doctor time first", "manager amendment"] as const) {
  test(`restoring the edited range preserves its last morning for ${scenario}`, async ({
    page,
  }, testInfo) => {
    const model = await leaveManagerFixture(page);
    const manager = scenario === "manager amendment";
    if (manager) await page.setViewportSize({ width: 1280, height: 900 });
    const start = "2031-03-15";
    const end = "2031-03-16";
    const from = page.getByLabel("From", { exact: true });
    const to = page.getByLabel("To", { exact: true });
    if (manager) {
      Object.assign(model.request.versions[0]!, { end, endHalf: "AM", status: "approved" });
      await openLeaveEditor(page);
      await page.getByRole("button", { name: "Amend", exact: true }).click();
    } else {
      await openDoctorPortal(page, model);
      await page.getByRole("button", { name: "Apply for leave" }).click();
      await from.fill("2031-03-14");
      await to.fill(end);
    }
    if (scenario === "doctor time first") await choose(page, "Last day", "AM");
    await from.fill(start);
    if (scenario === "doctor date first") await choose(page, "Last day", "AM");
    const lastDay = page.getByRole("combobox", { name: "Last day", exact: true });
    await expect(lastDay).toContainText("AM");
    await expect(page.getByText(/^1\.5 calendar days/)).toBeVisible();
    await to.fill(start);
    await expect(page.getByText(/^1 calendar day/)).toBeVisible();
    await to.fill(end);
    await expect(lastDay).toContainText("AM");
    await expect(page.getByText(/^1\.5 calendar days/)).toBeVisible();
    if (manager) await captureScreenshot(page, testInfo, "leave-current-range-restored");
    await page
      .getByRole("button", { name: manager ? "Submit change" : "Submit for approval" })
      .click();
    await expect(page.getByText("Submitted for review.")).toBeVisible();
    expect(model.writes).toHaveLength(1);
    expect(model.writes[0]?.requestId).toBe(manager ? model.request.id : undefined);
    expect(model.writes[0]?.entry).toMatchObject({ start, end, startHalf: "FULL", endHalf: "AM" });
  });
}

test("a doctor creating leave retains the last morning regardless of first-day edits", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  await openDoctorPortal(page, model);
  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });
  for (const toggle of [false, true]) {
    await page.getByRole("button", { name: "Apply for leave" }).click();
    await from.fill("2031-03-17");
    await to.fill("2031-03-18");
    await choose(page, "Last day", "AM");
    if (toggle) {
      await choose(page, "First day", "PM");
      await choose(page, "First day", "Full day");
    }
    await from.fill("2031-03-18");
    const duration = page.getByRole("combobox", { name: "Duration", exact: true });
    await expect(duration).toContainText("AM");
    await from.fill("2031-03-19");
    await expect(duration).toContainText("AM");
    await to.fill("2031-03-20");
    await to.fill("2031-03-19");
    await expect(duration).toContainText("AM");
    if (toggle) {
      await choose(page, "Duration", "PM");
      await to.fill("2031-03-20");
      await expect(page.getByRole("combobox", { name: "First day", exact: true })).toContainText(
        "PM",
      );
      await to.fill("2031-03-19");
      await expect(duration).toContainText("PM");
    }
    await expect(page.getByText(/0\.5 calendar days/)).toBeVisible();
    await captureScreenshot(
      page,
      testInfo,
      toggle ? "leave-explicit-afternoon" : "leave-moved-last-morning",
    );
    await page.getByRole("button", { name: "Submit for approval" }).click();
    await expect(page.getByText("Submitted for review.")).toBeVisible();
    const write = model.writes.at(-1)!;
    const part = toggle ? "PM" : "AM";
    expect(write.requestId).toBeUndefined();
    expect(write.entry).toMatchObject({
      start: "2031-03-19",
      end: "2031-03-19",
      startHalf: part,
      endHalf: part,
    });
  }
  expect(model.writes).toHaveLength(2);
});

for (const lastHalf of ["AM", "FULL"] as const) {
  test(`a manager keeping the last day submits its explicit ${lastHalf} selection`, async ({
    page,
  }) => {
    const model = await leaveManagerFixture(page);
    const initial = lastHalf === "AM" ? "PM" : "AM";
    Object.assign(model.request.versions[0]!, {
      startHalf: initial,
      endHalf: initial,
      status: "approved",
    });
    await openLeaveEditor(page);
    await page.getByRole("button", { name: "Amend", exact: true }).click();
    const from = page.getByLabel("From", { exact: true });
    const day = "2031-03-15";
    await page.getByLabel("To", { exact: true }).fill(day);
    await choose(page, "Last day", "AM");
    if (lastHalf === "FULL") await choose(page, "Last day", "Full day");
    await from.fill("");
    await from.fill(day);
    await expect(page.getByRole("combobox", { name: "Duration", exact: true })).toContainText(
      lastHalf === "FULL" ? "Full day" : "AM",
    );
    await page.getByRole("button", { name: "Submit change" }).click();
    await expect(page.getByText("Submitted for review.")).toBeVisible();
    expect(model.writes).toMatchObject([
      {
        requestId: model.request.id,
        expectedVersion: 1,
        entry: { start: day, end: day, startHalf: lastHalf, endHalf: lastHalf },
      },
    ]);
  });
}

test("a doctor moving a morning after previewing a range still submits half a day", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  const day = "2031-03-14";
  const original = { start: day, end: day, startHalf: "AM", endHalf: "AM" };
  Object.assign(model.request.versions[0]!, original, { status: "approved" });
  await openDoctorPortal(page, model);
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  const from = page.getByLabel("From", { exact: true });
  const to = page.getByLabel("To", { exact: true });
  await from.fill("2031-03-15");
  await to.fill("2031-03-16");
  await to.fill("2031-03-15");
  await from.fill(day);
  await expect(page.getByRole("combobox", { name: "Duration", exact: true })).toContainText("AM");
  await expect(page.getByText(/0\.5 calendar days/)).toBeVisible();
  await captureScreenshot(page, testInfo, "leave-morning-return");
  await page.getByRole("button", { name: "Submit change" }).click();
  await expect(page.getByText("Submitted for review.")).toBeVisible();
  expect(model.writes).toMatchObject([
    { requestId: model.request.id, expectedVersion: 1, entry: original },
  ]);
});

test("restoring dates keeps excluded days and both half days in a manager amendment", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  const original = {
    start: "2031-03-14",
    end: "2031-03-16",
    startHalf: "PM",
    endHalf: "AM",
    excludedDates: ["2031-03-15"],
  } as const;
  Object.assign(model.request.versions[0]!, original, { status: "approved" });
  await openLeaveEditor(page);
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  const to = page.getByLabel("To", { exact: true });
  await to.fill("");
  await expect(page.getByRole("button", { name: "Submit change" })).toBeDisabled();
  await to.fill(original.end);
  await expect(page.getByText(/Except 2031-03-15/)).toBeVisible();
  await expect(page.getByText(/1 calendar day\./)).toBeVisible();
  await captureScreenshot(page, testInfo, "leave-restored-range");
  await page.getByRole("button", { name: "Submit change" }).click();
  await expect(page.getByText("Submitted for review.")).toBeVisible();
  expect(model.writes[0]?.entry).toMatchObject(original);
});

test("approval and decline keep separate reasons and submit only the selected decision's draft", async ({
  page,
}) => {
  const model = await leaveManagerFixture(page);
  model.issues = ["2031-03-14 / Junior limit 0"];
  await openLeaveEditor(page);
  const approve = page.getByRole("button", { name: "Approve despite warnings" });
  const approvalReason = page.getByLabel("Reason for approving despite warnings");
  const decline = page.getByRole("button", { name: "Decline", exact: true });
  const back = page.getByRole("button", { name: "Back to review", exact: true });
  await expect(approvalReason).toHaveCount(0);
  await approve.click();
  await expect(approvalReason).toBeFocused();
  await expect(page.getByRole("button", { name: "Confirm approval" })).toBeDisabled();
  await approvalReason.fill("Coverage confirmed. Approve.");
  await back.click();
  await expect(approve).toBeFocused();
  await decline.click();
  await expect(page.getByLabel("Reason for declining")).toHaveValue("");
  const confirm = page.getByRole("button", { name: "Confirm decline", exact: true });
  await expect(confirm).toBeDisabled();
  await page.getByLabel("Reason for declining").fill("Need a different date.");
  await back.click();
  await expect(decline).toBeFocused();
  await expect(approvalReason).toHaveCount(0);
  await approve.click();
  await expect(approvalReason).toHaveValue("Coverage confirmed. Approve.");
  await back.click();
  await decline.click();
  await expect(page.getByLabel("Reason for declining")).toHaveValue("Need a different date.");
  await confirm.click();
  await expect(page.getByText("Decision / Need a different date.").first()).toBeVisible();
  expect(model.writes).toHaveLength(1);
  expect(model.writes[0]).toMatchObject({ decision: "declined", reason: "Need a different date." });
});

test("hard approval blocks explain the next action without soliciting an override reason", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  model.issues = ["Overlaps approved leave on 2031-03-14"];
  await openLeaveEditor(page);
  await expect(page.getByLabel("Reason for approving despite warnings")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Approve/ })).toBeDisabled();
  await expect(page.getByText(/Amend the dates or decline this request/)).toBeVisible();
  await expect(page.getByText("Mar 14: overlaps approved leave.")).toBeVisible();
  await captureScreenshot(page, testInfo, "leave-overlap-block");
  model.doctor.verified = false;
  model.canEdit = false;
  model.issues = ["Confirm doctor identity and active status"];
  await refocus(page);
  await expect(page.getByText(/Ask the Doctor Contact List maintainer/)).toBeVisible();
  await expect(page.getByText("Recommended for approval", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Reason for approving despite warnings")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Verify this doctor/ })).toHaveCount(0);
  model.canEdit = true;
  await refocus(page);
  await expect(page.getByRole("link", { name: /Verify this doctor/ })).toHaveAttribute(
    "href",
    "/app/doctor-directory",
  );
});

async function hitBackdrop(page: Page) {
  await page.mouse.click(4, 4);
}

test("an unsaved amendment survives tab and month changes and detects a newer request version", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  await openLeaveEditor(page);
  const person = page.getByRole("combobox", { name: "Find a doctor" });
  await person.fill("Jamie");
  await person.press("Escape");
  await choose(page, "Request status", "Pending");
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Amend leave", exact: true });
  const resume = page.getByRole("button", { name: "Resume amendment", exact: true });
  await editor.getByLabel("Notes", { exact: true }).fill("Draft details to retain");
  await hitBackdrop(page);
  await expect(editor).toHaveCount(0);
  await expect(resume).toBeFocused();
  await page.getByRole("tab", { name: "Calendar", exact: true }).click();
  await page.getByRole("tab", { name: "Requests", exact: true }).click();
  await resume.click();
  await expect(editor.getByLabel("Notes", { exact: true })).toHaveValue("Draft details to retain");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  const month = page.getByLabel("Month", { exact: true });
  await month.fill("2031-04");
  await expect(page.getByText("No matching requests this month.")).toBeVisible();
  await month.fill("2031-03");
  await expect(page.getByLabel("Find a doctor", { exact: true })).toHaveValue("Jamie");
  await expect(page.getByRole("combobox", { name: "Request status", exact: true })).toContainText(
    "Pending",
  );
  await page.getByRole("button", { name: "Resume amendment", exact: true }).click();
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("Draft details to retain");
  await page.getByRole("button", { name: "Back to requests", exact: true }).click();
  await expect(page.getByLabel("Find a doctor", { exact: true })).toHaveValue("Jamie");
  await page.getByRole("button", { name: "Resume amendment", exact: true }).click();
  model.request.versions.push({
    ...model.request.versions[0]!,
    version: 2,
    notes: "Updated in another window",
  });
  await refocus(page);
  await expect(page.getByRole("alert")).toContainText(
    "This request changed while you were editing",
  );
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("Draft details to retain");
  await expect(page.getByRole("button", { name: "Submit change", exact: true })).toBeDisabled();
  expect(model.writes).toHaveLength(0);
  await captureScreenshot(page, testInfo, "leave-draft-version-conflict");
  await page.getByRole("button", { name: "Discard edits", exact: true }).click();
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("Updated in another window");
  await page.getByLabel("Notes", { exact: true }).fill("Confirmed new version");
  await page.getByRole("button", { name: "Submit change", exact: true }).click();
  await expect(page.getByText("Submitted for review.", { exact: true })).toBeVisible();
  expect(model.writes[0]).toMatchObject({
    expectedVersion: 2,
    entry: { notes: "Confirmed new version" },
  });
});

test("pending leave amendment compares red old values to green new values without repeated headings", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const model = await leaveManagerFixture(page);
  const { request, writes } = model;
  model.doctor.position = "Associate Consultant";
  const existing = request.versions[0]!;
  Object.assign(existing, {
    status: "approved",
    start: "2026-12-05",
    end: "2026-12-06",
    notes: "",
    submittedAt: "2026-12-01T02:00:00Z",
  });
  request.versions.push({
    ...existing,
    status: "pending",
    version: 2,
    end: "2026-12-07",
    submittedAt: "2026-12-04T02:00:00Z",
  });
  await openLeaveEditor(page, "/leave-management");
  await page.getByLabel("Month", { exact: true }).fill("2026-12");
  const current = page.locator('[data-leave-period="current"]');
  const proposed = page.locator('[data-leave-period="request"]');
  await expect(current).toHaveClass(/text-destructive/);
  await expect(proposed).toHaveClass(/text-success/);
  await expect(current.getByText("Currently in effect")).toHaveClass(/sr-only/);
  await expect(proposed.getByText("Requested change")).toHaveClass(/sr-only/);
  const card = page.getByRole("article").filter({ has: proposed });
  const heading = card.getByRole("heading", { name: "Jamie Park", exact: true });
  const approveNormal = card.getByRole("button", { name: "Approve", exact: true });
  await expect(card.getByText("Pending review")).toHaveCount(0);
  await expect(heading).toHaveClass(/text-heading3.*font-semibold/);
  const grade = card.getByText("Associate Consultant", { exact: true });
  const corpId = card.getByText("D1", { exact: true });
  await expect(grade).toBeVisible();
  await expect(corpId).toBeVisible();
  const who = await Promise.all([heading.boundingBox(), grade.boundingBox(), corpId.boundingBox()]);
  expect(who[0]!.y).toBeLessThan(who[1]!.y);
  expect(who[1]!.y).toBeLessThan(who[2]!.y);
  expect(who[0]!.x).toBe(who[1]!.x);
  expect(who[1]!.x).toBe(who[2]!.x);
  await expect(current.locator("strong")).toHaveText(["5–6"]);
  await expect(current.locator("strong")).toHaveCSS("font-weight", "700");
  await expect(proposed.locator("strong")).toHaveText(["5–7"]);
  await expect(proposed.locator("strong")).toHaveCSS("font-weight", "700");
  await expect(card.getByText("AL (Annual Leave)", { exact: true })).toHaveCount(1);
  await expect(proposed.locator("xpath=preceding-sibling::*[1]")).toHaveClass(/lucide-arrow-right/);
  await expect(card.getByLabel("Reason for approving despite warnings")).toHaveCount(0);
  await expect(current.getByText("Dec 5–6, 2026", { exact: true })).toBeVisible();
  await expect(current.getByText("(2 days)", { exact: true })).toBeVisible();
  await expect(proposed.getByText("Dec 5–7, 2026", { exact: true })).toBeVisible();
  await expect(proposed.getByText("(3 days)", { exact: true })).toBeVisible();
  const columns = await Promise.all([
    heading.boundingBox(),
    current.boundingBox(),
    approveNormal.boundingBox(),
  ]);
  const [identity, dates, actions] = columns;
  expect(identity && dates && actions && identity.x < dates.x && dates.x < actions.x).toBe(true);
  await captureScreenshot(page, testInfo, "leave-current-and-pending-dates");

  await page.setViewportSize({ width: 390, height: 844 });
  const [mobileIdentity, mobileDates, mobileActions] = await Promise.all([
    heading.boundingBox(),
    current.boundingBox(),
    approveNormal.boundingBox(),
  ]);
  expect(
    mobileIdentity &&
      mobileDates &&
      mobileActions &&
      mobileIdentity.y < mobileDates.y &&
      mobileDates.y < mobileActions.y,
  ).toBe(true);
  await expect(proposed.getByText("Dec 5–7, 2026", { exact: true })).toBeVisible();
  await expect(proposed.getByText("(3 days)", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "leave-current-and-pending-mobile");
  const arrow = await proposed.locator("xpath=preceding-sibling::*[1]").boundingBox();
  const right = await proposed.boundingBox();
  expect(arrow && right && arrow.x < right.x && Math.abs(arrow.y - right.y) < 20).toBe(true);
  expect(right && right.x + right.width).toBeLessThanOrEqual(390);

  const last = request.versions[1]!;
  Object.assign(last, { start: "2026-11-08", end: "2026-11-09" });
  await refocus(page);
  await expect(current.locator("strong")).toHaveText(["Dec 5–6"]);
  await expect(proposed.locator("strong")).toHaveText(["Nov 8–9"]);
  await captureScreenshot(page, testInfo, "leave-both-months-and-days-emphasized");

  Object.assign(last, { start: "2026-11-30", end: "2026-12-02" });
  await refocus(page);
  await expect(proposed.getByText("Nov 30 – Dec 2, 2026", { exact: true })).toBeVisible();
  await expect(proposed.getByText("(3 days)", { exact: true })).toBeVisible();
  await expect(proposed.locator("strong")).toHaveText(["Nov 30 – Dec 2"]);
  await expect(current.locator("strong")).toHaveText(["Dec 5–6"]);

  Object.assign(last, { end: "2027-01-02", start: "2026-12-31", startHalf: "PM", endHalf: "AM" });
  await refocus(page);
  await expect(
    proposed.getByText("Dec 31, 2026 PM – Jan 2, 2027 AM", { exact: true }),
  ).toBeVisible();
  await expect(proposed.getByText("(2 days)", { exact: true })).toBeVisible();
  await expect(proposed.locator("strong")).toHaveText(["Dec 31", "PM", "Jan 2, 2027", "AM"]);
  expect(writes).toHaveLength(0);

  // The summary describes the actual rule scope. The count is further warnings, not people.
  model.issues = [
    "2026-12-31 / Senior Respiratory limit 3",
    "2027-01-02 / Senior limit 4",
    "Total limit exceeded (8 of 6 days)",
  ];
  await refocus(page);
  const warningDetails = card.locator("details").filter({ hasText: "senior Respiratory doctors" });
  const summary = warningDetails.locator("summary");
  await expect(summary).toContainText("Dec 31: leave limit for senior Respiratory doctors is 3.");
  await expect(summary).toContainText("2 more warnings");
  await expect(warningDetails.locator("li").last()).toBeHidden();
  await summary.click();
  await expect(warningDetails.locator("li")).toHaveText([
    "Jan 2, 2027: leave limit for senior doctors is 4.",
    "Monthly leave: 8 days (limit 6).",
  ]);
  await expect(warningDetails.locator("li").last()).toBeVisible();
  await summary.click();
  await expect(warningDetails.locator("li").first()).toBeHidden();
  const reason = card.getByLabel("Reason for approving despite warnings");
  await expect(reason).toHaveCount(0);
  await captureScreenshot(page, testInfo, "leave-comparison-collapsed-warning");
  await card.getByRole("button", { name: "Approve despite warnings" }).click();
  await expect(reason).toBeFocused();
  await expect(warningDetails.locator("li").last()).toBeVisible();
  const confirm = card.getByRole("button", { name: "Confirm approval" });
  await expect(confirm).toBeDisabled();
  expect(writes).toHaveLength(0);
  await captureScreenshot(page, testInfo, "leave-comparison-warning-confirmation");
  await page.setViewportSize({ width: 1440, height: 900 });
  const [warning, form] = await Promise.all([summary.boundingBox(), reason.boundingBox()]);
  expect(warning && form && warning.x < form.x && form.x + form.width < 1440).toBe(true);
  await captureScreenshot(page, testInfo, "leave-comparison-warning-confirmation-desktop");
  await reason.fill("Synthetic staffing cover confirmed.");
  await confirm.click();
  await expect(card.getByText("Approved", { exact: true })).toBeVisible();
  expect(writes).toEqual([
    {
      id: request.id,
      version: 2,
      decision: "approved",
      reason: "Synthetic staffing cover confirmed.",
      reviewToken: "d".repeat(64),
    },
  ]);
});

test("a new pending leave in management is green without an old value or arrow", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await leaveManagerFixture(page);
  await openLeaveEditor(page);
  const proposed = page.locator('[data-leave-period="request"]');
  const card = page.getByRole("article").filter({ has: proposed });
  await expect(proposed).toHaveClass(/text-success/);
  await expect(proposed.getByText("Mar 14, 2031", { exact: true })).toBeVisible();
  await expect(proposed.locator("strong")).toHaveCount(0);
  await expect(card.locator('[data-leave-period="current"], svg.lucide-arrow-right')).toHaveCount(
    0,
  );
  await expect(card.getByText("Pending review")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "new-leave-green");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(proposed.getByText("Mar 14, 2031", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "new-leave-green-mobile");
});

for (const width of [1440, 390]) {
  test(`Requests has one page scroll and a compact toolbar at ${width}px`, async ({
    page,
  }, testInfo) => {
    const height = 760;
    await page.setViewportSize({ width, height });
    const model = await leaveManagerFixture(page);
    model.doctor.name = "Synthetic Doctor With A Long Multi-Part Name To Test Wrapping";
    const entry = model.request.versions[0]!;
    for (let i = 0; i < 39; i++) {
      model.additionalRequests.push({
        id: `scroll-fixture-${i}`,
        doctorId: model.doctor.id,
        versions: [
          { ...entry, status: "approved" },
          { ...entry, version: 2, end: "2031-03-15", notes: `Synthetic request ${i + 1}` },
        ],
      });
    }
    await openLeaveEditor(page);
    const cards = page.getByRole("article");
    await expect(cards).toHaveCount(40);
    const last = cards.last();
    const state = () =>
      last.evaluate((card) => {
        const documentRoot = document.scrollingElement!;
        const root = card.closest("main")!;
        const nested: { tag: string; css: string; view: number; total: number; top: number }[] = [];
        for (let el = card.parentElement; el && el !== documentRoot; el = el.parentElement) {
          const overflow = getComputedStyle(el).overflowY;
          if (["auto", "scroll"].includes(overflow) && el.scrollHeight > el.clientHeight + 1) {
            nested.push({
              tag: el.tagName,
              css: el.className,
              view: el.clientHeight,
              total: el.scrollHeight,
              top: el.scrollTop,
            });
          }
        }
        return {
          nested,
          view: root.clientHeight,
          total: root.scrollHeight,
          top: root.scrollTop,
          documentHeight: documentRoot.scrollHeight,
          documentView: documentRoot.clientHeight,
          width: documentRoot.clientWidth,
          documentWidth: documentRoot.scrollWidth,
        };
      });
    const initial = await state();
    await testInfo.attach("scroll-geometry", {
      body: JSON.stringify(initial),
      contentType: "application/json",
    });
    expect(initial.nested.map(({ tag }) => tag)).toEqual(["MAIN"]);
    expect(initial.documentHeight).toBe(initial.documentView);
    expect(initial.total).toBeGreaterThan(initial.view * 2);
    expect(initial.documentWidth).toBe(initial.width);

    const status = await page.getByRole("combobox", { name: "Request status" }).boundingBox();
    const enter = await page
      .getByRole("button", { name: "Enter leave", exact: true })
      .boundingBox();
    if (!status || !enter) throw new Error("Expected both request toolbar controls");
    if (Math.abs(status.y - enter.y) < 2) {
      expect(enter.x - (status.x + status.width)).toBeGreaterThanOrEqual(0);
      expect(enter.x - (status.x + status.width)).toBeLessThanOrEqual(12);
    } else {
      expect(width).toBe(390);
      expect(enter.y).toBeGreaterThan(status.y);
      expect(enter.x).toBeLessThan(status.x);
    }
    await captureScreenshot(page, testInfo, `requests-toolbar-${width}`);

    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, 620);
    await expect.poll(async () => (await state()).top).toBeGreaterThan(0);
    await page.mouse.wheel(0, initial.total);
    await expect(
      last.getByRole("paragraph").filter({ hasText: /^Synthetic request 39$/ }),
    ).toBeInViewport();
    const bottom = await state();
    expect(bottom.nested.map(({ tag }) => tag)).toEqual(["MAIN"]);
    await expect
      .poll(async () => {
        const { total, view, top } = await state();
        return total - view - top;
      })
      .toBeLessThanOrEqual(2);
  });
}

test("a moved leave amendment remains readable and must be reconciled in its current month", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  await openLeaveEditor(page);
  const month = page.getByLabel("Month", { exact: true });
  const notes = page.getByLabel("Notes", { exact: true });
  const resume = page.getByRole("button", { name: "Resume amendment", exact: true });
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  await notes.fill("Confirm coverage with team");
  // The March endpoint stops returning this pending request after a colleague moves it.
  model.request.versions.splice(0, 1, {
    ...model.request.versions[0]!,
    version: 2,
    start: "2031-04-03",
    end: "2031-04-03",
    notes: "New April request",
  });
  await refocus(page);
  const original = page.locator("summary").filter({ hasText: "Unsaved amendment" });
  await original.click();
  const localNotes = page.getByText("Confirm coverage with team", { exact: true });
  await expect(localNotes).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("Original details", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Submit change" })).toHaveCount(0);
  await expect(resume).toHaveCount(0);
  await captureScreenshot(page, testInfo, "leave-draft-moved");
  await page.route(
    "**/api/hospital/leave",
    (route) => route.fulfill({ status: 403, json: { error: "Review access revoked" } }),
    { times: 1 },
  );
  await refocus(page);
  await expect(page.getByRole("alert")).toContainText("Review access revoked");
  await expect(localNotes).toHaveCount(0);
  await expect(original).toHaveCount(0);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(original).toBeVisible();
  await month.fill("2031-04");
  await resume.click();
  await expect(notes).toHaveValue("Confirm coverage with team");
  await expect(page.getByRole("alert")).toContainText("This request changed");
  await expect(page.getByRole("button", { name: "Submit change" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await month.fill("2031-03");
  await expect(original).toBeVisible();
  await month.fill("2031-04");
  await resume.click();
  await page.getByRole("button", { name: "Discard edits" }).click();
  await expect(notes).toHaveValue("New April request");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2031-04-03");
  await page.keyboard.press("Escape");
  await month.fill("2031-03");
  await expect(page.getByText("No matching requests this month.")).toBeVisible();
  await expect(original).toHaveCount(0);
  expect(model.writes).toHaveLength(0);
});

test("manager can filter and enter leave for the right doctor when names match", async ({
  page,
}, testInfo) => {
  await signIn(page, "reviewer");
  await page.clock.setFixedTime(new Date("2031-03-01T10:00:00Z"));
  const doctors = [
    { id: "a", corpId: "DR-A", name: "Mira Test", aliases: ["North Mira"] },
    { id: "b", corpId: "DR-B", name: "Mira Test", aliases: ["South Mira"] },
    { id: "c", corpId: "DR-C", name: "Retired Test", aliases: [], active: false },
  ].map((doctor) => ({ active: true, verified: true, position: "RS", ...doctor }));
  const requests = doctors.slice(0, 2).map((doctor, index) => ({
    id: doctor.id,
    doctorId: doctor.id,
    versions: [
      {
        version: 1,
        status: "approved",
        start: `2031-03-0${index + 4}`,
        end: `2031-03-0${index + 4}`,
        startHalf: "FULL",
        endHalf: "FULL",
        type: "L6",
        notes: "",
        submittedAt: "2031-02-01T04:00:00Z",
      },
    ],
  }));
  const submissions: string[] = [];
  await page.route("**/api/monitoring/config", (route) =>
    route.fulfill({ json: { enabled: false } }),
  );
  await page.route("**/api/hospital/permissions", (route) =>
    route.fulfill({ json: { canReview: true, canProxy: true, leave: true } }),
  );
  await page.route("**/api/hospital/leave", (route) =>
    route.fulfill({
      json: {
        spaceId: "clinic",
        canEdit: true,
        settings: defaultLeaveSettings,
        checks: {},
        proposalChecks: {},
        reviewTokens: {},
        doctors,
        requests,
        rulesVersion: "r1",
      },
    }),
  );
  await page.route("**/api/hospital/proxy", (route) => {
    submissions.push(route.request().postDataJSON().corpId);
    return route.fulfill({ json: { ok: true } });
  });
  await openLeaveEditor(page);
  const filter = page.getByRole("combobox", { name: "Find a doctor" });
  await filter.click();
  await expect(page.getByRole("option", { name: "Mira Test (DR-A)" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Mira Test (DR-B)" })).toBeVisible();
  await filter.fill("south dr-b");
  await expect(page.locator("article")).toHaveCount(1);
  await expect(page.locator("article")).toContainText("DR-B");
  await page.getByRole("option", { name: "Mira Test (DR-B)" }).click();
  await expect(filter).toHaveValue("Mira Test (DR-B)");
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear doctor" }).click();
  await expect(filter).toHaveValue("");
  await expect(page.getByRole("article")).toHaveCount(2);
  await filter.press("Escape");

  await page.getByRole("button", { name: "Enter leave", exact: true }).click();
  const picker = page.getByRole("combobox", { name: "Doctor", exact: true });
  await picker.click();
  await expect(page.getByRole("option")).toHaveCount(2);
  await captureScreenshot(page, testInfo, "leave-manager-doctor-choices");
  await picker.fill("DR-A");
  const submit = page.locator('form button[type="submit"]', { hasText: "Submit for approval" });
  await expect(submit).toBeDisabled();
  await picker.press("ArrowDown");
  await picker.press("Enter");
  await expect(picker).toHaveValue("Mira Test (DR-A)");
  await expect(submit).toBeEnabled();
  await picker.fill("dr-b");
  await expect(submit).toBeDisabled();
  await picker.press("ArrowDown");
  await picker.press("Enter");
  await expect(picker).toHaveValue("Mira Test (DR-B)");
  await submit.click();
  await expect(page.getByText("Submitted for review.")).toBeVisible();
  expect(submissions).toEqual(["DR-B"]);
});

test("one request accepts multiple supplementary reasons without changing its leave type", async ({
  page,
}) => {
  const model = await leaveManagerFixture(page);
  await openLeaveEditor(page);
  await page.getByRole("button", { name: "Enter leave", exact: true }).click();
  await choose(page, "Doctor", "Jamie Park (D1)");
  await expect(page.getByRole("combobox", { name: "Leave type", exact: true })).toContainText(
    "AL (Annual Leave)",
  );
  const reasons = page.getByRole("combobox", { name: "Additional reasons" });
  await reasons.click();
  await page.getByRole("option", { name: "AIM interim", exact: true }).click();
  await reasons.fill("Training review");
  await page.getByRole("option", { name: /Add.*Training review/ }).click();
  await expect(page.getByRole("button", { name: "Remove reason AIM interim" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove reason Training review" })).toBeVisible();
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByText("Submitted for review.")).toBeVisible();
  expect(model.writes).toHaveLength(1);
  expect(model.writes[0]).toMatchObject({
    corpId: "D1",
    entry: { type: "L6", additionalReasons: ["AIM interim", "Training review"] },
  });
});

test("calendar details edit dates and submit a confirmed cancellation without clearing approved leave", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  const approved = model.request.versions[0]!;
  approved.status = "approved";
  approved.additionalReasons = ["AIM interim"];
  const open = async () => {
    await page.getByRole("tab", { name: "Calendar" }).click();
    const calendar = page.getByRole("region", { name: "Approved leave calendar" });
    const person = calendar.getByRole("button", { name: /Jamie Park/ });
    await expect(person.locator("..").locator("[data-leave-annotation]")).toHaveText(
      "(AIM interim + AL)",
    );
    await captureScreenshot(page, testInfo, "leave-calendar-combined-reasons");
    await person.click();
    return page.getByRole("dialog", { name: "Jamie Park", exact: true });
  };
  await openLeaveEditor(page);
  const details = await open();
  await expect(details).toContainText("RS");
  await expect(details).toContainText("D1");
  await expect(details).toContainText("Mar 14, 2031");
  await expect(details).toContainText("AIM interim + AL");
  await expect(details).toContainText("Original details");
  await captureScreenshot(page, testInfo, "leave-details-management");
  await details.getByRole("button", { name: "Delete leave" }).click();
  const confirmation = page.getByRole("dialog", { name: "Delete this leave?" });
  await expect(confirmation).toContainText("Mar 14, 2031");
  await hitBackdrop(page);
  await expect(confirmation).toHaveCount(0);
  await expect(details).toBeVisible();
  expect(model.writes).toHaveLength(0);
  const editDates = details.getByRole("button", { name: "Edit dates" });
  await editDates.click();
  const editor = page.getByRole("dialog", { name: /Edit leave: Jamie Park/ });
  const notes = editor.getByLabel("Notes", { exact: true });
  await notes.fill("Unsaved calendar changes");
  await hitBackdrop(page);
  const discard = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await expect(discard).toBeVisible();
  // Only the top confirmation dismisses; neither the edit nor its unsaved text is discarded.
  await hitBackdrop(page);
  await expect(discard).toHaveCount(0);
  await expect(notes).toHaveValue("Unsaved calendar changes");
  await page.keyboard.press("Escape");
  await discard.getByRole("button", { name: "Discard changes" }).click();
  await expect(editor).toHaveCount(0);
  await expect(editDates).toBeFocused();
  expect(model.writes).toHaveLength(0);
  await editDates.click();
  await expect(notes).toHaveValue("Original details");
  await editor.getByLabel("From", { exact: true }).fill("2031-03-17");
  await editor.getByRole("button", { name: "Submit change" }).click();
  await expect(page.getByText("Change submitted for approval.")).toBeVisible();
  expect(model.writes).toHaveLength(1);
  expect(model.writes[0]).toMatchObject({
    expectedVersion: 1,
    requestId: "leave",
    entry: {
      start: "2031-03-17",
      end: "2031-03-17",
      type: "L6",
      additionalReasons: ["AIM interim"],
    },
  });
  await page.getByRole("tab", { name: "Requests" }).click();
  await expect(page.locator('[data-leave-period="current"]')).toContainText("Mar 14, 2031");
  await expect(page.getByRole("button", { name: "Amend", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.getByText("Decision saved.")).toBeVisible();
  await open();
  await details.getByRole("button", { name: "Delete leave" }).click();
  await expect(confirmation).toContainText("Mar 17, 2031");
  await confirmation.getByRole("button", { name: "Submit cancellation" }).click();
  await expect(page.getByText("Change submitted for approval.")).toBeVisible();
  expect(model.writes.at(-1)).toMatchObject({
    expectedVersion: 2,
    requestId: "leave",
    entry: { start: "2031-03-17", end: "2031-03-17", excludedDates: ["2031-03-17"] },
  });
  await page.getByRole("tab", { name: "Requests" }).click();
  await expect(page.locator('[data-leave-period="current"]')).toContainText("Mar 17, 2031");
  await expect(page.locator('[data-leave-period="request"]')).toContainText("Cancel leave");
});

test("new leave drafts stay in their own month", async ({ page }) => {
  const model = await leaveManagerFixture(page);
  await openLeaveEditor(page);
  const month = page.getByLabel("Month", { exact: true });
  const notes = page.getByLabel("Notes", { exact: true });
  const enter = page.getByRole("button", { name: "Enter leave", exact: true });
  const resume = page.getByRole("button", { name: "Resume new request", exact: true });
  await enter.click();
  await notes.fill("March only");
  await page.keyboard.press("Escape");
  await month.fill("2031-04");
  await enter.click();
  await expect(notes).toHaveValue("");
  await notes.fill("April only");
  await hitBackdrop(page);
  await month.fill("2031-03");
  await resume.click();
  await expect(notes).toHaveValue("March only");
  await hitBackdrop(page);
  await month.fill("2031-04");
  await resume.click();
  await expect(notes).toHaveValue("April only");
  expect(model.writes).toHaveLength(0);
});

test("a new leave dialog dismisses safely, returns focus, and cannot abandon a pending submit", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 490 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const model = await leaveManagerFixture(page);
  const gate = deferred<void>();
  model.beforeProxy = () => gate.promise;
  await openLeaveEditor(page);
  const open = page.getByRole("button", { name: "Enter leave", exact: true });
  const dialog = page.getByRole("dialog", { name: "Enter leave for a doctor" });
  const resume = page.getByRole("button", { name: "Resume new request", exact: true });
  try {
    await open.click();
    const picker = dialog.getByRole("combobox", { name: "Doctor", exact: true });
    await picker.fill("Jamie");
    await page.getByRole("option", { name: /Jamie Park/ }).click();
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true,
    );
    const notes = dialog.getByLabel("Notes", { exact: true });
    await notes.fill("Synthetic draft to keep");
    await notes.scrollIntoViewIfNeeded();
    const box = await notes.boundingBox();
    if (!box) throw new Error("Expected the notes field");
    await page.mouse.move(box.x + 20, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(4, 4, { steps: 6 });
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    await hitBackdrop(page);
    await expect(dialog).toHaveCount(0);
    await expect(resume).toBeFocused();
    expect(model.writes).toHaveLength(0);

    await resume.click();
    await expect(notes).toHaveValue("Synthetic draft to keep");
    await expect(picker).toHaveValue(/Jamie Park/);
    await captureScreenshot(page, testInfo, "new-leave-draft-dialog");
    const submit = dialog.getByRole("button", { name: "Submit for approval" });
    await submit.click();
    await expect(submit).toBeDisabled();
    await hitBackdrop(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect.poll(() => model.writes.length).toBe(1);
    gate.resolve();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("Submitted for review.");
    expect(model.writes).toHaveLength(1);
  } finally {
    gate.resolve();
  }
});

test("a clean import closes from its backdrop and a dirty import asks rather than discarding", async ({
  page,
}) => {
  await signIn(page, "synthetic-import");
  await page.goto("/app");
  async function openImport() {
    await page.getByTestId("create-menu-trigger").click();
    await page.getByTestId("bot-create-picker").getByTestId("create-import-agent").click();
    await expect(page.getByTestId("agent-import-dialog")).toBeVisible();
  }
  const panel = page.getByTestId("agent-import-dialog");
  await openImport();
  await hitBackdrop(page);
  await expect(panel).toHaveCount(0);
  await openImport();
  await panel.getByRole("button", { name: "Another assistant", exact: true }).click();
  const reply = panel.getByRole("textbox", { name: "Paste the reply" });
  await reply.fill("Synthetic draft");
  await hitBackdrop(page);
  const confirm = page.getByRole("alertdialog", { name: "Discard this import draft?" });
  await expect(confirm).toBeVisible();
  await hitBackdrop(page);
  await expect(confirm).toHaveCount(0);
  await expect(reply).toHaveValue("Synthetic draft");
  await hitBackdrop(page);
  await confirm.getByRole("button", { name: "Discard import", exact: true }).click();
  await expect(panel).toHaveCount(0);
});

async function verifyTimelineLabel(label: Locator, hasReason: boolean) {
  const name = label.locator("[data-leave-name]");
  const reason = label.locator("..").locator("[data-leave-annotation]");
  const line = label.locator("..").locator("[data-leave-line]");
  await expect(name).toBeVisible();
  await expect(line).toBeVisible();
  await expect(reason).toHaveCount(Number(hasReason));
  const nameBox = (await name.boundingBox())!;
  const lineBox = (await line.boundingBox())!;
  expect(nameBox.y + nameBox.height).toBeLessThan(lineBox.y);
  const center = lineBox.x + lineBox.width / 2;
  async function textCenter(text: Locator) {
    return text.evaluate((node) => {
      const range = node.ownerDocument.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      return box.x + box.width / 2;
    });
  }
  expect(Math.abs((await textCenter(name)) - center)).toBeLessThan(1.25);
  if (hasReason) {
    expect((await reason.boundingBox())!.y).toBeGreaterThan(lineBox.y + lineBox.height);
    expect(Math.abs((await textCenter(reason)) - center)).toBeLessThan(1.25);
  }
}

for (const label of ["Unlocked Leave Management", "Read-only Leave Management"] as const) {
  test(`${label} separates touching arrows but reuses a lane with a free half-day`, async ({
    page,
  }, testInfo) => {
    const manager = label === "Unlocked Leave Management";
    await signIn(page, "test-synthetic-calendar-lanes");
    await page.clock.setFixedTime(new Date("2031-11-07T12:00:00Z"));
    const doctors: HospitalDoctor[] = [
      "Li",
      "Park",
      "Shah",
      "Long Synthetic Edge Doctor",
      "Another Edge Doctor",
    ].map((name, i) => ({
      id: String(i),
      name,
      corpId: `D${i}`,
      senior: i < 3,
      active: true,
      position: i < 3 ? "CON" : "RS",
      verified: true,
      employee: true,
      aliases: [],
      email: "",
      specialty: "",
    }));
    const entries = (
      [
        {
          doctorId: "0",
          id: "a",
          start: "2031-11-03",
          end: "2031-11-06",
          startHalf: "FULL",
          endHalf: "FULL",
          type: "L6",
          additionalReasons: ["Placement training"],
        },
        {
          doctorId: "1",
          id: "b",
          start: "2031-11-07",
          end: "2031-11-11",
          startHalf: "FULL",
          endHalf: "FULL",
          type: "L6",
        },
        {
          doctorId: "2",
          id: "c",
          start: "2031-11-12",
          end: "2031-11-17",
          startHalf: "PM",
          endHalf: "FULL",
          type: "L6",
        },
        {
          doctorId: "3",
          id: "left-edge",
          start: "2031-11-01",
          end: "2031-11-01",
          startHalf: "AM",
          endHalf: "AM",
          type: "L6",
          additionalReasons: ["Placement training"],
        },
        {
          doctorId: "4",
          id: "right-edge",
          start: "2031-11-30",
          end: "2031-11-30",
          startHalf: "PM",
          endHalf: "PM",
          type: "L6",
        },
      ] satisfies (Pick<LeaveRequest, "doctorId" | "id"> &
        Omit<LeaveRequest["versions"][number], "status" | "submittedAt" | "version" | "notes">)[]
    ).map(({ id, doctorId, ...period }) => ({ id, doctorId, period }));
    const requests: LeaveRequest[] = entries.map(({ id, doctorId, period }) => ({
      id,
      doctorId,
      versions: [
        {
          ...period,
          notes: "",
          version: 1,
          status: "approved",
          submittedAt: "2031-11-01T00:00:00Z",
        },
      ],
    }));
    let reviewReads = 0;
    await page.route("**/api/hospital/**", (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1);
      if (action === "appStatus") return route.fallback();
      if (action === "permissions")
        return route.fulfill({
          json: { plannedLeave: true, canProxy: manager, canReview: manager },
        });
      if (action === "leave" && manager) {
        reviewReads++;
        return route.fulfill({
          json: {
            spaceId: "clinic",
            doctors,
            requests,
            settings: defaultLeaveSettings,
            rulesVersion: "c".repeat(64),
            checks: {},
            proposalChecks: {},
            reviewTokens: {},
            canEdit: true,
          },
        });
      }
      if (action === "plannedLeave")
        return route.fulfill({
          json: {
            spaceId: "clinic",
            doctors,
            entries: entries.map(
              ({ period: { additionalReasons: _reasons, ...period }, ...entry }) => ({
                ...entry,
                period,
              }),
            ),
          },
        });
      throw new Error(`Unexpected ${label} action: ${action}`);
    });
    await page.goto("/app/leave");
    const sheet = page.getByRole("region", { name: "Approved leave calendar" });
    await expect(sheet).toBeVisible();
    expect(reviewReads).toBe(0);
    if (manager) {
      await page.getByRole("button", { name: "Unlock Edit", exact: true }).click();
      await page.getByRole("tab", { name: "Calendar" }).click();
    }
    const first = sheet.getByRole("button", { name: /^Li \/ D0\b/ });
    const second = sheet.getByRole("button", { name: /^Park \/ D1\b/ });
    const third = sheet.getByRole("button", { name: /^Shah \/ D2\b/ });
    function track(button: Locator) {
      return button.locator("..").evaluate((node) => getComputedStyle(node).gridRowStart);
    }
    await verifyTimelineLabel(first, manager);
    await verifyTimelineLabel(second, false);
    await verifyTimelineLabel(third, false);
    expect(await track(first)).not.toBe(await track(second));
    expect(await track(first)).toBe(await track(third));
    const left = sheet.getByRole("button", { name: /^Long Synthetic Edge Doctor \/ D3\b/ });
    const right = sheet.getByRole("button", { name: /^Another Edge Doctor \/ D4\b/ });
    await verifyTimelineLabel(left, manager);
    await verifyTimelineLabel(right, false);
    for (const [label, date, offset] of [
      [left, "2031-11-01", 0.25],
      [right, "2031-11-30", 0.75],
    ] as const) {
      const line = label.locator("..").locator("[data-leave-line]");
      const cell = sheet.locator(`[data-leave-date="${date}"]`);
      const [arrowBox, dayBox] = await Promise.all([line.boundingBox(), cell.boundingBox()]);
      const arrowCenter = arrowBox!.x + arrowBox!.width / 2;
      expect(Math.abs(arrowCenter - (dayBox!.x + dayBox!.width * offset))).toBeLessThan(1.25);
    }
    await captureScreenshot(page, testInfo, "calendar-track-spacing");
  });
}

test("roster opens read-only Leave Management from Agents and exports only its approved scope", async ({
  page,
}, testInfo) => {
  await signIn(page, "roster");
  await page.clock.setFixedTime(new Date("2031-02-05T12:00:00Z"));
  await page.route("**/api/monitoring/config", (route) => route.fulfill({ json: {} }));
  const doctor = {
    id: "staff",
    name: '陳, "Jamie"',
    corpId: "D1",
    senior: false,
    active: true,
    position: "RS",
  };
  let annual = {
    type: "L6",
    start: "2031-02-10",
    end: "2031-02-12",
    startHalf: "PM",
    endHalf: "AM",
    excludedDates: ["2031-02-11"],
  };
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus") return route.fallback();
    if (action === "permissions")
      return route.fulfill({ json: { plannedLeave: true, canReview: false, canProxy: false } });
    if (action === "plannedLeave") {
      const { month } = route.request().postDataJSON();
      return route.fulfill({
        json: {
          spaceId: "clinic",
          doctors: month === "2031-02" ? [doctor] : [],
          holidays: month === "2031-02" ? ["2031-02-10"] : [],
          entries:
            month === "2031-02"
              ? [
                  { id: "approved", doctorId: "staff", period: annual },
                  {
                    id: "other",
                    doctorId: "staff",
                    period: {
                      ...annual,
                      type: "L3",
                      start: "2031-02-13",
                      end: "2031-02-13",
                      startHalf: "FULL",
                      endHalf: "FULL",
                      excludedDates: [],
                    },
                  },
                ]
              : [],
        },
      });
    }
    throw new Error("Roster view must not call the management API");
  });
  await page.goto("/app");
  const sidebar = page.getByTestId("bots-sidebar");
  await sidebar.getByRole("button", { name: "Leave Management", exact: true }).click();
  await expect(page).toHaveURL("/app/leave");
  await expect(sidebar).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock Edit", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Leave Management", exact: true })).toBeVisible();
  const calendar = page.getByRole("region", { name: "Approved leave calendar" });
  await expect(calendar.locator("[data-leave-grade]")).toHaveCount(2);
  await expect(calendar.locator("[data-leave-misc]")).toHaveCount(2);
  await expect(calendar.locator("[data-leave-date]")).toHaveCount(28);
  await expect(calendar.getByRole("button", { name: / \/ AL \/ / })).toHaveCount(2);
  await expect(calendar.locator("[data-leave-line]")).toHaveCount(3);
  await expect(calendar.locator("[data-leave-endpoint]")).toHaveCount(0);
  await expect(calendar.locator("[data-leave-arrow]")).toHaveCount(6);
  await expect(calendar.getByRole("button", { name: / \/ PatL \/ / })).toHaveCount(1);
  const category = calendar.getByRole("button", { name: / \/ PatL \/ / });
  await expect(category.locator("..").locator("[data-leave-annotation]")).toHaveText("(PatL)");
  await verifyTimelineLabel(category, true);
  await verifyTimelineLabel(calendar.getByRole("button", { name: / \/ AL \/ / }).first(), false);
  await calendar
    .getByRole("button", { name: / \/ AL \/ / })
    .first()
    .click();
  const rosterDetails = page.getByRole("dialog");
  await expect(rosterDetails).toContainText("Annual Leave");
  await expect(rosterDetails).not.toContainText("AIM interim");
  await expect(rosterDetails.getByRole("button", { name: /Edit dates|Delete leave/ })).toHaveCount(
    0,
  );
  await rosterDetails.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Enter leave|Amend|Approve|Decline/i }),
  ).toHaveCount(0);
  await captureScreenshot(page, testInfo, "planned-leave-roster");
  await wheelSheetZoom(page, calendar, calendar.locator("[data-leave-date]").nth(4));
  await choose(page, "Show leave", "Annual leave only");
  await expect(calendar.getByRole("button", { name: / \/ PatL \/ / })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export CSV", exact: true })).toHaveCount(0);
  const exportCalendar = page.getByRole("button", { name: "Export Leave Calendar", exact: true });
  const xlsx = page.waitForEvent("download");
  await exportCalendar.click();
  const workbook = await xlsx;
  expect(workbook.suggestedFilename()).toBe("Approved-leave-2031-02-annual-only.xlsx");
  const parts = unzipSync(await readFile(await workbook.path()));
  const exported = exportedCalendar(parts);
  expect(exported.boundaries).toEqual([
    [10.5, 11],
    [12, 12.5],
  ]);
  expect(exported.drawing).not.toContain("PatL");
  // An amendment approved since opening the calendar must be reviewed before download.
  annual = { ...annual, excludedDates: ["2031-02-10", "2031-02-11"] };
  const downloads: string[] = [];
  page.on("download", (file) => downloads.push(file.suggestedFilename()));
  await exportCalendar.click();
  await expect(page.getByRole("alert")).toContainText("Approved leave changed.");
  expect(downloads).toEqual([]);
  const refreshed = page.waitForEvent("download");
  await exportCalendar.click();
  const revisedParts = unzipSync(await readFile(await (await refreshed).path()));
  expect(exportedCalendar(revisedParts).boundaries).toEqual([[12, 12.5]]);
  await page.getByLabel("Month", { exact: true }).fill("2031-03");
  await expect(page.getByText("No approved leave matches this view.")).toBeVisible();
  await expect(exportCalendar).toBeDisabled();
  await page.goto("/app/planned-leave");
  await expect(page).toHaveURL("/app/leave");
  await expect(page.getByRole("heading", { name: "Leave Management" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Unlock Edit", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
});

test("an approver opens Leave Management locked from the sidebar and unlocks only its editor", async ({
  page,
}, testInfo) => {
  const model = await leaveManagerFixture(page);
  model.canEdit = false;
  const approved = model.request.versions[0]!;
  Object.assign(approved, { status: "approved", additionalReasons: ["Private reason"] });
  model.request.versions.push({
    ...approved,
    version: 2,
    end: "2031-03-15",
    status: "pending",
    notes: "Private proposed change",
  });
  await page.goto("/app");
  const sidebar = page.getByTestId("bots-sidebar");
  const entry = sidebar.getByRole("button", { name: "Leave Management", exact: true });
  await page.getByTestId("user-menu-trigger").click();
  await expect(page.getByRole("button", { name: "Artifacts", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Leave Management", exact: true })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await entry.click();
  await expect(page).toHaveURL("/app/leave");
  await expect(sidebar).toBeVisible();
  const unlock = page.getByRole("button", { name: "Unlock Edit", exact: true });
  const calendar = page.getByRole("region", { name: "Approved leave calendar" });
  const leave = calendar.getByRole("button", { name: /Jamie Park \/ D1 \/ AL/ });
  await expect(leave).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Enter leave", exact: true })).toHaveCount(0);
  await expect(calendar.locator("[data-leave-endpoint]")).toHaveCount(0);
  await expect(page.getByLabel("Month", { exact: true })).toBeVisible();
  await leave.click();
  const details = page.getByRole("dialog", { name: "Jamie Park" });
  await expect(details).toBeVisible();
  await expect(details).not.toContainText(
    /Private reason|Private proposed change|Original details/,
  );
  await expect(details.getByRole("button", { name: /Edit dates|Delete leave/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await captureScreenshot(page, testInfo, "leave-management-locked");
  await unlock.click();
  await expect(page.getByRole("tab", { name: "Requests" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Enter leave", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Rules" }).click();
  await expect(page.getByRole("button", { name: "Save rules" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/app");
  await page.goForward();
  await expect(page).toHaveURL("/app/leave");
  await expect(unlock).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(model.writes).toHaveLength(0);
});

test("old Leave Management links return to the Bot workspace after sign-in", async ({
  page,
}, testInfo) => {
  const person = {
    id: "fixture-reviewer",
    name: "Synthetic reviewer",
    email: "reviewer@example.test",
    emailVerified: true,
  };
  let loggedIn = false;
  const navigation: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigation.push(new URL(frame.url()).pathname);
  });
  await signIn(page, person.id);
  await page.route("**/api/auth/get-session**", (route) =>
    loggedIn ? route.fallback() : route.fulfill({ json: null }),
  );
  await page.route("**/api/auth/capabilities", (route) =>
    route.fulfill({
      json: {
        passwordAuth: true,
        passwordReset: false,
        registrationEnabled: false,
        providers: [],
        sso: null,
        resetUrl: null,
      },
    }),
  );
  await page.route("**/api/auth/sign-in/email", (route) => {
    expect(route.request().postDataJSON().email).toBe(person.email);
    loggedIn = true;
    return route.fulfill({ json: { token: "fixture-account-session", user: person } });
  });
  await page.route("**/api/auth/sign-out", (route) => {
    expect(loggedIn).toBe(true);
    loggedIn = false;
    return route.fulfill({ json: { success: true } });
  });
  await page.route("**/api/hospital/permissions", (route) =>
    route.fulfill({ json: { canReview: true, canProxy: true, leave: true } }),
  );
  await page.route("**/api/hospital/leave", (route) =>
    route.fulfill({
      json: {
        spaceId: "clinic",
        canEdit: true,
        doctors: [],
        requests: [],
        settings: defaultLeaveSettings,
        checks: {},
        proposalChecks: {},
        reviewTokens: {},
        rulesVersion: "fixture",
      },
    }),
  );
  await page.goto("/leave-management");
  await expect(page).toHaveURL("/sign-in?next=%2Fapp%2Fleave");
  await page.getByLabel("Email", { exact: true }).fill(person.email);
  await page.getByLabel("Password", { exact: true }).fill("synthetic-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL("/app/leave");
  await expect(page.getByRole("heading", { name: "Leave Management" })).toBeVisible();
  await expect(page.getByTestId("bots-sidebar")).toBeVisible();
  await captureScreenshot(page, testInfo, "leave-management-after-sign-in");
  await page.getByTestId("user-menu-trigger").click();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page).toHaveURL("/sign-in");
  await expect(page.getByRole("heading", { name: "Sign in to Rakazo" })).toBeVisible();
  expect(navigation).not.toContain("/app");
});

test("a mobile pinch enlarges the leave sheet without magnifying the page", async ({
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
    const model = await leaveManagerFixture(page);
    model.request.versions[0]!.status = "approved";
    await openLeaveEditor(page);
    await page.getByRole("tab", { name: "Calendar" }).click();
    const sheet = page.getByRole("region", { name: "Approved leave calendar" });
    const date = sheet.locator("[data-leave-date]").nth(4);
    await expect(date).toBeVisible();
    const frozenGrade = sheet.locator("[data-leave-grade]").first();
    await pinchSheetZoom(page, sheet, date);
    const before = await frozenGrade.boundingBox();
    await swipeSheetLeft(page, sheet);
    const after = await frozenGrade.boundingBox();
    expect(before && after && Math.abs(before.x - after.x) < 2).toBe(true);
    await expect(sheet.locator("[data-leave-sheet-header]")).toHaveCSS("position", "sticky");
    await captureScreenshot(page, testInfo, "leave-sheet-mobile-zoom");
  } finally {
    await context.close();
  }
});

async function moveEndpoint(page: Page, handle: Locator, columns: number, date: Locator) {
  const arrow = await handle.locator("[data-leave-arrow]").boundingBox();
  const column = await date.boundingBox();
  if (!arrow || !column) throw new Error("Endpoint or date not visible");
  const x = arrow.x + arrow.width / 2;
  const y = arrow.y + arrow.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + columns * column.width, y, { steps: 6 });
  await page.mouse.up();
}

test("manager drags real endpoints in half days, confirms a pending amendment, and never saves a cancellation", async ({
  page,
}, testInfo) => {
  // The browser is the real local UI. No non-local resources or user records are used here.
  await page
    .context()
    .route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1"
        ? route.continue()
        : route.abort("blockedbyclient"),
    );
  await signIn(page, "approver");
  await page.clock.setFixedTime(new Date("2031-05-03T09:00:00Z"));
  await page.route("**/api/monitoring/config", (route) => route.fulfill({ json: {} }));
  const doctor: HospitalDoctor = {
    id: "fixture-a",
    name: "Demo Ada",
    corpId: "D-1",
    senior: false,
    position: "RS",
    aliases: [],
    verified: true,
    active: true,
    employee: true,
    email: "",
    specialty: "",
  };
  const morning: LeaveEntry = {
    type: "L6",
    start: "2031-05-08",
    end: "2031-05-08",
    startHalf: "AM",
    endHalf: "AM",
    notes: "Synthetic note",
  };
  const requests: LeaveRequest[] = [
    {
      id: "approved",
      doctorId: doctor.id,
      versions: [
        { ...morning, version: 1, status: "approved", submittedAt: "2031-04-03T00:00:00Z" },
      ],
    },
    {
      id: "cross-month",
      doctorId: doctor.id,
      versions: [
        {
          ...morning,
          start: "2031-04-30",
          end: "2031-05-02",
          startHalf: "PM",
          endHalf: "FULL",
          version: 1,
          status: "approved",
          submittedAt: "2031-04-01T00:00:00Z",
        },
      ],
    },
  ];
  const changes: unknown[] = [];
  await page.route("**/api/hospital/**", (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    if (action === "appStatus") return route.fallback();
    if (action === "permissions")
      return route.fulfill({ json: { canReview: true, canProxy: true } });
    if (action === "leave")
      return route.fulfill({
        json: {
          spaceId: "clinic",
          doctors: [doctor],
          requests,
          canEdit: false,
          duplicateCount: 0,
          settings: { ...defaultLeaveSettings, holidays: ["2031-05-13"] },
          rulesVersion: "a".repeat(64),
          checks: {},
          proposalChecks: {},
          reviewTokens: {},
        },
      });
    if (action === "proxy") {
      const input = route.request().postDataJSON();
      changes.push(input);
      requests[0]!.versions.push({
        ...input.entry,
        status: "pending",
        version: 2,
        submittedAt: "2031-05-03T12:00:00Z",
      });
      return route.fulfill({ json: { ok: true } });
    }
    throw new Error("Unexpected hospital operation");
  });
  await openLeaveEditor(page);
  await page.getByRole("tab", { name: "Calendar" }).click();
  const calendar = page.getByRole("region", { name: "Approved leave calendar" });
  await expect(calendar.locator('[data-leave-date="2031-05-13"]')).toHaveAttribute(
    "title",
    "Holiday",
  );
  await expect(calendar.locator('[data-leave-date="2031-05-14"]')).not.toHaveAttribute(
    "data-leave-holiday",
  );
  const label = calendar.getByRole("button", { name: /Demo Ada.*May 8, 2031 AM/ });
  const half = calendar.locator("[data-leave-line]").filter({
    has: page.getByRole("button", { name: "Drag start", exact: true }),
  });
  const start = half.getByRole("button", { name: "Drag start" });
  const end = half.getByRole("button", { name: "Drag end" });
  const day = calendar.locator('[data-leave-date="2031-05-08"]');
  await expect(half.locator("[data-leave-arrow]")).toHaveCount(2);
  const cross = calendar
    .locator("[data-leave-line]")
    .filter({
      has: page.locator('[data-leave-arrow="end"]'),
    })
    .first();
  await expect(cross.locator('[data-leave-arrow="start"]')).toHaveCount(0);
  await label.click();
  const details = page.getByRole("dialog", { name: "Demo Ada" });
  await expect(details).toContainText("May 8, 2031 AM");
  await details.getByRole("button", { name: "Close" }).click();
  await expect(label).toBeFocused();
  await wheelSheetZoom(page, calendar, day);
  await start.evaluate((button) => button.scrollIntoView({ block: "nearest", inline: "nearest" }));
  await moveEndpoint(page, start, -1, day);
  const dialog = page.getByRole("dialog", { name: "Change leave dates?" });
  await expect(dialog.locator('[data-leave-amendment="current"]')).toContainText("May 8, 2031 AM");
  await expect(dialog.locator('[data-leave-amendment="proposed"]')).toContainText(
    "May 7 – 8 AM, 2031",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(changes).toEqual([]);
  await moveEndpoint(page, end, 0, day);
  await expect(dialog).toHaveCount(0);
  expect(changes).toEqual([]);
  await moveEndpoint(page, end, 0.5, day);
  await expect(dialog.locator('[data-leave-amendment="current"]')).toContainText("May 8, 2031 AM");
  await expect(dialog.locator('[data-leave-amendment="proposed"]')).toHaveText(
    "AL (Annual Leave) / May 8, 2031 (Full day)",
  );
  await captureScreenshot(page, testInfo, "leave-amendment-date-confirmation");
  await dialog.getByRole("button", { name: "Submit change" }).click();
  await expect(page.getByRole("status")).toContainText("Change submitted for approval.");
  expect(changes).toEqual([
    {
      doctorId: doctor.id,
      corpId: "D-1",
      requestId: "approved",
      expectedVersion: 1,
      operationId: expect.any(String),
      entry: { ...morning, startHalf: "FULL", endHalf: "FULL" },
    },
  ]);
  await expect(label).toContainText("AM");
  await expect(calendar.getByRole("button", { name: "Drag start" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Requests" }).click();
  await expect(page.locator('[data-leave-period="current"]')).toHaveClass(/text-destructive/);
  await expect(
    page
      .getByRole("article")
      .filter({ has: page.locator('[data-leave-period="current"]') })
      .locator('[data-leave-period="request"]'),
  ).toHaveClass(/text-success/);
});
