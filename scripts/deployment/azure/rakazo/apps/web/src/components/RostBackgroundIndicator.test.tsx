// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RostBackgroundIndicator } from "./RostBackgroundIndicator";

const read = vi.hoisted(() => vi.fn());
vi.mock("../lib/rpc", () => ({ rpc: { routines: { rostBackgroundActivity: read } } }));

let host: HTMLDivElement;
let root: Root;
let hidden = false;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  read.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function render(botId = "bot", spaceId = "space") {
  await act(async () => root.render(<RostBackgroundIndicator botId={botId} spaceId={spaceId} />));
}
async function tick() {
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
}

it("shows the independent accessible indicator, then stopping, then clears on completion", async () => {
  read.mockResolvedValueOnce({ phase: "running" }).mockResolvedValueOnce({ phase: "stopping" })
    .mockResolvedValue({ phase: null });
  await render();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Roster running in background");
  expect(host.querySelector("svg")?.classList.contains("motion-safe:animate-pulse")).toBe(true);
  expect(read).toHaveBeenCalledWith({ botId: "bot" }, expect.objectContaining({ context: { spaceId: "space" } }));
  await tick();
  expect(host.textContent).toBe("Roster stopping");
  expect(host.querySelector("svg")?.classList.contains("motion-safe:animate-pulse")).toBe(false);
  await tick();
  expect(host.textContent).toBe("");
});

it("suspends reads while hidden and clears stale status on a read error", async () => {
  read.mockResolvedValueOnce({ phase: "running" }).mockRejectedValue(new Error("offline"));
  await render();
  await act(async () => { hidden = true; document.dispatchEvent(new Event("visibilitychange")); });
  await tick();
  expect(read).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("");
  await act(async () => { hidden = false; document.dispatchEvent(new Event("visibilitychange")); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("");
});

it("cannot show a delayed reply from a previous bot or space", async () => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ phase: null });
  await render();
  const { signal } = read.mock.calls[0]![1];
  await render("other", "other-space");
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ phase: "running" }));
  expect(host.textContent).toBe("");
});
