import { expect, it } from "vitest";
import { isPlainRosterStatusQuestion } from "./roster-delivery.js";

it.each([
  "Check roster progress.",
  "Please show the roster status?",
  "Is the roster still running?",
  "狀態?",
  "請查詢更表進度？",
  "睇下排班狀態",
])("only treats the full status wording as advisory: %s", (text) => {
  expect(isPlainRosterStatusQuestion(text)).toBe(true);
});

it.each([
  "Check roster progress. Wait.",
  "Show the roster status and do not send the files",
  "Is the roster still running? If yes, stop it.",
  "Check status\nReplace the inputs",
  '"Check roster status"',
  "請查詢更表進度，先不要發送",
  "Don't check roster progress",
])("does not hide an instruction, quotation or condition: %s", (text) => {
  expect(isPlainRosterStatusQuestion(text)).toBe(false);
});
