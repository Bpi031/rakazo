import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { HospitalDoctor, MonthlyDoctor } from "@rakazo/contracts";
import { captureScreenshot } from "./helpers/helpers";

async function signIn(page: Page, userId: string) {
  const me = {
    userId,
    spaceId: "clinic",
    name: userId,
    email: `${userId}@example.test`,
    managedServices: true,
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
    bots: [],
    groups: [],
    botSections: [],
  };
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
      if (action === "permissions") return route.fallback();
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
          ...(base ?? { team: "", priority: "", eligibleCall: "", participation: "In" }),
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
  await expect(selected.getByRole("cell", { name: "In (unconfirmed)", exact: true })).toBeVisible();
  await expect(selected.getByRole("button", { name: /^Edit Team/ })).toHaveCount(0);
  const rosterUnlock = roster.getByRole("button", { name: "Unlock Edit", exact: true });
  await rosterUnlock.click();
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
    if (action === "permissions") return route.fallback();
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
  await expect(row("02")).toContainText("In (unconfirmed)");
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
  await expect(row("04")).toContainText("In (unconfirmed)");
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
    if (action === "permissions") return route.fallback();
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
