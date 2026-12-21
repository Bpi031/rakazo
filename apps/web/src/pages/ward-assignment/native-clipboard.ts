import type { AssignmentAppearance, WardSheet, WardSourceCell } from "./model";
import type { WardXlsxEdit } from "./ward-xlsx-structure";
import { formulaReferences, shiftFormula } from "./ward-xlsx-structure";

export const wardRangeMimeType = "application/x-rakazo-ward-range";

export type NativeClipboardCell = {
  value: string;
  display: string;
  corpId?: string;
  appearance?: AssignmentAppearance;
  style?: WardSourceCell;
};

export type NativeClipboardMerge = {
  top: number;
  left: number;
  height: number;
  width: number;
};

export type NativeClipboard = {
  token: string;
  workbook: Uint8Array;
  month: string;
  sheet: number;
  firstRow: number;
  firstColumn: number;
  rows: NativeClipboardCell[][];
  merges: NativeClipboardMerge[];
  cut?: { source: WardSheet; edits: WardXlsxEdit[] };
};

let clipboard: NativeClipboard | null = null;

export function setNativeClipboard(range: Omit<NativeClipboard, "token">) {
  clipboard = { ...range, token: crypto.randomUUID() };
  return clipboard.token;
}

export function readNativeClipboard(token: string) {
  return clipboard?.token === token ? clipboard : null;
}

export function cancelNativeCut(token?: string) {
  if (clipboard?.cut && (!token || clipboard.token === token)) clipboard = null;
}

const quoteTsv = (text: string) =>
  /[\t\n\r"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;

export function readWardTsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  const normalized = text.replace(/\r\n?/g, "\n");
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!;
    if (quoted && char === '"') {
      if (normalized[index + 1] === '"') {
        value += '"';
        index++;
      } else quoted = false;
    } else if (!quoted && !value && char === '"' && normalized.indexOf('"', index + 1) > index) {
      quoted = true;
    } else if (!quoted && (char === "\t" || char === "\n")) {
      row.push(value);
      value = "";
      if (char === "\n") {
        rows.push(row);
        row = [];
      }
    } else value += char;
  }
  if (value || row.length || !rows.length || !normalized.endsWith("\n")) rows.push([...row, value]);
  return rows;
}

export function nativeClipboardFormats(
  rows: readonly NativeClipboardCell[][],
  merges: readonly NativeClipboardMerge[],
  source?: { token: string; firstRow: number; firstColumn: number; cut: boolean },
) {
  const anchors = new Map(merges.map((merge) => [`${merge.top}:${merge.left}`, merge]));
  const covered = new Set<string>();
  for (const { top, left, height, width } of merges)
    for (let y = top; y < top + height; y++)
      for (let x = left; x < left + width; x++)
        if (y !== top || x !== left) covered.add(`${y}:${x}`);
  const table = document.createElement("table");
  if (source) {
    table.dataset.wardClipboard = source.token;
    table.dataset.wardRow = String(source.firstRow);
    table.dataset.wardColumn = String(source.firstColumn);
    if (source.cut) table.dataset.wardCut = "true";
  }
  const text: string[] = [];
  for (const [y, row] of rows.entries()) {
    const tr = table.insertRow();
    const line: string[] = [];
    for (const [x, cell] of row.entries()) {
      const location = `${y}:${x}`;
      if (covered.has(location)) {
        line.push("");
        continue;
      }
      line.push(quoteTsv(cell.display));
      const td = tr.insertCell();
      const shape = anchors.get(location);
      if (shape) {
        td.rowSpan = shape.height;
        td.colSpan = shape.width;
      }
      const style = cell.style?.nativeFormat
        ? { ...cell.style, ...cell.style.nativeFormat }
        : cell.style;
      if (style) {
        td.style.color = style.color ?? "";
        td.style.backgroundColor = style.backgroundColor ?? "";
        td.style.fontFamily = style.fontFamily ?? "";
        td.style.fontSize = style.fontSize ? `${style.fontSize}px` : "";
        td.style.fontWeight = style.bold ? "bold" : "";
        td.style.fontStyle = style.italic ? "italic" : "";
        td.style.textDecoration = [style.underline && "underline", style.strike && "line-through"]
          .filter(Boolean)
          .join(" ");
        td.style.textAlign = style.align === "general" ? "" : (style.align ?? "");
        td.style.verticalAlign = style.verticalAlign ?? "";
        for (const edge of ["Top", "Right", "Bottom", "Left"] as const) {
          const border = style[`border${edge}`];
          if (!border) continue;
          const color = style[`border${edge}Color`] ?? "#000000";
          const width = style[`border${edge}Width`] ?? 1;
          td.style[`border${edge}`] = `${width}px ${border} ${color}`;
        }
      }
      if (source && cell.value.startsWith("=")) td.dataset.wardFormula = cell.value;
      td.textContent = cell.display;
    }
    text.push(line.join("\t"));
  }
  return { html: table.outerHTML, text: text.join("\n") };
}

export function wardClipboardToken(html: string) {
  return /\bdata-ward-clipboard="([a-f0-9-]{36})"/i.exec(html.slice(0, 4096))?.[1] ?? "";
}

export function isWardCutClipboard(html: string) {
  return /\bdata-ward-cut="true"/i.test(html.slice(0, 4096));
}

export const translateClipboardFormula = (value: string, row: number, column: number) =>
  value.startsWith("=") ? `=${shiftFormula(value.slice(1), row, column)}` : value;

export function validatePortableFormula(formula: string, worksheets: ReadonlySet<string>) {
  if (!formula.startsWith("=")) return;
  formulaReferences(formula.slice(1), (_point, qualifier, original) => {
    const sheet = qualifier
      .slice(0, -1)
      .replace(/^'(.*)'$/s, "$1")
      .replaceAll("''", "'");
    if (qualifier && !worksheets.has(sheet.toLowerCase()))
      throw new Error("This formula refers to a worksheet that is missing from this workbook.");
    return qualifier + original;
  });
}
