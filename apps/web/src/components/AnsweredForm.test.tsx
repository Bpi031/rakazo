// @vitest-environment jsdom

import type { QuestionForm } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { AnsweredForm, answeredFields } from "./AnsweredForm";
import { questionFormMarkdown } from "./QuestionFormPrompt";

const form = {
  schema: "rakazo/question-form/v1" as const,
  fields: [
    {
      id: "choice",
      label: "Saturday rounds",
      type: "choice" as const,
      required: true,
      options: ["Respect mandatory restrictions", "Keep existing rule"],
    },
  ],
};
const answer = JSON.stringify({
  schema: "rakazo/question-answer/v1",
  values: { choice: form.fields[0]!.options[0] },
});
it("decodes recorded labels and selected values without changing the protocol answer", () => {
  expect(answeredFields(form, answer)).toEqual([
    { id: "choice", label: "Saturday rounds", value: "Respect mandatory restrictions" },
  ]);
  expect(JSON.parse(answer).schema).toBe("rakazo/question-answer/v1");
});
it.each([
  "not-json",
  '{"schema":"wrong","values":{}}',
  JSON.stringify({ schema: "rakazo/question-answer/v1", values: { choice: "forged" } }),
])("does not display malformed raw JSON %s", (bad) => {
  expect(answeredFields(form, bad)).toBeNull();
});
it("renders human text and escapes text content", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () =>
    root.render(<AnsweredForm question="Decision" form={form} answer={answer} />),
  );
  expect(host.textContent).toContain("Respect mandatory restrictions");
  expect(host.textContent).not.toContain("rakazo/question-answer");
  await act(async () => root.unmount());
});

it("renders Markdown comparison details but leaves recorded labels and free-text answers literal", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const fields: QuestionForm = {
    ...form,
    fields: [{ id: "note", label: "Review **note**", type: "text", required: true }],
  };
  const note = "**Use Word** <em>for December</em>";
  const recorded = JSON.stringify({ schema: "rakazo/question-answer/v1", values: { note } });
  const question = [
    "### Compare leave sources",
    "",
    "| Source | Days |",
    "| --- | --- |",
    "| Excel | 2 |",
    "| Word | 3 |",
  ].join("\n");

  await act(async () => {
    root.render(<AnsweredForm question={question} form={fields} answer={recorded} />);
  });
  expect(host.querySelector(".rk-chat-markdown h3")?.textContent).toBe("Compare leave sources");
  expect(host.querySelector(".rk-chat-markdown table tbody")?.textContent).toContain("Word");
  expect(host.querySelector("dt")?.textContent).toBe("Review **note**");
  expect(host.querySelector("dd")?.textContent).toBe(note);
  expect(host.querySelector("dd em, dd strong")).toBeNull();
  await act(async () => root.unmount());
});

it("renders archived compact questions as a list with code and nested facts", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const question =
    "Confirm three decisions: 1. **Coverage**: Keep the current target. " +
    "2. **Boundary**: Compare `earlier` and `later`. " +
    "3. **Leave sources**: - Spreadsheet: `day 4` - Form: `day 6`";
  await act(async () =>
    root.render(<AnsweredForm question={question} form={form} answer={answer} />),
  );
  expect(Array.from(host.querySelectorAll("ol > li strong"), (el) => el.textContent)).toEqual([
    "Coverage",
    "Boundary",
    "Leave sources",
  ]);
  expect(Array.from(host.querySelectorAll("ol > li > ul > li"), (el) => el.textContent)).toEqual([
    "Spreadsheet: day 4",
    "Form: day 6",
  ]);
  expect(host.querySelector("code")?.textContent).toBe("earlier");
  expect(host.querySelector("dd")?.textContent).toBe("Respect mandatory restrictions");
  await act(async () => root.unmount());
});

it.each([
  "Review 1. **this example** and 2. **the next one** in the same sentence.",
  "Check the literal `example: 1. **A** 2. **B**` before answering.",
  "Items: 1. **Coverage** and 3. **Leave**",
  "Details:\n\n1. **Coverage**\n2. **Leave**",
])("keeps ordinary Markdown unchanged: %s", (question) => {
  expect(questionFormMarkdown(question)).toBe(question);
});
