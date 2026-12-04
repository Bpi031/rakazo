// @vitest-environment jsdom
import type { QuestionForm } from "@rakazo/contracts";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../lib/query/query-root.test-support";
import { QuestionFormCard } from "./QuestionFormCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createQueryRoot>, host: HTMLDivElement;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
});
const form = {
  schema: "rakazo/question-form/v1" as const,
  fields: [
    {
      id: "kind",
      label: "Decision",
      type: "choice" as const,
      options: ["Review", "Keep"],
      required: true,
    },
    { id: "cost", label: "Cost", type: "number" as const, min: 0, max: 5, required: true },
    { id: "date", label: "Start date", type: "date" as const, required: true },
  ],
};
async function render(
  onAnswer: (s: string) => Promise<void>,
  value: QuestionForm = form,
  question = "Review these facts",
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createQueryRoot(host);
  await act(async () =>
    root.render(<QuestionFormCard question={question} form={value} onAnswer={onAnswer} />),
  );
}
const button = (text: string) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text)!;
async function choose(value: string) {
  const trigger = host.querySelector<HTMLElement>('[role="combobox"]')!;
  await act(async () => trigger.click());
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (item) => item.textContent === value,
  )!;
  await act(async () => option.click());
}
async function change(selector: string, value: string) {
  const el = host.querySelector(selector) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("renders the Markdown brief separately from literal field labels and choices", async () => {
  const onAnswer = vi.fn(async (_answer: string) => {});
  const label = "Date **policy**";
  const option = "Keep **both** sources";
  await render(
    onAnswer,
    { ...form, fields: [{ ...form.fields[0]!, label, options: [option, "Use Excel"] }] },
    "Confirm **leave sources**.\n\n1. Review the Excel file.\n2. Check the Word form.",
  );

  expect(host.querySelector("header strong")?.textContent).toBe("leave sources");
  expect(Array.from(host.querySelectorAll("header ol li"), (item) => item.textContent)).toEqual([
    "Review the Excel file.",
    "Check the Word form.",
  ]);
  expect(host.querySelector("label")?.textContent).toContain(label);
  await choose(option);
  expect(host.querySelector('[role="combobox"]')?.textContent).toContain(option);
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => button("Continue").click());
  expect(JSON.parse(onAnswer.mock.calls[0]![0]).values).toEqual({ kind: option });
});
it("waits quietly with no defaults and accepts a deliberate zero", async () => {
  const onAnswer = vi.fn(async (_answer: string) => {});
  await render(onAnswer);
  expect(button("Continue").disabled).toBe(true);
  expect(onAnswer).not.toHaveBeenCalled();
  await choose("Keep");
  await change('input[type="number"]', "0");
  await change('input[type="date"]', "2026-11-01");
  await act(async () => button("Answer later").click());
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => button("Answer questions").click());
  await act(async () => button("Continue").click());
  expect(onAnswer).toHaveBeenCalledTimes(1);
  expect(JSON.parse(onAnswer.mock.calls[0]![0])).toEqual({
    schema: "rakazo/question-answer/v1",
    values: { kind: "Keep", cost: 0, date: "2026-11-01" },
  });
});

it("shows compact decision headings as a list before the form is answered", async () => {
  const onAnswer = vi.fn(async (_answer: string) => {});
  await render(
    onAnswer,
    form,
    "Review: 1. **Coverage**: confirm quota. 2. **Dates**: check `May`.",
  );
  expect(host.querySelectorAll("header ol > li")).toHaveLength(2);
  expect(host.querySelector("header code")?.textContent).toBe("May");
  expect(onAnswer).not.toHaveBeenCalled();
});
it("never treats a failed submission as answered", async () => {
  const answer = vi.fn(async () => {
    throw new Error("failed");
  });
  await render(answer, { ...form, fields: [form.fields[0]!] });
  await choose("Review");
  await act(async () => button("Continue").click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("not confirmed");
  expect(host.textContent).not.toContain("Answered");
});
