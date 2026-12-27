// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { MessageView } from "./message-view";

const skills = vi.hoisted(() => ({
  updateDraft: vi.fn(async () => ({})),
  save: vi.fn(async () => ({})),
  testRun: vi.fn(async () => ({ runId: "run" })),
}));
vi.mock("../../../lib/query/rpc", () => ({ rpc: { skills, artifacts: { get: vi.fn() } } }));

vi.mock("@lingui/core/macro", () => ({
  plural: (count: number, forms: { one: string; other: string }) =>
    (count === 1 ? forms.one : forms.other).replace("#", String(count)),
}));

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type PeerBot = ComponentProps<typeof MessageView>["peerBot"];
const missingBot: PeerBot = () => undefined;
const existingBot: PeerBot = () => ({ color: "orange" });

it("points repeated approval notices at the actual review instead of rendering a second form", () => {
  const jump = vi.fn();
  renderView("bot", [{ kind: "policy_approval", reviewId: "b".repeat(64), botId: "parent" }], {
    decisionDisplay: { latest: "current-review" },
    onJumpToMessage: jump,
  });
  act(() => container.querySelector("button")!.click());
  expect(jump).toHaveBeenCalledWith("current-review");
  expect(container.querySelector("input")).toBeNull();
});
it("uses previous policy cards as a display hint only for bots without profiles", () => {
  const blocks = [{ kind: "text" as const, text: "Check `Round`." }];
  renderView("bot", blocks, { hasPolicyHistory: true });
  expect(container.querySelector("code")).toBeNull();
  renderView("bot", blocks, {
    hasPolicyHistory: true,
    peerBot: () => ({ color: "orange", profile: "general" }),
  });
  expect(container.querySelector("code")?.textContent).toBe("Round");
});

it("uses roster prose for questions but preserves approval text verbatim", () => {
  const text = "Use `Round` in `workspace/jan/draft.rost`?";
  const question = { kind: "ask" as const, status: "pending" as const, text };
  const props = { peerBot: () => ({ color: "orange", profile: "roster" as const }) };
  renderView("bot", [question], props);
  expect(container.textContent).toContain("Use Round in draft.rost?");
  expect(container.querySelector("code")).toBeNull();
  renderView("bot", [{ ...question, approvalEffectId: "effect-1" }], props);
  expect(container.textContent).toContain("workspace/jan/draft.rost");
  expect(container.querySelector("code")?.textContent).toBe("Round");
});

it("folds only whole inline checksums and preserves their exact values on demand", () => {
  const digest = "ab".repeat(32);
  const value = `workbook_sha256: ${digest}`;
  renderView("bot", [{ kind: "text", text: `Checked \`${value}\`\n\n\`\`\`\n${digest}\n\`\`\`` }], {
    hasPolicyHistory: true,
  });
  const source = container.querySelector<HTMLButtonElement>("p button[aria-expanded]");
  expect(source?.textContent).not.toContain(digest);
  expect(container.querySelector("pre code")?.textContent?.trim()).toBe(digest);
  act(() => source?.click());
  expect(source?.textContent).toBe(value);
});

it("shortens plain references in roster prose without editing the message, code or links", () => {
  const digest = "a7".repeat(32);
  const path = "workspace/jan/policy.rost:909";
  const text = [
    "Use **workspace/jan/policy.rost:909** and /home/rakazo/workspace/jan/Ward.xlsx.",
    "",
    "- See " + path + ", then ./workspace/jan/draft.docx.",
    "- 未批准（workspace/排班/一月.rost:23）。",
    "- SHA-256: " + digest,
    "",
    "[**workspace/jan/attachment.xlsx**](https://example.org/workspace/source.xlsx)",
    "",
    "`rost check workspace/jan/policy.rost`",
    "",
    "    rost check workspace/jan/policy.rost",
  ].join("\n");
  const blocks = [{ kind: "text" as const, text }];
  const roster = { peerBot: () => ({ color: "orange", profile: "roster" as const }) };
  renderView("bot", blocks, roster);
  expect(container.textContent).toContain("Use policy.rost and Ward.xlsx.");
  expect(container.textContent).toContain("See policy.rost, then draft.docx.");
  expect(container.textContent).toContain("未批准（一月.rost）。");
  expect(container.textContent).not.toContain(digest);
  expect(container.textContent).toContain("workspace/jan/attachment.xlsx");
  expect(container.querySelector("a button, pre button")).toBeNull();
  expect(container.textContent?.match(/rost check workspace\/jan\/policy\.rost/g)).toHaveLength(2);
  const first = container.querySelector<HTMLButtonElement>("strong button");
  expect(first?.title).toBe(path);
  act(() => first?.click());
  expect(first?.textContent).toBe(path);
  expect(container.querySelector("li button")?.textContent).toBe("policy.rost");
  expect(blocks[0]?.text).toBe(text);
  renderView("bot", blocks, { peerBot: () => ({ color: "orange", profile: "general" }) });
  expect(container.textContent).toContain(digest);
  expect(container.querySelector("strong")?.textContent).toBe(path);
});

it("leaves ambiguous path fragments alone in streaming roster updates", () => {
  const text =
    "See workspace/draft.rost/notes, id=" + "a".repeat(64) + " and workspace/file.xlsx?mode=read.";
  renderView("bot", [{ kind: "progress", text }], { hasPolicyHistory: true });
  expect(container.textContent).toContain(text);
});

it("keeps roster explanations readable and reveals the exact source on request", () => {
  const path = "workspace/jan2027/revisions/month.rost:909";
  const text = `**Minimum**: \`>= 1\` \`Cardiac\` doctor on \`Round\` (\`${path}\`).`;
  const blocks = [{ kind: "text" as const, text }];
  renderView("bot", blocks);
  expect(container.querySelector("strong")?.textContent).toBe("Minimum");
  expect(container.querySelector("code")).toBeNull();
  expect(container.textContent).toContain(">= 1 Cardiac doctor on Round (month.rost).");
  const source = container.querySelector<HTMLButtonElement>("button[aria-expanded][title]");
  expect(source?.title).toBe(path);
  act(() => source?.click());
  expect(source?.textContent).toBe(path);
  act(() => source?.click());
  expect(source?.textContent).toBe("month.rost");

  renderView("bot", blocks, { peerBot: () => ({ color: "orange", profile: "general" }) });
  expect(container.querySelectorAll("code")).toHaveLength(4);
  expect(container.textContent).toContain(path);
});

it("renders a roster bot's ordinary reply and progress as prose but preserves commands and links", () => {
  const props = { peerBot: () => ({ color: "orange", profile: "roster" as const }) };
  renderView("bot", [{ kind: "progress", text: "Checking `AC1`" }], props);
  expect(container.textContent).toContain("Checking AC1");
  expect(container.querySelector("code")).toBeNull();
  const text = [
    "- `AC1` on `9am-1pm`",
    "- `/home/rakazo/workspace/reports/January roster.xlsx`",
    "- [`workspace/report.xlsx`](https://example.org)",
    "",
    "```sh",
    "rost check workspace/month.rost",
    "```",
  ].join("\n");
  renderView("bot", [{ kind: "text", text }], props);
  expect(container.querySelector("li")?.textContent).toBe("AC1 on 9am-1pm");
  expect(container.textContent).toContain("January roster.xlsx");
  expect(container.textContent).not.toContain("/home/rakazo");
  expect(container.querySelector("pre code")?.textContent?.trim()).toBe(
    "rost check workspace/month.rost",
  );
  expect(container.querySelector("a button")).toBeNull();
  expect(container.textContent).toContain("workspace/report.xlsx");
});

it("does not hide a comparison, a command, or a user-supplied source path", () => {
  const compare = "workspace/old.rost vs workspace/new.rost";
  const cmd = "rost check workspace/new.rost";
  const blocks = [{ kind: "text" as const, text: `\`${compare}\` and \`${cmd}\`` }];
  renderView("bot", blocks);
  expect(container.textContent).toContain(compare);
  expect(container.textContent).toContain(cmd);
  renderView("user", [{ kind: "text", text: "`workspace/jan/new.rost`" }], {
    peerBot: () => ({ color: "orange", profile: "roster" }),
  });
  expect(container.textContent).toContain("workspace/jan/new.rost");
});

const planner = (status: "created" | "archived" | "deleted" = "created") => ({
  kind: "child_bot" as const,
  botId: "child",
  name: "Planner",
  status,
});

function renderView(
  role: ThreadMessage["role"],
  blocks: ThreadMessage["blocks"],
  props: Partial<ComponentProps<typeof MessageView>> = {},
) {
  const message: ThreadMessage = {
    id: "message",
    threadId: "thread",
    seq: 1,
    role,
    createdAt: new Date().toISOString(),
    blocks,
  };
  act(() =>
    root.render(
      <MessageView
        rpc={rpc}
        artifactTarget={{ botId: "parent" }}
        canAnswer={false}
        canDismiss={false}
        message={message}
        onAnswer={vi.fn()}
        onOpenBot={vi.fn()}
        onOpenPeerMessages={vi.fn()}
        peerBot={existingBot}
        onRefresh={vi.fn()}
        onBotChanged={vi.fn()}
        onAddRoutine={vi.fn()}
        voiceReady={false}
        speaking={false}
        callHoldsSpeaker={false}
        onSpeak={vi.fn()}
        onOpenComputer={vi.fn()}
        onReleaseComputer={vi.fn()}
        showToolActivity={false}
        onReply={vi.fn()}
        onMarkUnread={vi.fn()}
        onReact={vi.fn()}
        {...props}
      />,
    ),
  );
}

function renderMessage(
  blocks: ThreadMessage["blocks"],
  peerBot: PeerBot,
  mentions?: ReturnType<typeof planner>[],
) {
  const onOpenBot = vi.fn();
  renderView("bot", blocks, { mentions, onOpenBot, peerBot });
  const mention = container.querySelector<HTMLElement>('[data-testid="bot-mention"]')!;
  act(() => mention.click());
  return { mention, onOpenBot };
}

it("keeps a received peer marker off the user's side while user replies align to the end", () => {
  renderView("user", [
    { kind: "bot_message_received", fromBotId: "peer", fromBotName: "Atlas", text: "Done." },
  ]);
  const chip = container.querySelector('[data-testid="peer-receipt-chip"]');
  expect(chip?.textContent).toBe("Message from Atlas");
  expect(chip?.closest(".items-end")).toBeNull();

  renderView("user", [{ kind: "text", text: "Thanks." }]);
  expect(container.querySelector(".items-end")?.textContent).toContain("Thanks.");
});

it("names a new bot inline in the reply, in its color", () => {
  const { mention, onOpenBot } = renderMessage(
    [{ kind: "text", text: "Planner is ready." }],
    existingBot,
    [planner()],
  );
  const bubble = container.querySelector('[data-testid="message-bot-bubble"]');
  expect(bubble?.contains(mention)).toBe(true);
  expect(bubble?.textContent).toBe("Planner is ready.");
  expect(mention.tagName).toBe("BUTTON");
  expect(mention.querySelector("span[dir]")?.getAttribute("style")).toContain("color");
  expect(onOpenBot).toHaveBeenCalledWith("child");
});

it("puts the bot first when the reply does not name it", () => {
  renderMessage([{ kind: "text", text: "Ready when you are." }], existingBot, [planner()]);
  expect(container.querySelector('[data-testid="message-bot-bubble"]')?.textContent).toBe(
    "Planner Ready when you are.",
  );
});

it.each([
  ["no longer exists", "created", missingBot],
  ["was deleted", "deleted", existingBot],
] as const)("keeps the name without color or link when the bot %s", (_, status, peerBot) => {
  const { mention, onOpenBot } = renderMessage(
    [{ kind: "text", text: "Planner is gone." }],
    peerBot,
    [planner(status)],
  );
  expect(mention.textContent).toBe("Planner");
  expect(mention.tagName).toBe("SPAN");
  expect(mention.querySelector("span[dir]")?.getAttribute("style")).toBeNull();
  expect(onOpenBot).not.toHaveBeenCalled();
});

it("shows an announcement with no reply yet on its own", () => {
  const { mention, onOpenBot } = renderMessage([planner()], existingBot);
  expect(mention.textContent).toBe("Planner");
  expect(onOpenBot).toHaveBeenCalledWith("child");
});

it("names the bot once across a reply's text blocks", () => {
  renderMessage(
    [
      { kind: "text", text: "Setting up." },
      { kind: "text", text: "Planner is ready." },
    ],
    existingBot,
    [planner()],
  );
  expect(container.querySelectorAll('[data-testid="bot-mention"]')).toHaveLength(1);
  expect(container.textContent).toContain("Setting up.");
  expect(container.textContent).toContain("Planner is ready.");
});

it("keeps an edit made after a save when the saved status arrives late", async () => {
  const draft = {
    kind: "skill_draft" as const,
    skillId: "skill",
    name: "Weekly report",
    goal: "Send the weekly report",
    playbook: {
      whenToUse: "Fridays",
      inputs: [],
      steps: ["Collect"],
      howToCheck: "",
      whatToReturn: "",
      approvalBoundaries: "",
      failureHandling: "",
    },
    status: "draft" as const,
  };
  const render = (block: typeof draft | (Omit<typeof draft, "status"> & { status: "saved" })) =>
    root.render(
      <MessageView
        rpc={rpc}
        artifactTarget={{ botId: "parent" }}
        canAnswer={false}
        canDismiss={false}
        message={{
          id: "message",
          threadId: "thread",
          seq: 1,
          role: "bot",
          createdAt: new Date().toISOString(),
          blocks: [block],
        }}
        onAnswer={vi.fn()}
        onOpenBot={vi.fn()}
        onOpenPeerMessages={vi.fn()}
        peerBot={existingBot}
        onRefresh={() => Promise.reject(new Error("offline"))}
        onBotChanged={vi.fn()}
        onAddRoutine={vi.fn()}
        voiceReady={false}
        speaking={false}
        callHoldsSpeaker={false}
        onSpeak={vi.fn()}
        onOpenComputer={vi.fn()}
        onReleaseComputer={vi.fn()}
        showToolActivity={false}
        onReply={vi.fn()}
        onMarkUnread={vi.fn()}
        onReact={vi.fn()}
      />,
    );
  act(() => render(draft));
  const card = container.querySelector('[data-testid="skill-draft-card"]')!;
  const button = () => card.querySelector("button")!;
  await act(async () => button().click());
  expect(button().textContent).toBe("Saved");

  const input = card.querySelector("input")!;
  const type = (value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  type("Edited");
  act(() => render({ ...draft, status: "saved" }));

  expect(input.value).toBe("Edited");
  expect(button().textContent).toBe("Save");

  // A different skill always loads its own fields.
  act(() => render({ ...draft, skillId: "other", name: "Other" }));
  expect(card.querySelector("input")!.value).toBe("Other");

  // A second save is not undone when the first save's status arrives after it.
  await act(async () => button().click());
  type("Newer");
  await act(async () => button().click());
  act(() => render({ ...draft, skillId: "other", name: "Other", status: "saved" }));
  expect(input.value).toBe("Newer");
  expect(button().textContent).toBe("Saved");
});

const ana = { id: "user-a", name: "Ana" };
const authored: ThreadMessage = {
  id: "message",
  threadId: "thread",
  seq: 1,
  role: "user",
  author: ana,
  blocks: [{ kind: "text", text: "Book the table" }],
  createdAt: new Date().toISOString(),
};

function renderAuthored(message: ThreadMessage, meId = "user-b") {
  renderView(message.role, message.blocks, { message, meId });
  const bubble = container.querySelector<HTMLElement>('[data-testid="message-user-bubble"]');
  if (!bubble?.parentElement) throw new Error("user bubble missing");
  return { bubble, row: bubble.parentElement };
}

it("names someone else's message and keeps it on the people side", () => {
  const { bubble, row } = renderAuthored(authored);

  expect(container.textContent).toBe("AnaBook the table");
  expect(row.className).toContain("justify-end");
  expect(bubble.className).toContain("bg-muted");
  expect(bubble.className).not.toContain("bg-chat-user");
});

function actionsLabel() {
  return container
    .querySelector('[role="group"][aria-label^="Message actions"]')
    ?.getAttribute("aria-label");
}

it("names the sender in another person's message actions", () => {
  renderAuthored(authored);

  expect(actionsLabel()).toContain("Ana");
});

it("leaves my own message actions without a sender name", () => {
  renderAuthored(authored, ana.id);

  expect(actionsLabel()).toMatch(/^Message actions, /);
  expect(actionsLabel()).not.toContain("Ana");
});

it("keeps my own message unnamed on the right", () => {
  const { bubble, row } = renderAuthored(authored, ana.id);

  expect(container.textContent).toBe("Book the table");
  expect(row.className).toContain("justify-end");
  expect(bubble.className).toContain("bg-chat-user");
});

it("names the person a reply quotes instead of saying You", () => {
  renderAuthored({
    ...authored,
    author: undefined,
    replyToMessageId: "parent",
    replyPreview: { role: "user", author: ana, text: "Find us a restaurant" },
  });

  expect(container.querySelector('[data-testid="reply-parent-preview"]')?.textContent).toContain(
    "Ana: Find us a restaurant",
  );
});

function readAloudItem() {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent === "Read aloud",
  );
}

async function openMore() {
  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="More"]');
  await act(async () => trigger?.click());
}

it("reads the message aloud from its menu", async () => {
  const onSpeak = vi.fn();
  renderView("bot", [{ kind: "text", text: "Hello" }], { onSpeak, voiceReady: true });
  await openMore();
  await act(async () => readAloudItem()?.click());
  expect(onSpeak).toHaveBeenCalledTimes(1);
  expect(onSpeak.mock.calls[0]?.[0]).toMatchObject({ id: "message" });
});

it("disables starting a read while a call holds the speaker, keeping stop available", async () => {
  renderView("bot", [{ kind: "text", text: "Hello" }], {
    voiceReady: true,
    callHoldsSpeaker: true,
  });
  await openMore();
  expect(readAloudItem()?.getAttribute("aria-disabled")).toBe("true");

  const onSpeak = vi.fn();
  renderView("bot", [{ kind: "text", text: "Hello" }], {
    voiceReady: true,
    callHoldsSpeaker: true,
    speaking: true,
    onSpeak,
  });
  const stop = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Stop reading aloud"]',
  );
  act(() => stop?.click());
  expect(onSpeak).toHaveBeenCalledTimes(1);
});

it("opens one counted peer line without an inline reply toggle", () => {
  const open = vi.fn();
  renderView(
    "bot",
    [{ kind: "bot_message_sent", toBotId: "peer", toBotName: "Researcher", text: "Request" }],
    {
      peerExchange: {
        peerBotId: "peer",
        peerBotName: "Researcher",
        count: 3,
        direction: "sent",
      },
      onOpenPeerMessages: open,
    },
  );
  const line = container.querySelector<HTMLButtonElement>('[data-testid="peer-receipt-chip"]');
  expect(line?.getAttribute("aria-label")).toBe("3 messages with Researcher");
  expect(container.querySelector('[data-testid="peer-replies-toggle"]')).toBeNull();
  act(() => line?.click());
  expect(open).toHaveBeenCalledWith({ peerBotId: "peer", peerBotName: "Researcher" });
});

it("sends a settings Undo through the chat's space client", async () => {
  const spaceRpc = { bots: { update: vi.fn(async () => ({})) } };
  renderView(
    "bot",
    [
      {
        kind: "ask",
        text: "Settings updated",
        status: "answered",
        settingsUpdate: {
          botId: "bot-1",
          before: { modelProvider: null, modelId: null, thinkingLevel: null },
          after: { modelProvider: "google", modelId: "gemini-3.8-flash", thinkingLevel: "high" },
        },
      },
    ],
    { rpc: spaceRpc as never },
  );
  const undo = [...container.querySelectorAll("button")].find((b) => b.textContent === "Undo");
  await act(async () => undo?.click());
  expect(spaceRpc.bots.update).toHaveBeenCalledTimes(1);
});

it("stops a background helper from its saved running card, never a turn's live one", () => {
  const spaceRpc = { threads: { stopHelper: vi.fn(async () => ({ ok: true })) } };
  const helper = (id: string): ThreadMessage => ({
    id,
    threadId: "thread",
    seq: 1,
    role: "bot",
    botId: "bot-1",
    createdAt: new Date().toISOString(),
    blocks: [{ kind: "subagent", agentId: id, name: "scout", task: "venues", status: "running" }],
  });
  const stopButton = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop");
  renderView("bot", [], { message: helper("subagent:live"), rpc: spaceRpc as never });
  expect(stopButton()).toBeUndefined();
  renderView("bot", [], { message: helper("card-1"), rpc: spaceRpc as never });
  act(() => stopButton()?.click());
  expect(spaceRpc.threads.stopHelper).toHaveBeenCalledExactlyOnceWith({
    botId: "bot-1",
    messageId: "card-1",
  });
});

it("draws a reply's pictures in one row instead of one under another", async () => {
  vi.mocked(rpc.artifacts.get).mockResolvedValue({
    contentBase64: btoa("image"),
    mimeType: "image/png",
  } as never);
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:image",
    revokeObjectURL: () => undefined,
  });
  renderView("bot", [
    { kind: "image", artifactId: "a", mimeType: "image/png", name: "a.png" },
    { kind: "image", artifactId: "b", mimeType: "image/png", name: "b.png" },
    { kind: "image", artifactId: "c", mimeType: "image/png", name: "c.png" },
  ]);
  await act(async () => {});
  const tiles = [...container.querySelectorAll('[aria-label^="Show "]')];
  expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual([
    "Show a.png",
    "Show b.png",
    "Show c.png",
  ]);
  expect(new Set(tiles.map((tile) => tile.parentElement)).size).toBe(1);
});
