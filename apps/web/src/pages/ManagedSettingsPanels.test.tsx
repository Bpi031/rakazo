// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../lib/query/query-root.test-support";

const mocks = vi.hoisted(() => ({ list: vi.fn(), bots: vi.fn(), update: vi.fn() }));
vi.mock("../lib/query/rpc", () => {
  const client = { models: { list: mocks.list }, bots: { list: mocks.bots, update: mocks.update } };
  return {
    rpc: client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
    withSpaceHeaders: () => ({}),
  };
});

import { ManagedMemoryPanel, ManagedModelsPanel } from "./ManagedSettingsPanels";

const mounted: Array<{ root: ReturnType<typeof createQueryRoot>; container: HTMLDivElement }> = [];
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
async function render(node: ReactNode, limits = { calls: 1000, output_tokens: 8192000 }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        resetsAt: 172800,
        models: [
          {
            model: "DeepSeek-V4.1-Flash",
            calls: 2,
            outputReserved: 16384,
            knownUsageCalls: 1,
            inputTokens: 200,
            outputTokens: 25,
            limits,
          },
        ],
      }),
    ),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createQueryRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(node));
  return container;
}
it("shows only provided models and saves an exact per-bot choice", async () => {
  mocks.list.mockResolvedValue([
    { id: "DeepSeek-V4.1-Flash", label: "DeepSeek 4.1 Flash" },
    { id: "GPT-6.1-Sol", label: "GPT 6.1 Sol" },
  ]);
  mocks.bots.mockResolvedValue([{ id: "b", name: "Roster", modelId: null }]);
  mocks.update.mockResolvedValue({ id: "b", name: "Roster", modelId: "GPT-6.1-Sol" });
  const container = await render(<ManagedModelsPanel />);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Model for Roster"]')!;
  expect(container.textContent).not.toContain("API key");
  expect(container.textContent).not.toContain("codex-foundry");
  await act(async () => select.click());
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (item) => item.textContent === "GPT 6.1 Sol",
  )!;
  await act(async () => option.click());
  expect(mocks.update).toHaveBeenCalledWith({
    botId: "b",
    modelProvider: "codex-foundry",
    modelId: "GPT-6.1-Sol",
    thinkingLevel: null,
  });
  expect(container.textContent).toContain("Active roster jobs are unchanged");
  expect(container.textContent).toContain("1 of 2 calls reported");
  expect(container.textContent).toContain("Provider fallback: Disabled");
});
it("shows metered usage without a false zero quota", async () => {
  mocks.list.mockResolvedValue([{ id: "DeepSeek-V4.1-Flash", label: "Test model" }]);
  mocks.bots.mockResolvedValue([]);
  const page = await render(<ManagedModelsPanel />, { calls: 0, output_tokens: 0 });
  expect(page.textContent).toContain("No local usage limits");
  expect(page.textContent).toContain("1 of 2 calls reported");
  expect(page.textContent).not.toContain("Limit reached");
  expect(page.textContent).not.toContain("/ Limit");
  expect(page.querySelector("tbody tr")?.children[1]?.textContent).toBe("2");
});
it("still shows an exhausted configured allowance", async () => {
  mocks.list.mockResolvedValue([{ id: "DeepSeek-V4.1-Flash", label: "Test model" }]);
  mocks.bots.mockResolvedValue([]);
  const page = await render(<ManagedModelsPanel />, { calls: 2, output_tokens: 50000 });
  expect(page.textContent).toContain("Limit reached");
  expect(page.textContent).not.toContain("No local usage limits");
});
it("does not expose provider-key inputs in native memory", async () => {
  const container = await render(<ManagedMemoryPanel />);
  expect(container.textContent).toContain("MEMORY.md Available");
  expect(container.querySelector("input")).toBeNull();
});
it("keeps errors actionable without raw backend details", async () => {
  mocks.list.mockRejectedValue(new Error("secret database path"));
  mocks.bots.mockResolvedValue([]);
  const container = await render(<ManagedModelsPanel />);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
  expect(container.textContent).not.toContain("secret database path");
});
