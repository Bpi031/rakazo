import type { Page } from "@playwright/test";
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
        expect(input.doctor).toMatchObject({
          id: "04",
          verified: true,
          corpId: "DR-04",
          aliases: ["C Lee"],
        });
        doctors = doctors.map((d) => (d.id === input.doctor.id ? input.doctor : d));
      } else if (action === "saveMonth") {
        expect(maintainer).toBeFalsy();
        expect(input).toMatchObject({
          month: "2031-03",
          doctorId: "04",
          fields: { team: "B", priority: "3", eligibleCall: "Night", participation: "Out2" },
        });
        monthly[input.month] = { [input.doctorId]: input.fields };
      } else throw new Error("Unexpected hospital action");
      revision++;
      return route.fulfill({ json: { ok: true } });
    });
  }
  await page.goto("/app/doctor-directory");
  const duplicate = page.getByText(/Possible duplicates/);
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
  await profile.getByRole("button", { name: "Casey Lee" }).click();
  await expect(page.getByLabel("Participation")).toHaveCount(0);
  await page.getByLabel("Aliases (comma separated)").fill("C Lee");
  await page.getByLabel("Identity verified").check();
  await page.getByRole("button", { name: "Save profile" }).click();
  await expect(profile).toContainText("Verified");
  await page.reload();
  await expect(profile).toContainText("Verified");
  await expect(duplicate).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: "DR-02" })).toHaveCount(0);
  await profile.getByRole("button", { name: "Casey Lee" }).click();
  await expect(page.getByLabel("Corp ID", { exact: true })).toHaveAttribute("readonly", "");
  await roster.goto("/app/doctor-directory");
  await roster.getByLabel("Roster month").fill("2031-03");
  await roster.getByLabel("Find a doctor").fill("C Lee");
  const selected = roster.getByRole("row").filter({ hasText: "DR-04" });
  await expect(selected.getByRole("cell", { name: "In", exact: true })).toBeVisible();
  await selected.getByRole("button", { name: "Casey Lee" }).click();
  await expect(roster.getByRole("button", { name: "Save profile" })).toHaveCount(0);
  await expect(roster.getByRole("button", { name: "Add doctor" })).toHaveCount(0);
  await roster.getByLabel("Team", { exact: true }).fill("B");
  await roster.getByLabel("Priority", { exact: true }).fill("3");
  await roster.getByLabel("Eligible call", { exact: true }).fill("Night");
  await roster.getByRole("combobox", { name: "Participation" }).click();
  await roster.getByRole("option", { name: "Out2 (weekends)" }).click();
  await captureScreenshot(roster, testInfo, "directory-roster");
  await roster.getByRole("button", { name: "Save month" }).click();
  await expect(selected).toContainText("Out2");
  await roster.reload();
  await roster.getByLabel("Roster month").fill("2031-02");
  await expect(selected).toContainText("Out1");
  await expect(selected).toContainText("Day");
  await roster.getByLabel("Roster month").fill("2031-03");
  await expect(selected).toContainText("Out2");
  await expect(selected).toContainText("Night");
  await roster.close();
});
