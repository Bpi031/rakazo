import type { Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

export function pageZoom(page: Page) {
  return page.evaluate(() => ({
    width: window.innerWidth,
    scale: window.visualViewport?.scale ?? 1,
  }));
}

export async function wheelSheetZoom(page: Page, sheet: Locator, marker: Locator) {
  const viewport = await pageZoom(page);
  const original = (await marker.boundingBox())!.width;
  await sheet.hover({ position: { x: 100, y: 60 } });
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -120);
  } finally {
    await page.keyboard.up("Control");
  }
  await expect
    .poll(async () => Number(await sheet.getAttribute("data-sheet-zoom")))
    .toBeGreaterThan(1.1);
  await expect
    .poll(async () => (await marker.boundingBox())?.width ?? 0)
    .toBeGreaterThan(original * 1.1);
  expect(await pageZoom(page)).toEqual(viewport);
}

export async function pinchSheetZoom(page: Page, sheet: Locator, marker: Locator) {
  const viewport = await pageZoom(page);
  const original = (await marker.boundingBox())!.width;
  const area = await sheet.boundingBox();
  if (!area) throw new Error("Sheet viewport is not visible");
  const x = Math.round(area.x + area.width / 2);
  const y = Math.round(area.y + Math.min(area.height / 2, 85));
  const input = await page.context().newCDPSession(page);
  try {
    const span = (gap: number) => [
      { x: x - gap, y, id: 1 },
      { x: x + gap, y, id: 2 },
    ];
    await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: span(30) });
    for (const gap of [36, 42, 48]) {
      await input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: span(gap) });
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await input.detach();
  }
  await expect
    .poll(async () => Number(await sheet.getAttribute("data-sheet-zoom")))
    .toBeGreaterThan(1.3);
  await expect
    .poll(async () => (await marker.boundingBox())?.width ?? 0)
    .toBeGreaterThan(original * 1.2);
  expect(await pageZoom(page)).toEqual(viewport);
}

export async function swipeSheetLeft(page: Page, sheet: Locator) {
  const offset = await sheet.evaluate((element) => element.scrollLeft);
  const zoom = await sheet.getAttribute("data-sheet-zoom");
  const viewport = await pageZoom(page);
  const area = await sheet.boundingBox();
  if (!area) throw new Error("Sheet viewport is not visible");
  const x = Math.round(area.x + area.width * 0.8);
  const y = Math.round(area.y + Math.min(area.height / 2, 95));
  const input = await page.context().newCDPSession(page);
  try {
    await input.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, id: 1 }],
    });
    for (const delta of [20, 50, 80, 105]) {
      await input.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x - delta, y, id: 1 }],
      });
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await input.detach();
  }
  await expect.poll(() => sheet.evaluate((element) => element.scrollLeft)).toBeGreaterThan(offset);
  await expect(sheet).toHaveAttribute("data-sheet-zoom", zoom!);
  expect(await pageZoom(page)).toEqual(viewport);
}
