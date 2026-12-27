import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { CallRequestInput, CallRequestRow } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

const old: CallRequestRow = {
  id: "request-1",
  corpId: "CHAN-01",
  name: "Doctor Chan",
  date: "2026-12-03",
  kind: "no_call",
  submittedAt: "2026-11-29T07:00:00.000Z",
};
const portalUsername = "Fixture clinic";
const portalPassword = "Fixture-long-password";

async function signInToPortal(page: Page, password = portalPassword) {
  await page.getByLabel("Username", { exact: true }).fill(portalUsername);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function confirmGuest(page: Page, corpId: string, name: string) {
  await page.getByLabel("Corp ID", { exact: true }).fill(corpId);
  await page.getByLabel("Email", { exact: true }).fill("guest@example.test");
  await page.getByRole("checkbox", { name: `I am ${name}` }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Duty requests" })).toBeVisible();
}

test("a new guest must wait for a manager before opening Duty or Leave", async ({ page }) => {
  await page.route("**/api/call-requests/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/sign-in")) return route.fulfill({ json: { sessionToken: "new-session" } });
    expect(request.headers().authorization).toBe("Bearer new-session");
    if (path.endsWith("/sign-out")) return route.fulfill({ json: { ok: true } });
    if (path.endsWith("/doctor")) return route.fulfill({ json: { state: "missing" } });
    if (path.endsWith("/register")) {
      expect(request.postDataJSON()).toEqual({
        corpId: "NEW-1",
        email: "new@example.test",
        confirmedName: "New Doctor",
      });
      return route.fulfill({ json: { state: "unverified", corpId: "NEW-1", name: "New Doctor" } });
    }
    throw new Error("Unexpected guest request");
  });
  await page.goto("/duty-requests/new");
  await signInToPortal(page);
  await page.getByLabel("Corp ID").fill("new-1");
  await page.getByLabel("Email").fill("new@example.test");
  await expect(page.getByText(/Corp ID not found/)).toBeVisible();
  await page.getByLabel("Full name").fill("New Doctor");
  const confirm = page.getByRole("checkbox", { name: /I am New Doctor.*NEW-1.*new@example.test/ });
  await confirm.check();
  await page.getByLabel("Email").fill("changed@example.test");
  await expect(page.getByRole("button", { name: "Register", exact: true })).toBeDisabled();
  await page.getByLabel("Email").fill("new@example.test");
  await expect(confirm).not.toBeChecked();
  await confirm.check();
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Awaiting manager verification");
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(page.getByLabel("Corp ID")).toHaveCount(0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
});

test("a doctor switched to personal access during guest registration gets the updated sign-in link", async ({
  page,
}) => {
  let personal = false;
  await page.route("**/api/call-requests/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/sign-in")) return route.fulfill({ json: { sessionToken: "new-session" } });
    if (path.endsWith("/doctor"))
      return route.fulfill({
        json: personal ? { state: "personal" } : { state: "registered", name: "Doctor Lee" },
      });
    if (path.endsWith("/register")) {
      personal = true;
      return route.fulfill({
        status: 403,
        json: { code: "profile_changed", error: "Use your personal account." },
      });
    }
    if (path.endsWith("/sign-out")) return route.fulfill({ json: { ok: true } });
    expect(path).toBe("/api/call-requests/clinic");
    return route.fulfill({ json: { spaceId: "space-123", requests: [] } });
  });
  await page.goto("/duty-requests/clinic");
  await signInToPortal(page);
  await page.getByLabel("Corp ID", { exact: true }).fill("LEE-01");
  await page.getByLabel("Email", { exact: true }).fill("guest@example.test");
  await page.getByRole("checkbox", { name: "I am Doctor Lee" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByRole("link", { name: /personal doctor account/ })).toHaveAttribute(
    "href",
    "/leave/space-123",
  );
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
});

test("doctor access requires sign-in and keeps only this page's requests withdrawable", async ({
  page,
  context,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let current: CallRequestRow[] = [old];
  let authRequests = 0;
  let portalReads = 0;
  const withdrawalToken = "f".repeat(64);
  const sessionToken = "fixture-call-portal-session";
  const submitTime = "2026-11-30T07:00:00.000Z";
  await context.route("**/api/auth/**", (route) => {
    authRequests++;
    return route.fulfill({ status: 503, json: { error: "Auth offline" } });
  });
  await context.route("**/api/call-requests/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/call-requests/clinic/sign-in" && request.method() === "POST") {
      const input = request.postDataJSON() as { username: string; password: string };
      if (input.username !== portalUsername || input.password !== portalPassword)
        return route.fulfill({ status: 401, json: { error: "Incorrect credentials" } });
      return route.fulfill({ json: { sessionToken } });
    }
    if (request.headers().authorization !== `Bearer ${sessionToken}`) {
      return route.fulfill({ status: 401, json: { error: "Doctor sign-in required" } });
    }
    if (path.endsWith("/sign-out")) return route.fulfill({ json: { ok: true } });
    if (path === "/api/call-requests/clinic" && request.method() === "GET") {
      portalReads++;
      return route.fulfill({
        json: {
          spaceId: "clinic",
          requests: current.map(({ name, submittedAt }) => ({ name, submittedAt })),
        },
      });
    }
    if (path === "/api/call-requests/clinic/doctor") {
      const { corpId } = request.postDataJSON();
      return route.fulfill({
        json:
          corpId === "LEE-01"
            ? { state: "registered", name: "Doctor Lee" }
            : corpId === "STAFF-01"
              ? { state: "personal" }
              : { state: "missing" },
      });
    }
    if (path === "/api/call-requests/clinic/register") {
      expect(request.postDataJSON()).toEqual({
        corpId: "LEE-01",
        email: "guest@example.test",
        confirmedName: "Doctor Lee",
      });
      return route.fulfill({ json: { state: "registered", corpId: "LEE-01", name: "Doctor Lee" } });
    }
    if (path === "/api/call-requests/clinic/leave") {
      return route.fulfill({
        json: {
          doctor: {
            id: "guest",
            corpId: "LEE-01",
            name: "Doctor Lee",
            active: true,
            verified: true,
          },
          requests: [],
        },
      });
    }
    if (path === "/api/call-requests/clinic/requests" && request.method() === "POST") {
      const input = request.postDataJSON() as CallRequestInput;
      expect(Object.keys(input).sort()).toEqual([
        "confirmedName",
        "corpId",
        "date",
        "kind",
        "operationId",
      ]);
      if (input.corpId !== "LEE-01")
        return route.fulfill({ status: 404, json: { error: "Unknown Corp ID" } });
      const created = {
        ...input,
        name: "Doctor Lee",
        id: `request-${current.length + 1}`,
        submittedAt: submitTime,
      };
      current = [created, ...current];
      const { id, name, date, kind, submittedAt } = created;
      return route.fulfill({
        json: { request: { id, name, date, kind, submittedAt }, withdrawalToken },
      });
    }
    if (
      path === "/api/call-requests/clinic/requests/request-3/delete" &&
      request.method() === "POST"
    ) {
      expect(request.postDataJSON()).toEqual({ withdrawalToken });
      current = current.filter(({ id }) => id !== "request-3");
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404, json: { error: "Unknown route" } });
  });

  await page.addInitScript(() => localStorage.setItem("rakazo.uiLocale", "zh-CN"));
  await page.goto("/duty-requests/clinic");
  await expect(page).toHaveURL("/duty-requests/clinic");
  await expect(page).toHaveTitle("Duty requests and leave");
  await expect(
    page.getByRole("heading", { name: "Duty requests and leave", exact: true }),
  ).toBeVisible();
  const log = page.getByRole("region", { name: "Shared submission log" });
  await expect(log).toHaveCount(0);
  expect(portalReads).toBe(0);
  await page.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "繁體中文" }).click();
  await expect(page.getByRole("button", { name: "登入", exact: true })).toBeVisible();
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "简体中文" }).click();
  await expect(page.getByRole("button", { name: "登录", exact: true })).toBeVisible();
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "English" }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "call-request-sign-in");
  await signInToPortal(page, "wrong-password");
  await expect(page.getByRole("alert")).toContainText("Incorrect username or password.");
  expect(portalReads).toBe(0);
  await signInToPortal(page);
  await expect(page.getByLabel("Corp ID")).toBeEnabled();
  await expect(page.getByText("Doctor Chan")).toHaveCount(0);
  await page.getByLabel("Corp ID").fill("STAFF-01");
  await expect(
    page.getByRole("link", { name: "Sign in with your personal doctor account" }),
  ).toHaveAttribute("href", "/leave/clinic");
  await expect(page.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await confirmGuest(page, "LEE-01", "Doctor Lee");
  for (const [locale, label] of [
    ["繁體中文", "請假"],
    ["简体中文", "请假"],
    ["English", "Leave"],
  ] as const) {
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: locale, exact: true }).click();
    await expect(page.getByRole("tab", { name: label, exact: true })).toBeVisible();
  }
  await expect(page.getByLabel("Corp ID")).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  const fields = ["Target date", "Request category"].map((name) =>
    page.getByLabel(name, { exact: true }),
  );
  const submit = page.getByRole("button", { name: "Submit request" });
  const row = await Promise.all([...fields, submit].map((control) => control.boundingBox()));
  const centerY = row.map((box) => (box ? box.y + box.height / 2 : 0));
  expect(centerY.every((y) => y > 0 && Math.abs(y - centerY[0]!) < 8)).toBe(true);
  await expect(page.getByRole("tabpanel")).toContainText("Up to 5 requests per month.");
  await captureScreenshot(page, testInfo, "call-request-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  const category = page.getByLabel("Request category");
  await page.getByLabel("Target date").fill("2026-12-21");
  await category.click();
  for (const label of ["No duty", "No call", "No round", "Prefer call", "Prefer round"]) {
    await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
  }
  await expect(page.getByRole("option", { name: "Leave", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: "Prefer round", exact: true }).click();
  await expect(submit).toBeEnabled();
  await page.getByRole("button", { name: "Submit request" }).click();
  const personal = page.getByRole("region", { name: "Just submitted" });
  const latest = personal.getByRole("listitem").first();
  await expect(log).toHaveCount(0);
  await expect(latest.getByText("Doctor Lee")).toBeVisible();
  await expect(latest.getByText("2026-12-21")).toBeVisible();
  await expect(latest.getByText("Prefer round")).toBeVisible();

  await expect(latest.getByRole("button", { name: "Withdraw" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "call-request-public");

  const secondTab = await context.newPage();
  await secondTab.goto("/duty-requests/clinic");
  const secondLog = secondTab.getByRole("region", { name: "Shared submission log" });
  await expect(secondLog).toHaveCount(0);
  await signInToPortal(secondTab);
  await expect(secondTab.getByLabel("Corp ID")).toBeEnabled();
  await expect(secondTab.getByText("Doctor Lee")).toHaveCount(0);
  await expect(secondTab.getByText("2026-12-21")).toHaveCount(0);
  await expect(secondTab.getByText("Prefer round")).toHaveCount(0);
  await expect(secondTab.getByRole("button", { name: "Withdraw" })).toHaveCount(0);
  const persisted = await page.evaluate(() =>
    JSON.stringify([...Object.values(localStorage), ...Object.values(sessionStorage)]),
  );
  expect(persisted).not.toContain(withdrawalToken);
  expect(persisted).not.toContain(sessionToken);
  expect(persisted).not.toContain(portalPassword);
  expect(persisted).not.toContain("2026-12-21");
  expect(persisted).not.toContain("LEE-01");
  expect(persisted).not.toContain("guest@example.test");
  await secondTab.close();

  await page.getByLabel("Target date").fill("2026-12-27");
  await category.click();
  await page.getByRole("option", { name: "No duty", exact: true }).click();
  await page.getByRole("tab", { name: "Leave" }).click();
  await expect(page.getByRole("tab", { name: "Leave" })).toHaveAttribute("aria-selected", "true");
  await expect(submit).not.toBeVisible();
  await page.getByRole("tab", { name: "Duty requests" }).click();
  await expect(latest.getByRole("button", { name: "Withdraw" })).toBeEnabled();
  await expect(page.getByLabel("Target date")).toHaveValue("2026-12-27");
  await expect(category).toContainText("No duty");
  await page.getByRole("button", { name: "Submit request" }).click();
  await expect(latest.getByText("2026-12-27")).toBeVisible();
  await latest.getByRole("button", { name: "Withdraw" }).click();
  await expect(personal.getByText("2026-12-27")).toHaveCount(0);
  await expect(personal.getByRole("listitem")).toHaveCount(1);

  await page.reload();
  await expect(personal).toHaveCount(0);
  await expect(log).toHaveCount(0);
  await signInToPortal(page);
  await expect(page.getByLabel("Corp ID")).toBeEnabled();
  await expect(page.getByText("Doctor Lee")).toHaveCount(0);
  await confirmGuest(page, "LEE-01", "Doctor Lee");
  await expect(page.getByText("2026-12-21")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Withdraw" })).toHaveCount(0);
  expect(authRequests).toBe(0);
});

for (const manager of [true, false]) {
  test(`Rakazo ${manager ? "Manager can review, remove and export requests" : "member has no management entry"}`, async ({
    page,
    context,
  }, testInfo) => {
    await page.route("**/api/hospital/appStatus", (route) =>
      route.fulfill({
        json: { installed: true, canManage: false, canManageDutyRequests: manager },
      }),
    );
    await page.route("**/api/hospital/permissions", (route) =>
      route.fulfill({ json: { ward: false, directory: false, leave: false } }),
    );
    const me = {
      userId: "fixture-user",
      spaceId: "clinic",
      name: "Fixture User",
      email: "fixture@example.test",
      canManageCallRequests: manager,
      managedServices: true,
      hospitalWorkflowsAvailable: true,
      isDeploymentOwner: false,
      ticketBoardEnabled: false,
      labs: [],
      labsAvailable: [],
      developerMode: false,
      needsModel: false,
      defaultProvider: null,
      defaultModel: null,
      hostCredentialProvider: null,
      hostCredentialSource: null,
      computerHost: null,
      canChooseHostComputer: false,
      sandboxProvider: "none",
      avatarStyle: "organic",
      billingEnabled: false,
    };
    const space = {
      id: "clinic",
      name: "Clinic",
      hasContent: true,
      bots: [],
      groups: [],
      botSections: [],
    };
    const portal = { id: "permanent-doctor-page", spaceId: "clinic", username: portalUsername };
    let generated = false;
    let currentPassword = portalPassword;
    let passwordReads = 0;
    await page.route("**/api/auth/**", (route) =>
      route.fulfill({
        json: route.request().url().includes("get-session")
          ? {
              user: {
                id: me.userId,
                name: me.name,
                email: me.email,
                emailVerified: true,
                createdAt: old.submittedAt,
                updatedAt: old.submittedAt,
              },
              session: {
                id: "fixture-session",
                userId: me.userId,
                token: "fixture-token",
                expiresAt: "2099-01-01T00:00:00.000Z",
                createdAt: old.submittedAt,
                updatedAt: old.submittedAt,
              },
            }
          : { billing: false, registrationEnabled: false },
      }),
    );
    await page.route(
      (url) => url.pathname.startsWith("/rpc/"),
      (route) => {
        const procedure = new URL(route.request().url()).pathname.slice(5);
        const json =
          procedure === "bootstrap"
            ? {
                me,
                bots: [],
                groups: [],
                botSections: [],
                archivedBots: [],
                archivedGroups: [],
                thread: null,
                routines: [],
                spaces: [space],
                firstBotDue: false,
              }
            : procedure === "me"
              ? me
              : procedure === "spaces/list"
                ? {
                    spaces: [space],
                    firstBotDue: false,
                    current: { bots: [], groups: [], botSections: [] },
                  }
                : [];
        return route.fulfill({ json: { json } });
      },
    );
    const removed = new Set<string>();
    await page.route("**/api/call-requests/manage**", (route) => {
      const url = new URL(route.request().url());
      if (!manager) return route.fulfill({ status: 403, json: { error: "Managers only" } });
      if (url.pathname === "/api/call-requests/manage/portal") {
        expect(url.search).toBe("");
        if (route.request().method() === "POST") {
          expect(route.request().postDataJSON()).toEqual({ username: portalUsername });
          generated = true;
        }
        return route.fulfill({ json: { portal: generated ? portal : null } });
      }
      if (url.pathname === "/api/call-requests/manage/portal/password") {
        expect(url.search).toBe("");
        if (route.request().method() === "POST") {
          const input = route.request().postDataJSON() as { password: string };
          currentPassword = input.password;
        } else {
          passwordReads++;
        }
        return route.fulfill({ json: { password: currentPassword } });
      }
      if (url.pathname.endsWith("/delete")) {
        removed.add(url.pathname.split("/").at(-2)!);
        return route.fulfill({ json: { ok: true } });
      }
      const month = url.searchParams.get("month");
      return route.fulfill({
        json: {
          spaceId: "clinic",
          month,
          requests:
            month === "2026-12"
              ? [
                  {
                    ...old,
                    id: "r3",
                    corpId: "WU-01",
                    name: "Doctor Wu",
                    date: "2026-12-02",
                    kind: "prefer_call",
                  },
                  { ...old, id: "r2", date: "2026-12-20", kind: "no_round" },
                  old,
                  { ...old, id: "old", corpId: null, name: "Unlinked doctor" },
                ].filter((row) => !removed.has(row.id))
              : month === "2031-02"
                ? [
                    { ...old, date: "2031-02-03", id: "repeat-a" },
                    {
                      ...old,
                      date: "2031-02-03",
                      id: "repeat-b",
                      submittedAt: "2026-11-29T07:01:00.000Z",
                    },
                  ]
                : [],
        },
      });
    });
    await page.goto("/app");
    const sidebar = page.getByTestId("bots-sidebar");
    await expect(sidebar.getByRole("button", { name: "Connect apps", exact: true })).toBeVisible();
    const entry = sidebar.getByRole("button", { name: "Duty Requests", exact: true });
    if (!manager) {
      await expect(entry).toHaveCount(0);
      await page.goto("/app/duty-requests");
      await expect(page).toHaveURL("/app/duty-requests");
      await expect(page.getByRole("alert")).toContainText("Managers only");
      await expect(page.getByRole("table")).toHaveCount(0);
      return;
    }

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await expect(entry).toBeVisible();
    await entry.click();
    await expect(page).toHaveURL(/\/app\/duty-requests$/);
    await expect(page).toHaveTitle("Duty Requests");
    await expect(sidebar).toBeVisible();
    await expect(page.getByRole("heading", { name: "Duty Requests", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Duty Requests", exact: true })).toBeVisible();
    await expect(sidebar).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy guest link" })).toHaveCount(0);
    await page.getByRole("button", { name: "Create guest access" }).click();
    await page.getByRole("dialog").getByLabel("Username").fill(portalUsername);
    await page.getByRole("button", { name: "Generate page", exact: true }).click();
    await expect(page.getByRole("region", { name: "Doctor submission page" })).toContainText(
      portalUsername,
    );
    expect(passwordReads).toBe(0);
    await page.getByLabel("Request month").fill("2026-12");
    const table = page.getByRole("table");
    await expect(table.locator("tbody")).toHaveCount(2);
    await expect(table.locator("tbody").first().getByRole("row")).toHaveCount(2);
    await expect(table.locator("tbody").first().getByRole("row").first()).toContainText(old.date);
    await expect(table).toContainText("CHAN-01");
    await expect(table).not.toContainText("Unlinked doctor");
    await page.getByText("Requests excluded").click();
    await expect(page.getByText("Unlinked doctor")).toBeVisible();
    await captureScreenshot(page, testInfo, "call-request-management");

    await page.getByRole("button", { name: "Copy guest link" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(new URL("/duty-requests/permanent-doctor-page", page.url()).href);
    await page.getByText("Manage guest access", { exact: true }).click();
    await page.getByRole("button", { name: "Copy password" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(portalPassword);
    expect(passwordReads).toBe(1);
    const replacement = "Fixture-replacement-password";
    await page.getByRole("button", { name: "Change password" }).click();
    await page.getByRole("dialog").getByLabel("New password").fill(replacement);
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("region", { name: "Doctor submission page" })).toContainText(
      "Password updated",
    );
    await page.getByRole("button", { name: "Copy password" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(replacement);
    expect(passwordReads).toBe(2);
    await page.getByRole("button", { name: "Copy guest link" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(new URL("/duty-requests/permanent-doctor-page", page.url()).href);
    await page
      .getByRole("button", {
        name: "Exclude from month table for Doctor Chan (CHAN-01), 2026-12-20, No round",
      })
      .click();
    await expect(page.getByRole("alertdialog")).toContainText("Doctor Chan");
    await captureScreenshot(page, testInfo, "duty-exclusion-confirm");
    await page.getByRole("button", { name: "Exclude from month table", exact: true }).click();
    await expect(table.getByText("2026-12-20")).toHaveCount(0);
    // A withdrawal from another tab must refresh the table without downloading stale data.
    removed.add("r3");
    const exportCsv = page.getByRole("button", { name: "Export CSV", exact: true });
    await expect(page.getByRole("button", { name: "Copy month table" })).toHaveCount(0);
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    await exportCsv.click();
    await expect(page.getByRole("alert")).toContainText("Requests changed.");
    await expect(table.getByText("Doctor Wu")).toHaveCount(0);
    expect(downloads).toEqual([]);
    const pendingExport = page.waitForEvent("download");
    await exportCsv.click();
    const monthExport = await pendingExport;
    expect(monthExport.suggestedFilename()).toBe("Duty-requests-2026-12.csv");
    expect(await readFile(await monthExport.path(), "utf8")).toBe(
      "\uFEFFCorp ID,Name,Target date,Request category\r\nCHAN-01,Doctor Chan,2026-12-03,No call",
    );
    await page.getByText("Manage guest access", { exact: true }).click();
    await page.getByLabel("Request month").fill("2031-02");
    const duplicates = page.locator("details.duty-duplicate");
    await expect(duplicates).toBeVisible();
    await expect(duplicates.getByRole("button", { name: /Exclude from month table/ })).toHaveCount(
      0,
    );
    await duplicates.locator("summary").click();
    await expect(duplicates.getByRole("listitem")).toHaveCount(2);
    await expect(page.getByRole("button", { name: /Exclude from month table/ })).toHaveCount(2);
    await expect(table).toContainText("CHAN-01");
    await expect(duplicates).toContainText("No call");
    await expect
      .poll(async () => {
        const box = await duplicates.boundingBox(),
          last = await duplicates.getByRole("listitem").last().boundingBox();
        return box && last ? box.y + box.height - last.y - last.height : -100;
      })
      .toBeGreaterThanOrEqual(-1);
    await captureScreenshot(page, testInfo, "duty-duplicate-review");
    const repeated = page.waitForEvent("download");
    await exportCsv.click();
    const repeatedExport = await repeated;
    expect(repeatedExport.suggestedFilename()).toBe("Duty-requests-2031-02.csv");
    const csv = await readFile(await repeatedExport.path(), "utf8");
    expect(csv.split("\r\n").filter((line) => line.includes("CHAN-01"))).toHaveLength(2);
  });
}

test("a lost Duty reply retries the same operation and restores its only withdrawal capability", async ({
  page,
}, testInfo) => {
  let saved: CallRequestInput | undefined;
  let active = false,
    tries = 0;
  await page.route("**/api/call-requests/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/sign-in"))
      return route.fulfill({ json: { sessionToken: "retry-session" } });
    if (path.endsWith("/doctor"))
      return route.fulfill({ json: { state: "registered", name: "Retry Doctor" } });
    if (path.endsWith("/register"))
      return route.fulfill({
        json: { state: "registered", corpId: "RETRY-1", name: "Retry Doctor" },
      });
    if (path.endsWith("/requests")) {
      const input = route.request().postDataJSON() as CallRequestInput;
      tries++;
      if (!saved) {
        saved = input;
        active = true;
        return route.abort("failed");
      }
      expect(input).toEqual(saved);
      return route.fulfill({
        json: {
          request: {
            id: "retry-request",
            name: "Retry Doctor",
            date: input.date,
            kind: input.kind,
            submittedAt: "2031-01-01T08:00:00Z",
          },
          withdrawalToken: "a".repeat(64),
        },
      });
    }
    if (path.endsWith("/delete")) {
      expect(route.request().postDataJSON()).toEqual({ withdrawalToken: "a".repeat(64) });
      active = false;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        spaceId: "clinic",
        requests: active ? [{ name: "Retry Doctor", submittedAt: "2031-01-01T08:00:00Z" }] : [],
      },
    });
  });
  await page.goto("/duty-requests/retry");
  await signInToPortal(page);
  await confirmGuest(page, "RETRY-1", "Retry Doctor");
  await expect(page.getByText("Retry Doctor", { exact: true })).toBeVisible();
  await page.getByLabel("Target date").fill("2031-02-03");
  await page.getByLabel("Request category").click();
  await page.getByRole("option", { name: "No call", exact: true }).click();
  const submit = page.getByRole("button", { name: "Submit request", exact: true });
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("may have been saved");
  await expect(page.getByRole("alert")).toContainText("Retry on this page");
  await expect(page.getByRole("alert")).toContainText("ask the manager");
  await submit.click();
  await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toHaveCount(1);
  expect(tries).toBe(2);
  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Request withdrawn");
  expect(active).toBe(false);
  await captureScreenshot(page, testInfo, "duty-retry-withdrawn");
});

test("a submission page from another workspace is named and cannot be copied or have its password changed", async ({
  page,
}, testInfo) => {
  const manager = true;
  const me = {
    userId: "fixture-user",
    spaceId: "clinic",
    name: "Fixture User",
    email: "fixture@example.test",
    canManageCallRequests: manager,
    managedServices: true,
    hospitalWorkflowsAvailable: true,
    isDeploymentOwner: false,
    ticketBoardEnabled: false,
    labs: [],
    labsAvailable: [],
    developerMode: false,
    needsModel: false,
    defaultProvider: null,
    defaultModel: null,
    hostCredentialProvider: null,
    hostCredentialSource: null,
    computerHost: null,
    canChooseHostComputer: false,
    sandboxProvider: "none",
    avatarStyle: "organic",
    billingEnabled: false,
  };
  const space = {
    id: "clinic",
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
            user: {
              id: me.userId,
              name: me.name,
              email: me.email,
              emailVerified: true,
              createdAt: old.submittedAt,
              updatedAt: old.submittedAt,
            },
            session: {
              id: "fixture-session",
              userId: me.userId,
              token: "fixture-token",
              expiresAt: "2099-01-01T00:00:00.000Z",
              createdAt: old.submittedAt,
              updatedAt: old.submittedAt,
            },
          }
        : { billing: false, registrationEnabled: false },
    }),
  );
  await page.route(
    (url) => url.pathname.startsWith("/rpc/"),
    (route) => {
      const procedure = new URL(route.request().url()).pathname.slice(5);
      const json =
        procedure === "bootstrap"
          ? {
              me,
              bots: [],
              groups: [],
              botSections: [],
              archivedBots: [],
              archivedGroups: [],
              thread: null,
              routines: [],
              spaces: [space],
              firstBotDue: false,
            }
          : procedure === "me"
            ? me
            : procedure === "spaces/list"
              ? {
                  spaces: [space],
                  firstBotDue: false,
                  current: { bots: [], groups: [], botSections: [] },
                }
              : [];
      return route.fulfill({ json: { json } });
    },
  );

  let credentials = 0;
  await page.route("**/api/hospital/appStatus", (route) =>
    route.fulfill({ json: { installed: true, canManage: false, canManageDutyRequests: manager } }),
  );
  await page.route("**/api/hospital/permissions", (route) =>
    route.fulfill({ json: { ward: false, directory: false, leave: false } }),
  );
  await page.route("**/api/call-requests/manage**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/portal/password")) {
      credentials++;
      return route.fulfill({ status: 409, json: { error: "Wrong workspace" } });
    }
    if (url.pathname.endsWith("/portal"))
      return route.fulfill({
        json: {
          portal: {
            id: "older-page",
            spaceId: "source",
            spaceName: "Previous Clinic",
            username: portalUsername,
          },
        },
      });
    return route.fulfill({
      json: { spaceId: "clinic", month: url.searchParams.get("month"), requests: [] },
    });
  });
  await page.goto("/app/duty-requests");
  await expect(page.getByText(/belongs to Previous Clinic/)).toBeVisible();
  await page.getByText("Manage guest access", { exact: true }).click();
  for (const name of ["Copy guest link", "Copy password", "Change password"])
    await expect(page.getByRole("button", { name, exact: true })).toBeDisabled();
  expect(credentials).toBe(0);
  await captureScreenshot(page, testInfo, "duty-portal-workspace");
});

test("a name changed after doctor lookup must be reviewed before the request is saved", async ({
  page,
}, testInfo) => {
  let name = "Before Doctor";
  const submissions: CallRequestInput[] = [];
  await page.route("**/api/call-requests/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/sign-in"))
      return route.fulfill({ json: { sessionToken: "rename-session" } });
    if (path.endsWith("/doctor")) return route.fulfill({ json: { state: "registered", name } });
    if (path.endsWith("/register"))
      return route.fulfill({ json: { state: "registered", corpId: "RENAME-1", name } });
    if (path.endsWith("/requests")) {
      const body = route.request().postDataJSON() as CallRequestInput;
      submissions.push(body);
      if (body.confirmedName === "Before Doctor") {
        name = "After Doctor";
        return route.fulfill({
          status: 409,
          json: {
            code: "identity_changed",
            error: "The doctor’s name changed. Review the current name before submitting again.",
          },
        });
      }
      expect(body.confirmedName).toBe("After Doctor");
      return route.fulfill({
        json: {
          request: {
            id: "renamed",
            name,
            date: body.date,
            kind: body.kind,
            submittedAt: "2031-01-01T08:00:00Z",
          },
          withdrawalToken: "b".repeat(64),
        },
      });
    }
    return route.fulfill({ json: { spaceId: "clinic", requests: [] } });
  });
  await page.goto("/duty-requests/renamed");
  await signInToPortal(page);
  await confirmGuest(page, "RENAME-1", "Before Doctor");
  await expect(page.getByText("Before Doctor", { exact: true })).toBeVisible();
  await page.getByLabel("Target date").fill("2031-02-03");
  await page.getByLabel("Request category").click();
  await page.getByRole("option", { name: "No call", exact: true }).click();
  const submit = page.getByRole("button", { name: "Submit request", exact: true });
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("name changed");
  await expect(page.getByText("After Doctor", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toHaveCount(0);
  await captureScreenshot(page, testInfo, "duty-name-reconfirm");
  await submit.click();
  await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toHaveCount(1);
  expect(submissions).toHaveLength(2);
  expect(submissions[0]?.operationId).toBe(submissions[1]?.operationId);
});

test("two manager confirmations cannot silently exclude both matching submissions", async ({
  page: first,
  browser,
}, testInfo) => {
  const second = await browser.newPage(),
    month = "2031-02";
  let records: CallRequestRow[] = [
    { ...old, id: "adjacent-a", date: "2031-02-03" },
    { ...old, id: "adjacent-b", date: "2031-02-03", submittedAt: "2026-11-29T07:01:00.000Z" },
  ];
  const decisions: unknown[] = [];
  let failConflictRefresh = false;
  const failedRefresh = new Set<string>();
  for (const [page, userId] of [
    [first, "manager-one"],
    [second, "manager-two"],
  ] as const) {
    const manager = true;
    const me = {
      userId,
      spaceId: "clinic",
      name: "Fixture User",
      email: "fixture@example.test",
      canManageCallRequests: manager,
      managedServices: true,
      hospitalWorkflowsAvailable: true,
      isDeploymentOwner: false,
      ticketBoardEnabled: false,
      labs: [],
      labsAvailable: [],
      developerMode: false,
      needsModel: false,
      defaultProvider: null,
      defaultModel: null,
      hostCredentialProvider: null,
      hostCredentialSource: null,
      computerHost: null,
      canChooseHostComputer: false,
      sandboxProvider: "none",
      avatarStyle: "organic",
      billingEnabled: false,
    };
    const space = {
      id: "clinic",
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
              user: {
                id: me.userId,
                name: me.name,
                email: me.email,
                emailVerified: true,
                createdAt: old.submittedAt,
                updatedAt: old.submittedAt,
              },
              session: {
                id: "fixture-session",
                userId: me.userId,
                token: "fixture-token",
                expiresAt: "2099-01-01T00:00:00.000Z",
                createdAt: old.submittedAt,
                updatedAt: old.submittedAt,
              },
            }
          : { billing: false, registrationEnabled: false },
      }),
    );
    await page.route(
      (url) => url.pathname.startsWith("/rpc/"),
      (route) => {
        const procedure = new URL(route.request().url()).pathname.slice(5);
        const json =
          procedure === "bootstrap"
            ? {
                me,
                bots: [],
                groups: [],
                botSections: [],
                archivedBots: [],
                archivedGroups: [],
                thread: null,
                routines: [],
                spaces: [space],
                firstBotDue: false,
              }
            : procedure === "me"
              ? me
              : procedure === "spaces/list"
                ? {
                    spaces: [space],
                    firstBotDue: false,
                    current: { bots: [], groups: [], botSections: [] },
                  }
                : [];
        return route.fulfill({ json: { json } });
      },
    );

    await page.route("**/api/hospital/appStatus", (route) =>
      route.fulfill({
        json: { installed: true, canManage: false, canManageDutyRequests: manager },
      }),
    );
    await page.route("**/api/hospital/permissions", (route) =>
      route.fulfill({ json: { ward: false, directory: false, leave: false } }),
    );
    await page.route("**/api/call-requests/manage**", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/portal")) return route.fulfill({ json: { portal: null } });
      if (url.pathname.endsWith("/delete")) {
        const input = route.request().postDataJSON() as {
          expectedName: string;
          expectedGroupIds: string[];
        };
        decisions.push(input);
        const id = url.pathname.split("/").at(-2)!;
        if (!records.some((row) => row.id === id)) return route.fulfill({ json: { ok: true } });
        if (
          JSON.stringify([...input.expectedGroupIds].sort()) !==
          JSON.stringify(records.map((row) => row.id).sort())
        ) {
          if (failConflictRefresh) failedRefresh.add(userId);
          return route.fulfill({
            status: 409,
            json: { code: "group_changed", error: "The group changed" },
          });
        }
        records = records.filter((row) => row.id !== id);
        return route.fulfill({ json: { ok: true } });
      }
      if (failedRefresh.delete(userId))
        return route.fulfill({
          status: 503,
          json: { error: "Could not reload. Retry before another exclusion." },
        });
      return route.fulfill({
        json: {
          spaceId: "clinic",
          month: url.searchParams.get("month"),
          requests: url.searchParams.get("month") === month ? records : [],
        },
      });
    });
    await page.goto("/app/duty-requests");
    await page.getByLabel("Request month").fill(month);
    await page.getByRole("button", { name: "1 group to review", exact: true }).click();
    await expect(page.locator("details.duty-duplicate").getByRole("listitem")).toHaveCount(2);
  }
  await first
    .locator("details.duty-duplicate")
    .getByRole("listitem")
    .nth(0)
    .getByRole("button")
    .click();
  await second
    .locator("details.duty-duplicate")
    .getByRole("listitem")
    .nth(1)
    .getByRole("button")
    .click();
  for (const p of [first, second])
    await expect(p.getByRole("alertdialog")).toContainText("1 request will remain");
  await expect(first.getByRole("alertdialog").locator("time")).toHaveAttribute(
    "datetime",
    old.submittedAt,
  );
  await captureScreenshot(second, testInfo, "duty-frozen-exclusion");
  await Promise.all([
    first.getByRole("button", { name: "Exclude from month table", exact: true }).click(),
    second.getByRole("button", { name: "Exclude from month table", exact: true }).click(),
  ]);
  await expect
    .poll(
      async () =>
        (await first
          .getByRole("status")
          .filter({ hasText: "Your change was not applied" })
          .count()) +
        (await second
          .getByRole("status")
          .filter({ hasText: "Your change was not applied" })
          .count()),
    )
    .toBe(1);
  const stale = (await first
    .getByRole("status")
    .filter({ hasText: "Your change was not applied" })
    .count())
    ? first
    : second;
  await expect(
    stale.getByRole("status").filter({ hasText: "Your change was not applied" }),
  ).toContainText("1 submission remains");
  await expect(
    stale.getByRole("status").filter({ hasText: "Your change was not applied" }),
  ).not.toContainText("choose again");
  expect(records).toHaveLength(1);
  expect(decisions).toHaveLength(2);
  for (const p of [first, second]) {
    await expect(p.getByRole("alertdialog")).toHaveCount(0);
    await expect(p.getByRole("table").locator("tbody tr")).toHaveCount(1);
  }
  await captureScreenshot(stale, testInfo, "duty-exclusion-conflict");
  await stale.getByRole("table").getByRole("button").click();
  await expect(stale.getByRole("alertdialog")).toContainText("0 requests will remain");
  records.push({ ...records[0]!, id: "arrived-later", submittedAt: "2026-11-29T07:02:00.000Z" });
  failConflictRefresh = true;
  await stale.getByRole("button", { name: "Exclude from month table", exact: true }).click();
  await expect(stale.getByRole("alert")).toContainText("Could not reload");
  await expect(stale.getByRole("table")).toHaveCount(0);
  await expect(stale.getByRole("status").filter({ hasText: "submission remains" })).toHaveCount(0);
  await captureScreenshot(stale, testInfo, "duty-refresh-required");
  expect(records).toHaveLength(2);
  expect(decisions).toHaveLength(3);
  await stale.getByRole("button", { name: "Retry", exact: true }).click();
  await stale.getByRole("button", { name: "1 group to review", exact: true }).click();
  await stale
    .locator("details.duty-duplicate")
    .getByRole("listitem")
    .first()
    .getByRole("button")
    .click();
  await stale.getByRole("button", { name: "Exclude from month table", exact: true }).click();
  await expect(stale.getByRole("table").locator("tbody tr")).toHaveCount(1);
  await stale.getByRole("table").getByRole("button").click();
  await expect(stale.getByRole("alertdialog")).toContainText("0 requests will remain");
  await stale.getByRole("button", { name: "Exclude from month table", exact: true }).click();
  await expect(stale.getByText("No requests this month.")).toBeVisible();
  expect(records).toEqual([]);
  expect(decisions).toHaveLength(5);
  await second.close();
});
