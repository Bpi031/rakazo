// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readWardTsv, translateClipboardFormula } from "./native-clipboard";
import { readWardHtmlClipboard } from "./ward-html-clipboard";

describe("native worksheet clipboard", () => {
  it("preserves quoted values containing tabs, newlines and quotes", () => {
    expect(readWardTsv('"First\tname"\t"line 1\r\nline ""2"""\r\n\tlast\r\n')).toEqual([
      ["First\tname", 'line 1\nline "2"'],
      ["", "last"],
    ]);
  });

  it("rebases relative formula coordinates while keeping absolute coordinates and quoted words", () => {
    expect(translateClipboardFormula('=A2+$B2+C$1+$D$4+N("A2")', 3, 2)).toBe(
      '=C5+$B5+E$1+$D$4+N("A2")',
    );
  });

  it("reads a merged range with Excel clipboard formatting and a relative formula", () => {
    const clip = readWardHtmlClipboard(
      `<table><tr>
        <td rowspan="2" style="background:#FFCC00;color:#663399"><b><i>Ward</i></b></td>
        <td x:fmla="=RC[-1]+R1C2">2</td>
      </tr><tr><td><u>Other</u></td></tr></table>`,
      [
        ["Ward", "2"],
        ["", "Other"],
      ],
      { row: 8, column: 2 },
    );
    expect(clip?.merges).toEqual([{ top: 0, left: 0, height: 2, width: 1 }]);
    expect(clip?.rows[0]?.[0]?.style).toMatchObject({
      backgroundColor: "#ffcc00",
      color: "#663399",
      bold: true,
      italic: true,
    });
    expect(clip?.rows[0]?.[1]?.value).toBe("=C9+$B$1");
    expect(clip?.rows[1]?.[1]?.style?.underline).toBe(true);
  });
});
