// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  createDefaultWardStyles,
  createWardXlsxStyles,
  portableWardCellFormat,
  readWardWorkbookStyles,
  wardColorResolver,
} from "./ward-xlsx-cell-style";

const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function fixture() {
  return new DOMParser().parseFromString(
    `<styleSheet xmlns="${ns}">
      <fonts count="2">
        <font><name val="Aptos"/><i/><color theme="1"/><sz val="12"/></font>
        <font><name val="Aptos"/><b/><color rgb="FF123456"/><sz val="10.5"/></font>
      </fonts>
      <fills count="2">
        <fill><patternFill patternType="none"/></fill>
        <fill><patternFill patternType="gray125"/></fill>
      </fills>
      <cellStyleXfs count="1"><xf fontId="1" fillId="0"><alignment vertical="center" horizontal="left"/></xf></cellStyleXfs>
      <cellXfs count="2">
        <xf xfId="0" fontId="0" fillId="0" borderId="2" numFmtId="165" applyAlignment="1" applyNumberFormat="1">
          <alignment vertical="top" wrapText="1" horizontal="right"/><protection locked="1"/>
        </xf>
        <xf xfId="0" fontId="0" fillId="0" borderId="0" numFmtId="0" applyAlignment="0" applyFont="0"/>
      </cellXfs>
    </styleSheet>`,
    "application/xml",
  );
}

function one(document: Document, name: string) {
  return document.getElementsByTagNameNS(ns, name)[0]!;
}

describe("Excel style import", () => {
  it("resolves indexed colors and Excel's tinted theme colors", () => {
    const xml = new DOMParser().parseFromString(
      `<styleSheet xmlns="${ns}"><colors><indexedColors><rgbColor rgb="FF112233"/></indexedColors></colors>
        <fills>
          <fill><patternFill patternType="solid"><fgColor indexed="27"/></patternFill></fill>
          <fill><patternFill patternType="solid"><fgColor theme="5" tint="0.79998168889431442"/></patternFill></fill>
          <fill><patternFill patternType="solid"><fgColor theme="0" tint="-0.249977111117893"/></patternFill></fill>
          <fill><patternFill patternType="solid"><fgColor indexed="0"/></patternFill></fill>
        </fills><cellXfs><xf fillId="0"/><xf fillId="1"/><xf fillId="2"/><xf fillId="3"/></cellXfs>
      </styleSheet>`,
      "application/xml",
    );
    const theme = new DOMParser().parseFromString(
      '<theme><clrScheme><lt1><sysClr val="window" lastClr="FFFFFF"/></lt1><accent2><srgbClr val="ED7D31"/></accent2></clrScheme></theme>',
      "application/xml",
    );
    expect(readWardWorkbookStyles(xml, theme).map((style) => style.backgroundColor)).toEqual([
      "#CCFFFF",
      "#FCE4D6",
      "#BFBFBF",
      "#112233",
    ]);
    expect(wardColorResolver(xml, theme)(undefined)).toBeUndefined();
  });

  it("reads named-style inheritance and explicit font flags", () => {
    const xml = fixture();
    const font = one(xml, "font");
    font.innerHTML += '<b val="0"/><u val="single"/><strike/>';
    expect(readWardWorkbookStyles(xml, undefined)).toMatchObject([
      {
        bold: false,
        italic: true,
        underline: true,
        strike: true,
        color: "#000000",
        align: "right",
      },
      {
        bold: true,
        italic: false,
        underline: false,
        strike: false,
        color: "#123456",
        align: "left",
        verticalAlign: "middle",
      },
    ]);
  });
});

describe("Excel cell style variants", () => {
  it("writes and caches a style while preserving other source properties and formatting", () => {
    const xml = fixture();
    const writer = createWardXlsxStyles(xml);
    const options = {
      bold: true,
      color: "#abc123",
      backgroundColor: "#45de60",
      fontSize: 20,
      align: "center" as const,
    };
    expect(writer.changed()).toBe(false);
    expect(writer.styleId("0", options)).toBe("2");
    expect(writer.styleId("0", { ...options, color: "#ABC123" })).toBe("2");
    expect(writer.changed()).toBe(true);
    const fonts = one(xml, "fonts");
    const fills = one(xml, "fills");
    const formats = one(xml, "cellXfs");
    expect([
      fonts.getAttribute("count"),
      fills.getAttribute("count"),
      formats.getAttribute("count"),
    ]).toEqual(["3", "3", "3"]);
    const font = fonts.children[2]!;
    const fill = fills.children[2]!;
    const output = formats.children[2]!;
    expect(font.querySelector("i")).not.toBeNull();
    expect(font.querySelector("b")).not.toBeNull();
    expect(font.querySelector("color")?.getAttribute("rgb")).toBe("FFABC123");
    expect(font.querySelector("sz")?.getAttribute("val")).toBe("15");
    expect(fill.querySelector("patternFill")?.getAttribute("patternType")).toBe("solid");
    expect(fill.querySelector("fgColor")?.getAttribute("rgb")).toBe("FF45DE60");
    expect(output.getAttribute("borderId")).toBe("2");
    expect(output.getAttribute("numFmtId")).toBe("165");
    expect(output.querySelector("alignment")?.getAttribute("vertical")).toBe("top");
    expect(output.querySelector("alignment")?.getAttribute("wrapText")).toBe("1");
    expect(output.querySelector("alignment")?.getAttribute("horizontal")).toBe("center");
    expect(output.querySelector("protection")?.getAttribute("locked")).toBe("1");
    expect(formats.children[0]?.querySelector("alignment")?.getAttribute("horizontal")).toBe(
      "right",
    );
  });

  it("uses the inherited font and alignment when the original XF disables its overrides", () => {
    const xml = fixture();
    const writer = createWardXlsxStyles(xml);
    expect(writer.styleId("1", { bold: true, align: "left", color: "#123456", fontSize: 14 })).toBe(
      "1",
    );
    expect(writer.changed()).toBe(false);
    expect(writer.styleId("1", { bold: false, align: "center" })).toBe("2");
    const font = one(xml, "fonts").children[2]!;
    const format = one(xml, "cellXfs").children[2]!;
    expect(font.querySelector("b")).toBeNull();
    expect(font.querySelector("color")?.getAttribute("rgb")).toBe("FF123456");
    expect(format.querySelector("alignment")?.getAttribute("vertical")).toBe("center");
  });

  it("rejects invalid changes without altering the Excel style part", () => {
    const xml = fixture();
    const writer = createWardXlsxStyles(xml);
    const before = xml.documentElement.outerHTML;
    expect(() => writer.styleId("0", { bold: true, backgroundColor: "red" })).toThrow(/color/);
    expect(() => writer.styleId("0", { fontSize: Number.NaN })).toThrow(/size/);
    expect(xml.documentElement.outerHTML).toBe(before);
    expect(writer.changed()).toBe(false);
  });

  it("round-trips pasted decorations, cell borders and automatic colors", () => {
    const xml = createDefaultWardStyles();
    const writer = createWardXlsxStyles(xml);
    const styled = writer.styleId(
      "0",
      portableWardCellFormat({
        bold: true,
        italic: true,
        underline: true,
        strike: true,
        color: "#142332",
        backgroundColor: "#F7E5CC",
        borderTop: "dashed",
        borderTopWidth: 2,
        borderTopColor: "#557799",
        verticalAlign: "middle",
      }),
    );
    const cleared = writer.styleId(styled, {
      italic: false,
      strike: false,
      color: null,
      backgroundColor: null,
      borderTop: null,
    });
    const formats = readWardWorkbookStyles(xml, undefined);
    expect(formats[Number(styled)]).toMatchObject({
      bold: true,
      italic: true,
      underline: true,
      strike: true,
      color: "#142332",
      backgroundColor: "#F7E5CC",
      borderTop: "dashed",
      borderTopWidth: 2,
      borderTopColor: "#557799",
      verticalAlign: "middle",
    });
    expect(formats[Number(cleared)]).toMatchObject({
      bold: true,
      italic: false,
      underline: true,
      strike: false,
      backgroundColor: undefined,
      verticalAlign: "middle",
    });
    expect(formats[Number(cleared)]?.borderTop).toBeUndefined();
    expect(formats[Number(cleared)]?.color).toBeUndefined();
  });
});
