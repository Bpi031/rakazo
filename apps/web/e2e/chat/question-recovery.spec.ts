import { expect, test, type Page } from "@playwright/test";
import { activeBotId, completeOnboarding, rpc, signup } from "../helpers/helpers";

async function openWaitingQuestion(page: Page, prefix: string) {
  await signup(page, `${prefix}-${Date.now()}@rakazo.test`, "password12", "Question Recovery");
  await completeOnboarding(page);
  const botId = activeBotId(page);
  const composer = page.getByRole("combobox", { name: /Message/ });
  await composer.fill("pick from these cities with tappable choices");
  await composer.press("Enter");
  await expect
    .poll(async () => {
      const snapshot = await rpc<{ run?: { status: string } }>(page, "threads/get", { botId });
      return snapshot.run?.status;
    })
    .toBe("waiting_input");
  return botId;
}

test("an answer saved before the response disconnect is reconciled without resubmitting", async ({
  page,
  context,
}) => {
  await openWaitingQuestion(page, "question-recovery");

  // Model a second tab with a stalled live stream but working request/response reads.
  const waitingTab = await context.newPage();
  let releaseFeed = () => {};
  const feed = new Promise<void>((resolve) => {
    releaseFeed = resolve;
  });
  try {
    await waitingTab.route("**/rpc/threads/subscribe", async (route) => {
      await feed;
      await route.abort().catch(() => undefined);
    });
    let attempts = 0;
    let commitStatus: number | undefined;
    await waitingTab.route("**/rpc/threads/answer", async (route) => {
      attempts += 1;
      const response = await route.fetch({ maxRetries: 0 });
      commitStatus = response.status();
      await route.abort("connectionclosed");
    });
    await waitingTab.goto(page.url());
    const question = waitingTab.getByTestId("choice-question-card").filter({
      hasText: "Which city should I use?",
    });
    await question.getByRole("radio", { name: "Seoul" }).check();
    await question.getByRole("button", { name: "Continue", exact: true }).click();
    await expect.poll(() => commitStatus).toBe(200);
    await expect(question).toHaveCount(0);
    const answered = waitingTab.getByTestId("question-card").filter({
      hasText: "Which city should I use?",
    });
    await expect(answered).toContainText("Seoul");
    await expect(answered.getByRole("button", { name: "Seoul" })).toBeDisabled();
    expect(attempts).toBe(1);
  } finally {
    releaseFeed();
    await waitingTab.close();
  }
});

test("two concurrent answers save one choice and both tabs converge", async ({ page, context }) => {
  const botId = await openWaitingQuestion(page, "question-race");
  const second = await context.newPage();
  let release = () => {};
  const bothRequests = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await second.goto(page.url());
    const cards = [page, second].map((tab) =>
      tab.getByTestId("choice-question-card").filter({ hasText: "Which city should I use?" }),
    );
    await cards[0]!.getByRole("radio", { name: "Seoul" }).check();
    await cards[1]!.getByRole("radio", { name: "Toronto" }).check();
    const requests: string[] = [];
    for (const tab of [page, second]) {
      await tab.route("**/rpc/threads/answer", async (route) => {
        requests.push(route.request().postDataJSON().json.answer);
        if (requests.length === 2) release();
        await bothRequests;
        await route.continue();
      });
    }
    const replies = [page, second].map((tab) =>
      tab.waitForResponse((res) => new URL(res.url()).pathname === "/rpc/threads/answer"),
    );
    await Promise.all(
      cards.map((card) => card.getByRole("button", { name: "Continue", exact: true }).click()),
    );
    const statuses = (await Promise.all(replies)).map((res) => res.status());
    expect([...statuses].sort()).toEqual([200, 409]);
    expect([...requests].sort()).toEqual(["choice-2", "choice-3"]);
    const winner = statuses[0] === 200 ? "Seoul" : "Toronto";
    const continued = `done. i handled: Selected choice ${statuses[0] === 200 ? "choice-2" : "choice-3"}: ${winner}`;
    for (const tab of [page, second]) {
      const answered = tab.getByTestId("question-card").filter({
        hasText: "Which city should I use?",
      });
      await expect(answered.getByRole("button", { name: winner })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }
    await expect
      .poll(async () => {
        const { messages } = await rpc<{
          messages: Array<{ blocks: Array<{ kind: string; text?: string }> }>;
        }>(page, "threads/messages", { botId });
        return messages
          .flatMap((message) => message.blocks)
          .filter((item) => item.kind === "text" && item.text?.includes(continued)).length;
      })
      .toBe(1);
  } finally {
    release();
    await second.close();
  }
});
