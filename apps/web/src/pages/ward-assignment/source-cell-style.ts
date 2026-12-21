import type { CSSProperties } from "react";
import type { WardSourceCell } from "./model";

const sourceCellCss = new WeakMap<WardSourceCell, CSSProperties>();

export function sourceCellStyle(cell?: WardSourceCell): CSSProperties | undefined {
  if (!cell) return;
  const cached = sourceCellCss.get(cell);
  if (cached) return cached;
  const style: CSSProperties = {
    color: cell.color ?? undefined,
    backgroundColor: cell.backgroundColor ?? undefined,
    fontFamily: cell.fontFamily ? `"${cell.fontFamily}", serif` : undefined,
    fontSize: cell.fontSize,
    fontWeight: cell.bold === undefined ? undefined : cell.bold ? 700 : 400,
    fontStyle: cell.italic ? "italic" : undefined,
    textDecorationLine:
      [cell.underline && "underline", cell.strike && "line-through"].filter(Boolean).join(" ") ||
      undefined,
    textAlign: cell.align === "general" ? undefined : cell.align,
    verticalAlign: cell.verticalAlign,
    borderTopStyle: cell.borderTop ?? undefined,
    borderBottomStyle: cell.borderBottom ?? undefined,
    borderLeftStyle: cell.borderLeft ?? undefined,
    borderRightStyle: cell.borderRight ?? undefined,
    borderTopColor: cell.borderTopColor,
    borderBottomColor: cell.borderBottomColor,
    borderLeftColor: cell.borderLeftColor,
    borderRightColor: cell.borderRightColor,
    borderTopWidth: cell.borderTopWidth,
    borderBottomWidth: cell.borderBottomWidth,
    borderLeftWidth: cell.borderLeftWidth,
    borderRightWidth: cell.borderRightWidth,
  };
  sourceCellCss.set(cell, style);
  return style;
}
