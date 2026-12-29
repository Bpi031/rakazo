import { expect, test } from "@playwright/test";
import type { CallRequestSubmitted } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

test("a personal doctor changes the initial password before accessing leave and private duty history", async ({
  page,
}, testInfo) => {
  const doctor = {
    id: "fixture-id",
    corpId: "EX-1",
    name: "Example Doctor",
    active: true,
    verified: true,
  };
  const token = "fixture-personal-session";
  const temp = "temporary-fixture";
  const password = "replacement-fixture";
  const history: CallRequestSubmitted["request"][] = [];
  let logins = 0;
  let changed = false;
  let failMine = false;
  let attempts = 0;
  let operationId = "";
  await page.route("**/api/hospital/**", async (route) => {
    const action = new URL(route.request().url()).pathname.split("/").at(-1);
    const body = route.request().postDataJSON();
    expect(body.spaceId).toBe("clinic");
    const auth = route.request().headers().authorization;
    if (action === "doctorLogin") {
      expect(auth).toBeUndefined();
      expect(body).toMatchObject({ corpId: doctor.corpId, password: changed ? password : temp });
      logins++;
      return route.fulfill({
        json: { doctorId: doctor.id, mustChange: !changed },
        headers: { "x-leave-session": token },
      });
    }
    expect(auth).toBe(`Bearer ${token}`);
    if (action === "doctorPassword") {
      expect(body.password).toBe(password);
      changed = true;
      return route.fulfill({ json: { ok: true } });
    }
    expect(changed).toBe(true);
    if (action === "mine")
      return failMine
        ? route.fulfill({ status: 503, json: { error: "Temporary outage" } })
        : route.fulfill({ json: { doctor, requests: [] } });
    if (action === "doctorDuties") return route.fulfill({ json: { requests: history } });
    if (action === "submitDuty") {
      expect(body).toMatchObject({
        corpId: doctor.corpId,
        confirmedName: doctor.name,
        date: "2031-02-02",
        kind: "no_call",
      });
      if (++attempts === 1) {
        operationId = body.operationId;
        history.push({
          id: "test-request",
          date: body.date,
          kind: body.kind,
          name: doctor.name,
          submittedAt: "2031-01-01T00:00:00.000Z",
        });
        return route.fulfill({ status: 503, json: { error: "Retry submission" } });
      }
      expect(body.operationId).toBe(operationId);
      return route.fulfill({ json: { request: history[0] } });
    }
    if (action === "withdrawDuty") {
      expect(body.id).toBe(history[0]?.id);
      history.pop();
      return route.fulfill({ json: { ok: true } });
    }
    expect(action).toBe("logout");
    return route.fulfill({ json: { ok: true } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.clock.setFixedTime(new Date("2031-01-01T02:00:00Z"));
  await page.goto("/leave/clinic");
  const signIn = async (value: string) => {
    await page.getByLabel("Corp ID", { exact: true }).fill(doctor.corpId);
    await page.getByLabel("Password", { exact: true }).fill(value);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  };
  await page.getByRole("heading", { name: "Leave and duty requests" }).waitFor();
  await captureScreenshot(page, testInfo, "doctor-sign-in");
  await signIn(temp);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await page.getByLabel(/^New password/).fill(password);
  await page.getByLabel("Confirm password").fill("wrong-password");
  const save = page.getByRole("button", { name: "Save and sign in" });
  await expect(save).toBeDisabled();
  await page.getByLabel("Confirm password").fill(password);
  await save.click();
  await page.getByRole("button", { name: "Apply for leave" }).click();
  await page.getByLabel("Notes", { exact: true }).fill("Keep this draft");
  await page.keyboard.press("Escape");
  const duty = page.getByRole("tab", { name: "Duty requests" });
  await duty.click();
  await page.getByLabel("Target date").fill("2031-02-02");
  await page.getByLabel("Request category").click();
  await page.getByRole("option", { name: "No call", exact: true }).click();
  await page.getByRole("tab", { name: "Leave", exact: true }).click();
  await duty.click();
  await expect(page.getByLabel("Target date")).toHaveValue("2031-02-02");
  await expect(page.getByLabel("Request category")).toContainText("No call");
  const submit = page.getByRole("button", { name: "Submit request" });
  await submit.click();
  await expect(page.getByRole("alert")).toContainText("The submission may have been saved");
  failMine = true;
  await page.clock.setFixedTime(new Date("2031-01-01T02:01:00Z"));
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  await expect(duty).not.toBeVisible();
  failMine = false;
  doctor.name = "Corrected Doctor";
  await retry.click();
  await expect(page.getByLabel("Target date")).toHaveValue("2031-02-02");
  await expect(page.getByLabel("Request category")).toContainText("No call");
  await page.getByRole("tab", { name: "Leave", exact: true }).click();
  await page.getByRole("button", { name: "Resume application" }).click();
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("Keep this draft");
  await page.keyboard.press("Escape");
  await duty.click();
  await submit.click();
  await expect(page.getByText("Request submitted.", { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
  await expect(page.getByText("2031-02-02")).toBeVisible();
  expect(logins).toBe(1);
  await captureScreenshot(page, testInfo, "doctor-duty-history");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(doctor.name)).toHaveCount(0);
  await signIn(password);
  await duty.click();
  await expect(page.getByText("2031-02-02")).toBeVisible();
  await page.getByRole("button", { name: "Withdraw" }).click();
  await expect(page.getByText("No duty requests yet.")).toBeVisible();
  expect(history).toHaveLength(0);
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  for (const value of [temp, password, token, doctor.corpId]) expect(storage).not.toContain(value);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(page.getByLabel("Corp ID", { exact: true })).toHaveValue("");
  await expect(page.getByText(doctor.name)).toHaveCount(0);
});

test("a missing password-change receipt returns to sign-in without reusing the old session", async ({
  page,
}) => {
  const doctor = {
    id: "fixture-id",
    corpId: "EX-1",
    name: "Example Doctor",
    active: true,
    verified: true,
  };
  let changed = false;
  await page.route("**/api/hospital/**", async (route) => {
    const request = route.request();
    const action = new URL(request.url()).pathname.split("/").at(-1);
    if (action === "doctorLogin") {
      expect(request.headers().authorization).toBeUndefined();
      expect(request.postDataJSON().password).toBe(
        changed ? "replacement-fixture" : "temporary-fixture",
      );
      return route.fulfill({
        json: { doctorId: doctor.id, mustChange: !changed },
        headers: { "x-leave-session": changed ? "current" : "initial" },
      });
    }
    if (action === "doctorPassword") {
      expect(request.headers().authorization).toBe("Bearer initial");
      changed = true;
      return route.abort("failed");
    }
    expect(action).toBe("mine");
    expect(request.headers().authorization).toBe("Bearer current");
    return route.fulfill({ json: { doctor, requests: [] } });
  });
  await page.goto("/leave/clinic");
  const corpId = page.getByLabel("Corp ID", { exact: true });
  const password = page.getByLabel("Password", { exact: true });
  const login = page.getByRole("button", { name: "Sign in", exact: true });
  await corpId.fill(doctor.corpId);
  await password.fill("temporary-fixture");
  await login.click();
  await page.getByLabel(/^New password/).fill("replacement-fixture");
  await page.getByLabel("Confirm password").fill("replacement-fixture");
  await page.getByRole("button", { name: "Save and sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("Sign in with your new password");
  await expect(password).toHaveValue("");
  await expect(corpId).toHaveValue(doctor.corpId);
  await password.fill("replacement-fixture");
  await login.click();
  await expect(page.getByRole("button", { name: "Apply for leave" })).toBeVisible();
});

test("a guest registers once and submits leave using the shared portal", async ({
  page,
}, testInfo) => {
  const doctor = {
    id: "guest",
    corpId: "EX-2",
    name: "Rotating Doctor",
    active: true,
    verified: true,
  };
  const requests: unknown[] = [];
  let registrations = 0;
  let operationId = "";
  await page.route("**/api/call-requests/**", (route) => {
    const req = route.request();
    const action = new URL(req.url()).pathname.split("/").at(-1);
    if (action === "sign-in") return route.fulfill({ json: { sessionToken: "guest-session" } });
    expect(req.headers().authorization).toBe("Bearer guest-session");
    if (action === "sign-out") return route.fulfill({ json: { ok: true } });
    if (action === "doctor")
      return route.fulfill({ json: { name: doctor.name, state: "registered" } });
    if (action === "register") {
      registrations++;
      expect(req.postDataJSON()).toEqual({
        corpId: doctor.corpId,
        email: "example@example.test",
        confirmedName: doctor.name,
      });
      return route.fulfill({
        json: { name: doctor.name, corpId: doctor.corpId, state: "registered" },
      });
    }
    if (action !== "leave") throw new Error("Unexpected guest action");
    if (req.method() === "GET") return route.fulfill({ json: { doctor, requests } });
    const input = req.postDataJSON();
    expect(Object.keys(input).sort()).toEqual(["entry", "operationId"]);
    expect(input.entry.start).toBe("2031-03-02");
    if (operationId) {
      expect(input.operationId).toBe(operationId);
      return route.fulfill({ json: { ok: true } });
    }
    operationId = input.operationId;
    requests.push({
      id: "example",
      doctorId: "guest",
      versions: [
        { ...input.entry, status: "pending", submittedAt: new Date().toISOString(), version: 1 },
      ],
    });
    return route.abort("failed");
  });
  await page.setViewportSize({ width: 430, height: 860 });
  await page.goto("/duty-requests/clinic");
  await page.getByLabel("Username", { exact: true }).fill("clinic");
  await page.getByLabel("Password", { exact: true }).fill("shared example");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Corp ID", { exact: true }).fill(doctor.corpId);
  await page.getByLabel("Email", { exact: true }).fill("example@example.test");
  await page.getByRole("checkbox", { name: "I am Rotating Doctor" }).click();
  await captureScreenshot(page, testInfo, "guest-registration");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("tab", { name: "Leave" }).click();
  await page.getByRole("button", { name: "Apply for leave" }).click();
  await page.getByLabel("From", { exact: true }).fill("2031-03-02");
  await page.getByLabel("To", { exact: true }).fill("2031-03-03");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("tab", { name: "Duty requests" }).click();
  await page.getByRole("tab", { name: "Leave" }).click();
  await page.getByRole("button", { name: "Resume application" }).click();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2031-03-02");
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Your request may have been saved. Retry here",
  );
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Duty requests" }).click();
  await page.getByRole("tab", { name: "Leave" }).click();
  await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
  await captureScreenshot(page, testInfo, "guest-leave");
  expect(registrations).toBe(1);
  expect(requests).toHaveLength(1);
  const signOut = page.waitForRequest("**/api/call-requests/clinic/sign-out");
  await page.getByRole("button", { name: "Sign out" }).click();
  expect((await signOut).method()).toBe("POST");
  await expect(page.getByText("Pending review", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
});

test("a Guest refreshes approvals in the session and stops editing when the manager takes over", async ({
  page,
}, testInfo) => {
  const doctor = { id: "guest", corpId: "EX-3", name: "Test Guest", active: true, verified: true };
  const submittedAt = "2031-02-01T04:00:00Z";
  const version = {
    start: "2031-03-02",
    end: "2031-03-02",
    startHalf: "FULL",
    endHalf: "FULL",
    type: "L6",
    version: 1,
    notes: "",
    submittedAt,
    status: "pending",
  };
  const request = { id: "original", doctorId: "guest", versions: [version] };
  let changed = false;
  let expired = false;
  await page.route("**/api/call-requests/**", (route) => {
    const req = route.request();
    const action = new URL(req.url()).pathname.split("/").at(-1);
    if (action === "sign-in") return route.fulfill({ json: { sessionToken: "guest-session" } });
    if (action === "doctor")
      return route.fulfill({ json: { name: doctor.name, state: "registered" } });
    if (action === "register") return route.fulfill({ json: { ...doctor, state: "registered" } });
    if (action === "sign-out") return route.fulfill({ json: { ok: true } });
    expect(action).toBe("leave");
    if (expired) return route.fulfill({ status: 409, json: { code: "profile_changed" } });
    if (req.method() === "GET")
      return route.fulfill({
        json: {
          doctor,
          requests: changed ? [] : [request],
          updatedByManager: changed ? [{ id: request.id, submittedAt }] : [],
        },
      });
    expect(req.postDataJSON()).toMatchObject({ requestId: request.id, expectedVersion: 1 });
    changed = true;
    return route.fulfill({ status: 409, json: { error: "Refresh before editing." } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/duty-requests/clinic");
  await page.getByLabel("Username", { exact: true }).fill("clinic");
  await page.getByLabel("Password", { exact: true }).fill("shared example");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Corp ID", { exact: true }).fill(doctor.corpId);
  await page.getByLabel("Email", { exact: true }).fill("guest@example.test");
  await page.getByRole("checkbox", { name: /I am Test Guest/ }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const leave = page.getByRole("tab", { name: "Leave", exact: true });
  await leave.click();
  await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Apply for leave" }).click();
  await page.getByLabel("Notes", { exact: true }).fill("Keep this draft");
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Duty requests" }).click();
  version.status = "approved";
  await leave.click();
  await expect(page.getByText("Approved", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Amend", exact: true }).click();
  await page.getByLabel("From", { exact: true }).fill("2031-03-04");
  await page.getByRole("button", { name: "Submit change", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText(/Your manager updated this request/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Amend/i })).toHaveCount(0);
  await expect(page.getByText("Approved", { exact: true })).toHaveCount(0);
  await expect(page.getByText("No requests yet.")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "guest-manager-updated");
  await page.getByRole("button", { name: "Resume application" }).click();
  await expect(page.getByLabel("Notes", { exact: true })).toHaveValue("Keep this draft");
  await page.keyboard.press("Escape");
  expired = true;
  await page.getByRole("button", { name: "Refresh requests" }).click();
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");
});
