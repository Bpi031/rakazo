import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { CallRequestInput, CallRequestRow } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

const old: CallRequestRow = {
  id: "request-1",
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
    if (path === "/api/call-requests/clinic" && request.method() === "GET") {
      portalReads++;
      return route.fulfill({
        json: { requests: current.map(({ id, name, submittedAt }) => ({ id, name, submittedAt })) },
      });
    }
    if (path === "/api/call-requests/clinic/requests" && request.method() === "POST") {
      const input = request.postDataJSON() as CallRequestInput;
      const created = { ...input, id: `request-${current.length + 1}`, submittedAt: submitTime };
      current = [created, ...current];
      return route.fulfill({ json: { request: created, withdrawalToken } });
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
  await page.goto("/call-requests/clinic");
  await expect(page.getByRole("heading", { name: "Call preference requests" })).toBeVisible();
  const log = page.getByRole("region", { name: "Submission log" });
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
  await expect(log.getByText("Doctor Chan")).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  const fields = ["Name", "Target date", "Request category"].map((name) =>
    page.getByLabel(name, { exact: true }),
  );
  const submit = page.getByRole("button", { name: "Submit request" });
  const row = await Promise.all([...fields, submit].map((control) => control.boundingBox()));
  const centerY = row.map((box) => (box ? box.y + box.height / 2 : 0));
  expect(centerY.every((y) => y > 0 && Math.abs(y - centerY[0]!) < 8)).toBe(true);
  await expect(page.locator("main header")).toContainText("Up to 5 requests per month.");
  await captureScreenshot(page, testInfo, "call-request-desktop");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(log.getByText(old.date)).toHaveCount(0);
  await expect(log.getByText("No call")).toHaveCount(0);
  await expect(log.getByRole("button", { name: "Withdraw" })).toHaveCount(0);

  const category = page.getByLabel("Request category");
  await page.getByLabel("Name").fill("Doctor Lee");
  await page.getByLabel("Target date").fill("2026-12-21");
  await category.click();
  for (const label of ["No duty", "No call", "No round", "Prefer call", "Prefer round"]) {
    await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
  }
  await page.getByRole("option", { name: "Prefer round", exact: true }).click();
  await page.getByRole("button", { name: "Submit request" }).click();
  const latest = log.getByRole("listitem").first();
  await expect(latest.getByText("Doctor Lee")).toBeVisible();
  await expect(latest.getByText("2026-12-21")).toBeVisible();
  await expect(latest.getByText("Prefer round")).toBeVisible();
  await expect(latest.locator("time")).toHaveAttribute("datetime", submitTime);
  await expect(latest.getByRole("button", { name: "Withdraw" })).toBeEnabled();
  await captureScreenshot(page, testInfo, "call-request-public");

  const secondTab = await context.newPage();
  await secondTab.goto("/call-requests/clinic");
  const secondLog = secondTab.getByRole("region", { name: "Submission log" });
  await expect(secondLog).toHaveCount(0);
  await signInToPortal(secondTab);
  await expect(secondLog.getByText("Doctor Lee")).toBeVisible();
  await expect(secondLog.getByText("2026-12-21")).toHaveCount(0);
  await expect(secondLog.getByText("Prefer round")).toHaveCount(0);
  await expect(secondLog.getByRole("button", { name: "Withdraw" })).toHaveCount(0);
  const persisted = await page.evaluate(() =>
    JSON.stringify([...Object.values(localStorage), ...Object.values(sessionStorage)]),
  );
  expect(persisted).not.toContain(withdrawalToken);
  expect(persisted).not.toContain(sessionToken);
  expect(persisted).not.toContain(portalPassword);
  expect(persisted).not.toContain("2026-12-21");
  await secondTab.close();

  await page.getByLabel("Target date").fill("2026-12-27");
  await category.click();
  await page.getByRole("option", { name: "No duty", exact: true }).click();
  await page.getByRole("button", { name: "Submit request" }).click();
  await expect(latest.getByText("2026-12-27")).toBeVisible();
  await latest.getByRole("button", { name: "Withdraw" }).click();
  await expect(log.getByText("2026-12-27")).toHaveCount(0);
  await expect(log.getByRole("listitem")).toHaveCount(2);

  await page.reload();
  await expect(log).toHaveCount(0);
  await signInToPortal(page);
  await expect(log.getByText("Doctor Lee")).toBeVisible();
  await expect(log.getByText("2026-12-21")).toHaveCount(0);
  await expect(log.getByRole("button", { name: "Withdraw" })).toHaveCount(0);
  expect(authRequests).toBe(0);
});

for (const manager of [true, false]) {
  test(`Rakazo ${manager ? "Manager can review, remove and copy requests" : "member has no management entry"}`, async ({
    page,
    context,
  }, testInfo) => {
    const me = {
      userId: "fixture-user",
      spaceId: "clinic",
      name: "Fixture User",
      email: "fixture@example.test",
      canManageCallRequests: manager,
      managedServices: true,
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
      if (url.pathname.endsWith("/delete")) return route.fulfill({ json: { ok: true } });
      const month = url.searchParams.get("month");
      return route.fulfill({
        json: {
          spaceId: "clinic",
          month,
          requests:
            month === "2026-12"
              ? [
                  { ...old, id: "r3", name: "Doctor Wu", date: "2026-12-02", kind: "prefer_call" },
                  { ...old, id: "r2", date: "2026-12-20", kind: "no_round" },
                  old,
                ]
              : [],
        },
      });
    });
    await page.goto("/app");
    const sidebar = page.getByTestId("bots-sidebar");
    await expect(sidebar.getByRole("button", { name: "Connect apps", exact: true })).toBeVisible();
    const entry = sidebar.getByRole("button", { name: "Call requests", exact: true });
    if (!manager) {
      await expect(entry).toHaveCount(0);
      await page.goto("/app/call-requests");
      await expect(page.getByRole("alert")).toContainText("Managers only");
      await expect(page.getByRole("table")).toHaveCount(0);
      return;
    }

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await expect(entry).toBeVisible();
    await entry.click();
    await expect(page).toHaveURL(/\/app\/call-requests$/);
    await expect(page.getByRole("heading", { name: "Call request management" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy submission link" })).toHaveCount(0);
    await page.getByRole("button", { name: "Generate doctor submission page" }).click();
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
    await captureScreenshot(page, testInfo, "call-request-management");

    await page.getByRole("button", { name: "Copy submission link" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(new URL("/call-requests/permanent-doctor-page", page.url()).href);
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
    await page.getByRole("button", { name: "Copy submission link" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(new URL("/call-requests/permanent-doctor-page", page.url()).href);
    await page
      .getByRole("button", { name: "Delete request from Doctor Chan for 2026-12-20" })
      .click();
    await expect(table.getByText("2026-12-20")).toHaveCount(0);
    await page.getByRole("button", { name: "Copy month table" }).click();
    await expect
      .poll(async () =>
        (await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n"),
      )
      .toBe(
        "Name\tTarget date\tRequest category\nDoctor Chan\t2026-12-03\tNo call\nDoctor Wu\t2026-12-02\tPrefer call",
      );
  });
}
