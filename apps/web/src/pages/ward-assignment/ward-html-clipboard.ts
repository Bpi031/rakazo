import type { CellPosition } from "./cell-selection";
import type { WardSourceCell } from "./model";
import type { NativeClipboardCell, NativeClipboardMerge } from "./native-clipboard";
import { translateClipboardFormula } from "./native-clipboard";
import { columnLetters } from "./ward-xlsx-structure";

const maxHtml = 4_000_000;
const maxRows = 500;
const maxColumns = 256;
const emptyCell: NativeClipboardCell = { value: "", display: "" };
const sides = [
  ["top", "borderTop"],
  ["right", "borderRight"],
  ["bottom", "borderBottom"],
  ["left", "borderLeft"],
] as const;

function excelHtmlFormula(formula: string, row: number, column: number) {
  const coordinate = (value: string | undefined, index: number) => {
    if (!value) return { value: index, fixed: false };
    if (value.startsWith("[")) return { value: index + Number(value.slice(1, -1)), fixed: false };
    return { value: Number(value) - 1, fixed: true };
  };
  const offset = String.raw`(\[-?\d+\]|[1-9]\d*)?`;
  const rowToken = String.raw`R(?:\[-?\d+\]|[1-9]\d*)?`;
  const colToken = String.raw`C(?:\[-?\d+\]|[1-9]\d*)?`;
  const endpoint = new RegExp(`^(?:R${offset}(C${offset})?|(C${offset}))$`, "i");
  const tokens = new RegExp(
    `"(?:""|[^"])*"|'(?:''|[^'])*'|(?<![\\p{L}\\p{N}_.])(${rowToken}${colToken}|${rowToken}:${rowToken}|${colToken}:${colToken})(?![\\p{L}\\p{N}_.!(])`,
    "giu",
  );
  return formula.replace(tokens, (token, reference: string | undefined) => {
    if (!reference) return token;
    const addresses = reference.split(":").map((address) => {
      const match = endpoint.exec(address)!;
      const toRow = coordinate(match[1], row);
      const toColumn = coordinate(match[3] ?? match[5], column);
      const hasRow = address[0]?.toUpperCase() === "R";
      const hasColumn = Boolean(match[2] || match[4]);
      if (
        (hasRow && (toRow.value < 0 || toRow.value > 1_048_575)) ||
        (hasColumn && (toColumn.value < 0 || toColumn.value > 16_383))
      )
        return null;
      const letters = hasColumn
        ? `${toColumn.fixed ? "$" : ""}${columnLetters(toColumn.value)}`
        : "";
      const digits = hasRow ? `${toRow.fixed ? "$" : ""}${toRow.value + 1}` : "";
      return letters + digits;
    });
    return addresses.includes(null) ? "#REF!" : addresses.join(":");
  });
}

function documentRules(template: HTMLTemplateElement) {
  if (typeof CSSStyleSheet === "undefined" || !CSSStyleSheet.prototype.replaceSync) return [];
  return Array.from(template.content.querySelectorAll("style")).flatMap((style) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(style.textContent ?? "");
    return Array.from(sheet.cssRules).filter(
      (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule,
    );
  });
}

function clipboardStyles(template: HTMLTemplateElement) {
  const rules = documentRules(template);
  let canvas: CanvasRenderingContext2D | null | undefined;
  const colors = new Map<string, string>();
  function color(css: string | undefined) {
    if (!css) return undefined;
    const saved = colors.get(css);
    if (saved) return saved;
    const rgb = /^rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)$/i.exec(css);
    let value = rgb
      ? `#${rgb
          .slice(1)
          .map((part) => Number(part).toString(16).padStart(2, "0"))
          .join("")}`
      : css;
    if (!/^#[\da-f]{6}$/i.test(value) && globalThis.CSS?.supports("color", css)) {
      if (canvas === undefined) canvas = document.createElement("canvas").getContext("2d");
      if (canvas) {
        canvas.fillStyle = "#000000";
        canvas.fillStyle = css;
        value = canvas.fillStyle;
      }
    }
    if (!/^#[\da-f]{6}$/i.test(value)) return;
    colors.set(css, value);
    return value;
  }
  return (cell: HTMLTableCellElement): WardSourceCell => {
    let style: WardSourceCell = {};
    const label = cell.textContent?.trim();
    const children = Array.from(
      cell.querySelectorAll<HTMLElement>("span, font, b, strong, i, em, u, s, strike, del"),
    ).filter((entry) => entry.textContent?.trim() === label);
    const styleNodes = [cell.parentElement, cell, ...children].filter((node) => node !== null);
    for (const node of styleNodes) {
      const apply = (css: CSSStyleDeclaration) => {
        const align = css.textAlign;
        const decoration = css.textDecorationLine || css.textDecoration;
        const vertical = css.verticalAlign;
        style = {
          ...style,
          color: color(css.color) ?? style.color,
          backgroundColor: color(css.backgroundColor) ?? style.backgroundColor,
          bold: css.fontWeight ? /^(bold|bolder|[6-9]\d\d|1000)$/.test(css.fontWeight) : style.bold,
          italic: css.fontStyle ? /^(italic|oblique)/.test(css.fontStyle) : style.italic,
          underline: decoration ? /\bunderline\b/.test(decoration) : style.underline,
          strike: decoration ? /\bline-through\b/.test(decoration) : style.strike,
          align: align === "left" || align === "center" || align === "right" ? align : style.align,
          verticalAlign:
            vertical === "top" || vertical === "middle" || vertical === "bottom"
              ? vertical
              : style.verticalAlign,
        };
        for (const [side, key] of sides) {
          const line = css.getPropertyValue(`border-${side}-style`);
          if (line === "none" || line === "hidden") style[key] = null;
          if (line === "solid" || line === "dashed" || line === "dotted" || line === "double")
            style[key] = line;
          const stroke = color(css.getPropertyValue(`border-${side}-color`));
          if (stroke) style[`${key}Color`] = stroke;
          const width = css.getPropertyValue(`border-${side}-width`);
          if (/^[\d.]+px$/.test(width)) style[`${key}Width`] = Number.parseFloat(width);
        }
      };
      for (const rule of rules) if (node.matches(rule.selectorText)) apply(rule.style);
      const colorAttribute = color(node.getAttribute("color") ?? undefined);
      const fill = color(node.getAttribute("bgcolor") ?? undefined);
      if (colorAttribute) style.color = colorAttribute;
      if (fill) style.backgroundColor = fill;
      if (node.matches("b, strong")) style.bold = true;
      if (node.matches("i, em")) style.italic = true;
      if (node.matches("u")) style.underline = true;
      if (node.matches("s, strike, del")) style.strike = true;
      apply(node.style);
    }
    return style;
  };
}

function clipboardText(cell: HTMLTableCellElement) {
  if (!cell.querySelector("br")) return cell.textContent ?? "";
  const copy = cell.cloneNode(true) as HTMLTableCellElement;
  for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
  return copy.textContent ?? "";
}

export function readWardHtmlClipboard(
  html: string,
  plainRows: string[][],
  target: CellPosition,
): { rows: NativeClipboardCell[][]; merges: NativeClipboardMerge[] } | null {
  if (!html || html.length > maxHtml) return null;
  const template = document.createElement("template");
  template.innerHTML = html;
  const table = template.content.querySelector("table");
  if (!table?.rows.length || table.rows.length > maxRows) return null;
  const sourceRow = Number(table.dataset.wardRow);
  const sourceCol = Number(table.dataset.wardColumn);
  const styleFor = clipboardStyles(template);
  const merges: NativeClipboardMerge[] = [];
  const rows: NativeClipboardCell[][] = Array.from({ length: table.rows.length }, () => []);
  for (const [top, line] of Array.from(table.rows).entries()) {
    let left = 0;
    for (const cell of Array.from(line.cells)) {
      while (rows[top]![left]) left++;
      const height = cell.rowSpan || 1;
      const width = /mso-ignore\s*:\s*colspan/i.test(cell.getAttribute("style") ?? "")
        ? 1
        : cell.colSpan;
      if (top + height > rows.length || left + width > maxColumns) return null;
      const text = clipboardText(cell);
      const plain = plainRows[top]?.[left];
      const display = plain !== undefined && plain.trim() === text.trim() ? plain : text;
      const r1c1 = cell.getAttribute("x:fmla");
      const a1 = cell.dataset.wardFormula;
      const value = r1c1?.startsWith("=")
        ? excelHtmlFormula(r1c1, target.row + top, target.column + left)
        : a1?.startsWith("=") && Number.isInteger(sourceRow) && Number.isInteger(sourceCol)
          ? translateClipboardFormula(a1, target.row - sourceRow, target.column - sourceCol)
          : display;
      rows[top]![left] = { value, display, style: styleFor(cell) };
      if (height > 1 || width > 1) {
        for (let row = top; row < top + height; row++)
          for (let column = left; column < left + width; column++) {
            if (row === top && column === left) continue;
            if (rows[row]![column]) return null;
            rows[row]![column] = emptyCell;
          }
        merges.push({ top, left, height, width });
      }
      left += width;
    }
  }
  const width = Math.max(0, ...rows.map((row) => row.length));
  return width
    ? {
        rows: rows.map((row) =>
          Array.from({ length: width }, (_, index) => row[index] ?? emptyCell),
        ),
        merges,
      }
    : null;
}
