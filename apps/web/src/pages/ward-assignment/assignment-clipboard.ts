import { normalizeAssignmentName } from "./assignment-label";
import type { AssignmentAppearance } from "./model";

export function readAssignmentClipboardStyles(
  html: string,
  rows: string[][],
): (AssignmentAppearance | undefined)[][] {
  if (!html || html.length > 2_000_000) return [];
  const template = document.createElement("template");
  template.innerHTML = html;
  const table = template.content.querySelector("table");
  if (!table || table.rows.length !== rows.length) return [];

  const rules = [...template.content.querySelectorAll("style")].flatMap((style) => {
    if (typeof CSSStyleSheet === "undefined" || !CSSStyleSheet.prototype.replaceSync) return [];
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(style.textContent ?? "");
    return [...sheet.cssRules].filter(
      (rule): rule is CSSStyleRule =>
        rule instanceof CSSStyleRule && Boolean(rule.style.color || rule.style.fontWeight),
    );
  });
  return rows.map((row, rowIndex) => {
    const cells = table.rows[rowIndex]?.cells;
    if (!cells || cells.length !== row.length) return [];
    return row.map((value, columnIndex) => {
      const cell = cells[columnIndex];
      if (!cell || !value || cell.colSpan !== 1 || cell.rowSpan !== 1) return undefined;
      if (normalizeAssignmentName(cell.textContent ?? "") !== normalizeAssignmentName(value))
        return undefined;
      const content = [...cell.querySelectorAll<HTMLElement>("span, font, b, strong")].filter(
        (node) =>
          normalizeAssignmentName(node.textContent ?? "") === normalizeAssignmentName(value),
      );
      let color: string | undefined;
      let fontWeight = "";
      for (const node of [cell, ...content]) {
        for (const rule of rules) {
          if (!node.matches(rule.selectorText)) continue;
          color = rule.style.color || color;
          fontWeight = rule.style.fontWeight || fontWeight;
        }
        color = node.style.color || node.getAttribute("color") || color;
        fontWeight = node.style.fontWeight || (node.matches("b, strong") ? "bold" : fontWeight);
      }
      const bold = fontWeight === "bold" || fontWeight === "bolder" || Number(fontWeight) >= 600;
      const defaultColor = /^(?:black|windowtext|#000(?:000)?|rgb\(0,\s*0,\s*0\))$/i;
      const explicitColor =
        color && !defaultColor.test(color) && globalThis.CSS?.supports?.("color", color)
          ? color
          : undefined;
      return explicitColor || bold ? { color: explicitColor, bold: bold || undefined } : undefined;
    });
  });
}
