import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { Artifact, ArtifactWithContent } from "@rakazo/contracts";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  rpc,
  signup,
} from "../helpers/helpers";

test("Excel files can be attached and uploaded without losing their bytes", async ({
  page,
}, testInfo) => {
  await signup(page, `spreadsheet-${Date.now()}@rakazo.test`, "password12", "Sheet Reader");
  await completeOnboarding(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await expect(composer).toBeVisible();
  const files = [
    { name: "statement.xls", mimeType: "application/octet-stream" },
    { name: "statement.xlsx", mimeType: "" },
  ].map((file) => ({
    ...file,
    buffer: readFileSync(path.join(import.meta.dirname, "../fixtures", file.name)),
  }));
  await page.locator('input[type="file"]').setInputFiles(files);
  for (const file of files) {
    await expect(
      page.getByRole("button", { name: `Remove ${file.name}`, exact: true }),
    ).toBeVisible();
  }
  await captureScreenshot(page, testInfo, "excel-attachments-ready");
  await composer.fill("Here are the current statements");
  await composer.press("Enter");
  await expect(
    page.getByTestId("transcript").getByText("Here are the current statements", { exact: true }),
  ).toBeVisible();
  const artifacts = await rpc<Artifact[]>(page, "artifacts/list", { botId: activeBotId(page) });
  for (const [index, file] of files.entries()) {
    const artifact = artifacts.find((item) => item.name === file.name);
    expect(artifact).toBeDefined();
    expect(artifact?.mimeType).toBe(
      [
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ][index],
    );
    const stored = await rpc<ArtifactWithContent>(page, "artifacts/getById", {
      artifactId: artifact!.id,
    });
    expect(stored.contentBase64).toBe(file.buffer.toString("base64"));
  }
});

test("only matching workbook bytes are published and downloads can recover", async ({ page }) => {
  await signup(
    page,
    `checked-workbook-${Date.now()}@rakazo.test`,
    "password12",
    "Workbook Delivery",
  );
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  const bytes = readFileSync(path.join(import.meta.dirname, "../fixtures/statement.xlsx"));
  const sha = createHash("sha256").update(bytes).digest("hex");

  async function send(text: string) {
    const sent = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/rpc/threads/send",
    );
    await composer.fill(text);
    await composer.press("Enter");
    const response = await sent;
    expect(response.ok()).toBe(true);
    const { json } = (await response.json()) as { json: { runId: string } };
    expect(json.runId).toBeTruthy();
    await expect(page.getByTestId("transcript").getByText(text, { exact: true })).toBeVisible();
    return json.runId;
  }
  async function waitFinished(runId: string) {
    await expect
      .poll(async () => {
        const state = await rpc<{
          activeRuns: { id: string }[];
          messages: { role: string; runId?: string }[];
        }>(page, "threads/get", { botId });
        return (
          state.messages.some((message) => message.role === "user" && message.runId === runId) &&
          !state.activeRuns.some((run) => run.id === runId)
        );
      })
      .toBe(true);
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  }
  await page.locator('input[type="file"]').setInputFiles({
    name: "Synthetic roster input.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: bytes,
  });
  await waitFinished(await send("Synthetic workbook for the delivery test"));
  const files = await rpc<Artifact[]>(page, "artifacts/list", { botId });
  const input = files.find(({ name }) => name === "Synthetic roster input.xlsx");
  expect(input).toBeDefined();
  const storedPath = `attachments/${input!.id}.xlsx`;
  const fileName = "Verified draft roster.xlsx";
  const card = page.getByRole("button", { name: new RegExp("Verified draft roster") });
  const rejectedRun = await send(
    `attach checked workbook ${storedPath} with sha256 ${"0".repeat(64)}`,
  );
  await waitFinished(rejectedRun);
  await expect(card).toHaveCount(0);
  expect(await rpc<Artifact[]>(page, "artifacts/list", { botId })).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name: fileName })]),
  );

  const publishedRun = await send(`attach checked workbook ${storedPath} with sha256 ${sha}`);
  expect(publishedRun).not.toBe(rejectedRun);
  await expect(card).toBeVisible();
  await page.route("**/rpc/artifacts/get", (route) => route.abort("connectionclosed"));
  await card.click();
  await expect(page.getByRole("alert")).toContainText(`Could not download ${fileName}`);
  await page.unroute("**/rpc/artifacts/get");
  const download = page.waitForEvent("download");
  await card.click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe(fileName);
  expect(readFileSync((await saved.path())!)).toEqual(bytes);
  await expect(
    page.getByRole("alert").filter({ hasText: `Could not download ${fileName}` }),
  ).toHaveCount(0);
});
