import { strFromU8, strToU8, zipSync } from "fflate";
import {
  excelCellPosition,
  excelCellValue,
  excelColumnName,
  getOrInsertCell,
  readPackage,
} from "../ward-xlsx";
import type { ReviewPatch } from "./review-types";

const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
type Span = { start: number; openEnd: number; closeStart: number; end: number };
type Replacement = { start: number; end: number; xml: string };

function children(element: Element, name: string) {
  return Array.from(element.children).filter(
    (child) => child.namespaceURI === element.namespaceURI && child.localName === name,
  );
}

// Find the original XML spans so serialization is limited to the edited cells.
function spansAt(xml: string, paths: readonly string[]) {
  const found = new Map(paths.map((path) => [path, [] as Span[]]));
  const stack: { path: string; span?: Span }[] = [];
  const tags =
    /<(?:!--[\s\S]*?-->|!\[CDATA\[[\s\S]*?\]\]>|\?[\s\S]*?\?|\/?[\p{L}_][\p{L}\p{N}_.:-]*(?:[^>"']|"[^"]*"|'[^']*')*>)/gu;
  for (const token of xml.matchAll(tags)) {
    const tag = token[0];
    if (tag.startsWith("<!") || tag.startsWith("<?")) continue;
    const start = token.index;
    const end = start + tag.length;
    if (tag.startsWith("</")) {
      const span = stack.pop()?.span;
      if (span) {
        span.closeStart = start;
        span.end = end;
      }
      continue;
    }
    const name = /^<([^\s/>]+)/.exec(tag)?.[1]?.split(":").at(-1);
    const path = stack.length ? `${stack.at(-1)!.path}/${name}` : `/${name}`;
    const slots = found.get(path);
    const span = slots ? { start, openEnd: end, closeStart: end, end } : undefined;
    if (span) slots!.push(span);
    if (!tag.endsWith("/>")) stack.push({ path, span });
  }
  return found;
}

function replaceSpans(original: string, replacements: Replacement[]) {
  let cursor = 0;
  const parts: string[] = [];
  for (const replacement of replacements.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (replacement.start < cursor) throw new Error("The workbook contains overlapping XML edits.");
    parts.push(original.slice(cursor, replacement.start), replacement.xml);
    cursor = replacement.end;
  }
  parts.push(original.slice(cursor));
  return new Uint8Array(strToU8(parts.join("")));
}

function xmlReplacement(span: Pick<Span, "start" | "end">, element: Element): Replacement {
  return { start: span.start, end: span.end, xml: new XMLSerializer().serializeToString(element) };
}

function containsAddress(ref: string, row: number, column: number) {
  const [a, b] = ref.replaceAll("$", "").split(":");
  const start = excelCellPosition(a ?? "");
  const end = excelCellPosition(b ?? a ?? "");
  return (
    !!start &&
    !!end &&
    row >= start.row &&
    row <= end.row &&
    column >= start.col &&
    column <= end.col
  );
}

function writeCellValue(cell: Element, patch: ReviewPatch, strings: readonly Element[]) {
  const xml = cell.ownerDocument;
  const type = cell.getAttribute("t");
  const value = patch.excel?.value ?? patch.value;
  const originalValue = children(cell, "v")[0]?.textContent;
  const existingText =
    type === "s" ? strings[Number(originalValue ?? NaN)] : children(cell, "is")[0];
  if (existingText && children(existingText, "rPh").length)
    throw new Error("Review cannot change a cell with phonetic annotations.");
  for (const child of [...children(cell, "v"), ...children(cell, "is")]) child.remove();
  cell.removeAttribute("t");
  if (!value) return;
  if (
    patch.excel?.type === "number" ||
    patch.excel?.type === "boolean" ||
    (!patch.excel &&
      (type === null || type === "n") &&
      originalValue &&
      /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))
  ) {
    const numeric = xml.createElementNS(cell.namespaceURI, "v");
    numeric.textContent = value;
    if (patch.excel?.type === "boolean") cell.setAttribute("t", "b");
    else if (type === "n") cell.setAttribute("t", "n");
    cell.insertBefore(numeric, cell.firstChild);
    return;
  }
  cell.setAttribute("t", "inlineStr");
  const inline = xml.createElementNS(cell.namespaceURI, "is");
  const runs = existingText ? children(existingText, "r") : [];
  const textNodes = runs.map((run) => children(run, "t")[0]);
  if (runs.length && textNodes.every((text) => text !== undefined)) {
    const oldText = textNodes.map((text) => text!.textContent ?? "").join("");
    let prefix = 0;
    while (prefix < oldText.length && oldText[prefix] === value[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < oldText.length - prefix &&
      suffix < value.length - prefix &&
      oldText[oldText.length - suffix - 1] === value[value.length - suffix - 1]
    )
      suffix++;
    const inserted = value.slice(prefix, value.length - suffix);
    let position = 0;
    for (const [index, run] of runs.entries()) {
      const piece = textNodes[index]!.textContent ?? "";
      const next = position + piece.length;
      const retainedPrefix = piece.slice(0, Math.max(0, prefix - position));
      const retainedSuffix = piece.slice(
        Math.min(piece.length, Math.max(0, oldText.length - suffix - position)),
      );
      const receivesEdit = position <= prefix && (prefix < next || index === runs.length - 1);
      const copied = xml.importNode(run, true);
      const target = children(copied, "t")[0]!;
      target.textContent = retainedPrefix + (receivesEdit ? inserted : "") + retainedSuffix;
      target.setAttributeNS(xmlNamespace, "xml:space", "preserve");
      inline.append(copied);
      position = next;
    }
  } else {
    const text = xml.createElementNS(cell.namespaceURI, "t");
    text.setAttributeNS(xmlNamespace, "xml:space", "preserve");
    text.textContent = value;
    inline.append(text);
  }
  cell.insertBefore(inline, cell.firstChild);
}

function applySheetPatches(
  original: string,
  xml: Document,
  patches: readonly ReviewPatch[],
  source: Pick<ReturnType<typeof readPackage>, "strings" | "stringEntries">,
) {
  const sheetData = children(xml.documentElement, "sheetData")[0];
  if (!sheetData) throw new Error("The worksheet has no cell data.");
  const sheetPath = "/worksheet/sheetData";
  const rowPath = `${sheetPath}/row`;
  const cellPath = `${rowPath}/c`;
  const rowExtensionPath = `${rowPath}/extLst`;
  const spans = spansAt(original, [sheetPath, rowPath, cellPath, rowExtensionPath]);
  const rows = children(sheetData, "row");
  const rowSpans = spans.get(rowPath)!;
  const cellSpans = spans.get(cellPath)!;
  const originalCells = rows.flatMap((row) => children(row, "c"));
  const extensions = rows.flatMap((row) => children(row, "extLst"));
  const extensionSpans = spans.get(rowExtensionPath)!;
  if (
    rows.length !== rowSpans.length ||
    originalCells.length !== cellSpans.length ||
    extensions.length !== extensionSpans.length
  )
    throw new Error("The worksheet cell XML does not match its worksheet data.");
  const rowFor = new Map(
    rows.map((row, index) => [Number(row.getAttribute("r")), { row, span: rowSpans[index]! }]),
  );
  const byCell = new Map(originalCells.map((cell, index) => [cell, cellSpans[index]!]));
  const byExtension = new Map(
    extensions.map((extension, index) => [extension, extensionSpans[index]!]),
  );
  const byAddress = new Map(originalCells.map((cell) => [cell.getAttribute("r"), cell]));
  const merged = children(xml.documentElement, "mergeCells")
    .flatMap((section) => children(section, "mergeCell"))
    .map((cell) => cell.getAttribute("ref") ?? "");
  const formulaRanges = originalCells.flatMap((cell) =>
    children(cell, "f")
      .map((formula) => formula.getAttribute("ref") ?? "")
      .filter(Boolean),
  );
  const dimension = children(xml.documentElement, "dimension")[0]?.getAttribute("ref");
  const replacements: Replacement[] = [];
  const newRows = new Map<number, Element>();
  const replaceWholeRows = new Set<number>();

  for (const patch of patches) {
    const { row, column, value } = patch;
    const address = `${excelColumnName(column)}${row + 1}`;
    const cell = byAddress.get(address);
    if ((cell ? excelCellValue(cell, source.strings) : "") === value) continue;
    if (
      (cell &&
        (children(cell, "f").length ||
          cell.hasAttribute("cm") ||
          cell.hasAttribute("vm") ||
          cell.getAttribute("t") === "e")) ||
      formulaRanges.some((ref) => containsAddress(ref, row, column))
    )
      throw new Error(
        `Cannot replace ${address} because it contains an Excel formula or linked data.`,
      );
    if (
      merged.some(
        (ref) =>
          ref.replaceAll("$", "").split(":")[0] !== address && containsAddress(ref, row, column),
      )
    )
      throw new Error(
        `Cannot replace ${address} inside a merged cell. Select the merged cell's first address.`,
      );
    if (dimension && !cell && !containsAddress(dimension, row, column))
      throw new Error(`Cannot add ${address} outside the worksheet's existing dimensions.`);
    const originalRow = rowFor.get(row + 1);
    let editedRow = originalRow?.row ?? newRows.get(row + 1);
    if (!editedRow) {
      editedRow = xml.createElementNS(xml.documentElement.namespaceURI, "row");
      editedRow.setAttribute("r", String(row + 1));
      newRows.set(row + 1, editedRow);
    }
    const editedCell = cell ?? getOrInsertCell(xml, editedRow, address);
    writeCellValue(editedCell, patch, source.stringEntries);
    if (!originalRow) continue;
    if (originalRow.span.openEnd === originalRow.span.end) {
      replaceWholeRows.add(row + 1);
      continue;
    }
    if (cell) {
      replacements.push(xmlReplacement(byCell.get(cell)!, editedCell));
      continue;
    }
    const following = children(editedRow, "c").find((entry) => {
      const position = excelCellPosition(entry.getAttribute("r") ?? "");
      return byCell.has(entry) && position !== null && position.col > column;
    });
    const trailingExtension = children(editedRow, "extLst")[0];
    const offset = following
      ? byCell.get(following)!.start
      : ((trailingExtension && byExtension.get(trailingExtension)?.start) ??
        originalRow.span.closeStart);
    replacements.push(xmlReplacement({ start: offset, end: offset }, editedCell));
  }

  for (const row of replaceWholeRows) {
    const originalRow = rowFor.get(row)!;
    replacements.push(xmlReplacement(originalRow.span, originalRow.row));
  }
  const sheetSpan = spans.get(sheetPath)?.[0];
  if (!sheetSpan) throw new Error("The worksheet has invalid cell data.");
  if (sheetSpan.openEnd === sheetSpan.end && newRows.size) {
    sheetData.append(...newRows.values());
    replacements.push(xmlReplacement(sheetSpan, sheetData));
  } else {
    for (const [number, row] of newRows) {
      const following = rows.find((entry) => Number(entry.getAttribute("r")) > number);
      const offset = following
        ? rowFor.get(Number(following.getAttribute("r")))!.span.start
        : sheetSpan.closeStart;
      replacements.push(xmlReplacement({ start: offset, end: offset }, row));
    }
  }
  return replacements.length ? replaceSpans(original, replacements) : undefined;
}

function recalculateOnOpen(original: Uint8Array<ArrayBuffer>, book: Document) {
  const xml = strFromU8(original);
  const root = book.documentElement;
  const existing = children(root, "calcPr")[0];
  if (["1", "true"].includes(existing?.getAttribute("fullCalcOnLoad") ?? "")) return original;
  const calc = existing ?? book.createElementNS(root.namespaceURI, "calcPr");
  calc.setAttribute("fullCalcOnLoad", "1");
  if (existing) {
    const span = spansAt(xml, ["/workbook/calcPr"]).get("/workbook/calcPr")?.[0];
    if (!span) throw new Error("Could not locate the workbook's calculation settings.");
    return replaceSpans(xml, [xmlReplacement(span, calc)]);
  }
  calc.setAttribute("calcId", "0");
  const followingNames = new Set([
    "oleSize",
    "customWorkbookViews",
    "pivotCaches",
    "smartTagPr",
    "smartTagTypes",
    "webPublishing",
    "fileRecoveryPr",
    "webPublishObjects",
    "extLst",
  ]);
  const following = Array.from(root.children).find(
    (child) => child.namespaceURI === root.namespaceURI && followingNames.has(child.localName),
  );
  const path = following ? `/workbook/${following.localName}` : "/workbook";
  const span = spansAt(xml, [path]).get(path)?.[0];
  if (!span) throw new Error("Could not locate the workbook's calculation settings.");
  const offset = following ? span.start : span.closeStart;
  return replaceSpans(xml, [xmlReplacement({ start: offset, end: offset }, calc)]);
}

export function exportReviewedWardXlsx(
  bytes: Uint8Array,
  edits: readonly ReviewPatch[],
): Uint8Array {
  if (!edits.length) return bytes;
  const grouped = new Map<number, Map<string, ReviewPatch>>();
  for (const patch of edits) {
    const { sheetIndex, row, column, value } = patch;
    if (
      !Number.isSafeInteger(sheetIndex) ||
      sheetIndex < 0 ||
      !Number.isInteger(row) ||
      row < 0 ||
      row >= 1_048_576 ||
      !Number.isInteger(column) ||
      column < 0 ||
      column >= 16_384 ||
      value.length > 32_767
    )
      throw new Error("A reviewed cell is out of bounds.");
    if (!/^[\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u.test(value))
      throw new Error("A reviewed cell contains text that Excel cannot save.");
    let cells = grouped.get(sheetIndex);
    if (!cells) {
      cells = new Map();
      grouped.set(sheetIndex, cells);
    }
    const key = `${row}:${column}`;
    const existing = cells.get(key);
    if (existing && existing.value !== value)
      throw new Error("Two different corrections target the same cell.");
    cells.set(key, patch);
  }
  const workbook = readPackage(bytes);
  let changed = false;
  for (const [index, cells] of grouped) {
    const sheet = workbook.sheets.find((item) => item.index === index);
    if (!sheet) throw new Error("A correction refers to a worksheet that could not be opened.");
    const original = strFromU8(workbook.archive[sheet.path]!);
    const patches = [...cells.values()].sort((a, b) => a.row - b.row || a.column - b.column);
    const result = applySheetPatches(original, sheet.xml, patches, workbook);
    if (result) {
      workbook.archive[sheet.path] = result;
      changed = true;
    }
  }
  if (!changed) return bytes;
  if (
    workbook.sheets.some(
      ({ xml }) => xml.getElementsByTagNameNS(xml.documentElement.namespaceURI, "f").length,
    )
  ) {
    const path = "xl/workbook.xml";
    workbook.archive[path] = recalculateOnOpen(workbook.archive[path]!, workbook.book);
  }
  return zipSync(workbook.archive, { level: 6 });
}
