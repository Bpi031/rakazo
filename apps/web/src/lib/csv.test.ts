import { expect, it } from "vitest";
import { encodeCsv } from "./csv";

it("writes interoperable UTF-8 fields, quotes embedded commas, quotes and line breaks, and guards formulas", () => {
  expect(
    encodeCsv([
      ["Name", "Period"],
      ['陳, "醫生"', "AM\nPM"],
      [" ＝test", "@ref"],
    ]),
  ).toBe('Name,Period\r\n"陳, ""醫生""","AM\nPM"\r\n' + "' ＝test,'@ref");
});
