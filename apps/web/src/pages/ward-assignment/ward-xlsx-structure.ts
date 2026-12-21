type WardXlsxAxis = "row" | "column";
export type WardXlsxSheet = { name: string; xml: Document; index?: number };
type EditCoordinates = { sheet: number; axis: WardXlsxAxis; start: number; count: number };
export type WardXlsxStructureEdit = EditCoordinates &
  ({ kind: "insert" | "delete" } | { kind: "move"; before: number });

type GridPoint = { row: number; column: number };
export type WardXlsxCellMove = {
  kind: "moveCells";
  sheet: number;
  destinationSheet: number;
  from: GridPoint;
  to: GridPoint;
  height: number;
  width: number;
};
export type WardXlsxEdit = WardXlsxStructureEdit | WardXlsxCellMove;

export type Coordinate = {
  row?: number;
  column?: number;
  absoluteRow: boolean;
  absoluteColumn: boolean;
};
export type Reference = { start: Coordinate; end?: Coordinate };
type Interval = { low: number; high: number };
type Piece = Interval & { origin: number };

export const limits: Record<WardXlsxAxis, number> = { row: 1_048_576, column: 16_384 };
const columnAddress = String.raw`\$?[A-Z]{1,3}`;
const rowAddress = String.raw`\$?[1-9]\d{0,6}`;
const cellAddress = `${columnAddress}${rowAddress}`;
const address = `(?:${cellAddress}(?::${cellAddress})?|${columnAddress}:${columnAddress}|${rowAddress}:${rowAddress})`;
const sheetNameToken = String.raw`(?:'(?:''|[^'])+'|[\p{L}\p{M}\p{N}_.]+)`;
const formulaToken = new RegExp(
  `"(?:""|[^"])*"|#(?:REF!|VALUE!|DIV/0!|N/A|NAME\\?|NUM!|NULL!|SPILL!|CALC!)|${sheetNameToken}:${sheetNameToken}!|(?<![\\p{L}\\p{M}\\p{N}_.])(?<sheet>${sheetNameToken}!)?(?<address>${address})(?![\\p{L}\\p{M}\\p{N}_.])|[!\\[\\]]`,
  "giu",
);
const cellCoordinate = /^(\$?)([A-Z]{1,3})(\$?)([1-9]\d{0,6})$/i;
const columnCoordinate = /^(\$?)([A-Z]{1,3})$/i;
const rowCoordinate = /^(\$?)([1-9]\d{0,6})$/;
export const unsupportedSheetParts = [
  "autoFilter",
  "cellWatches",
  "customSheetViews",
  "dataConsolidate",
  "dataValidations",
  "drawing",
  "extLst",
  "hyperlinks",
  "legacyDrawing",
  "legacyDrawingHF",
  "oleObjects",
  "pivotTableParts",
  "protectedRanges",
  "rowBreaks",
  "colBreaks",
  "scenarios",
  "sheetProtection",
  "tableParts",
] as const;

export function elements(root: Document | Element, name: string) {
  const namespace =
    root.nodeType === 9
      ? (root as Document).documentElement.namespaceURI
      : (root as Element).namespaceURI;
  return Array.from(root.getElementsByTagNameNS(namespace, name));
}

export function attribute(element: Element, name: string) {
  const value = element.getAttribute(name);
  if (value === null) throw new Error(`Missing Excel ${name}.`);
  return value;
}

function columnNumber(letters: string) {
  let number = 0;
  for (const char of letters.toUpperCase()) number = number * 26 + char.charCodeAt(0) - 64;
  return number - 1;
}

export function columnLetters(index: number) {
  let number = index + 1;
  let result = "";
  while (number > 0) {
    number -= 1;
    result = String.fromCharCode(65 + (number % 26)) + result;
    number = Math.floor(number / 26);
  }
  return result;
}

function parseCoordinate(value: string): Coordinate | undefined {
  const cell = cellCoordinate.exec(value);
  if (cell) {
    const column = columnNumber(cell[2]!);
    const row = Number(cell[4]) - 1;
    if (column >= limits.column || row >= limits.row) return;
    return { column, row, absoluteColumn: !!cell[1], absoluteRow: !!cell[3] };
  }
  const col = columnCoordinate.exec(value);
  if (col) {
    const column = columnNumber(col[2]!);
    return column < limits.column
      ? { column, absoluteColumn: !!col[1], absoluteRow: false }
      : undefined;
  }
  const line = rowCoordinate.exec(value);
  if (line) {
    const row = Number(line[2]) - 1;
    return row < limits.row ? { row, absoluteColumn: false, absoluteRow: !!line[1] } : undefined;
  }
}

function parseReference(value: string): Reference | undefined {
  const [first, last] = value.split(":");
  if (!first) return;
  const start = parseCoordinate(first);
  const end = last ? parseCoordinate(last) : undefined;
  if (!start || (last && !end)) return;
  return { start, end };
}

function formatCoordinate(point: Coordinate) {
  const column =
    point.column === undefined
      ? ""
      : `${point.absoluteColumn ? "$" : ""}${columnLetters(point.column)}`;
  const row = point.row === undefined ? "" : `${point.absoluteRow ? "$" : ""}${point.row + 1}`;
  return column + row;
}

export function formatReference(ref: Reference) {
  return ref.end
    ? `${formatCoordinate(ref.start)}:${formatCoordinate(ref.end)}`
    : formatCoordinate(ref.start);
}

function moveBoundary(edit: WardXlsxStructureEdit) {
  return edit.kind === "move" ? edit.before : edit.start + edit.count;
}

function mapIndex(index: number, edit: WardXlsxStructureEdit): number | undefined {
  const { start, count } = edit;
  const end = start + count;
  if (edit.kind === "insert") return index < start ? index : index + count;
  if (edit.kind === "delete") {
    if (index >= start && index < end) return;
    return index >= end ? index - count : index;
  }
  const before = moveBoundary(edit);
  if (index >= start && index < end) return index + before - start - (before > end ? count : 0);
  if (before < start && index >= before && index < start) return index + count;
  if (before > end && index >= end && index < before) return index - count;
  return index;
}

function indexPieces(low: number, high: number, edit: WardXlsxStructureEdit): Piece[] {
  const cuts = [edit.start, edit.start + edit.count, moveBoundary(edit)].filter(
    (cut) => cut > low && cut <= high,
  );
  const endpoints = [...new Set([low, ...cuts, high + 1])].sort((a, b) => a - b);
  return endpoints.slice(0, -1).flatMap((origin, index) => {
    const mapped = mapIndex(origin, edit);
    if (mapped === undefined) return [];
    return [{ low: mapped, high: mapped + endpoints[index + 1]! - origin - 1, origin }];
  });
}

function mapIntervals(low: number, high: number, edit: WardXlsxStructureEdit): Interval[] {
  if (edit.kind === "insert") {
    return [
      {
        low: mapIndex(low, edit)!,
        high: mapIndex(high, edit)!,
      },
    ];
  }
  const combined: Interval[] = [];
  for (const piece of indexPieces(low, high, edit).sort((a, b) => a.low - b.low)) {
    const previous = combined.at(-1);
    if (previous && previous.high + 1 === piece.low) previous.high = piece.high;
    else combined.push({ low: piece.low, high: piece.high });
  }
  return combined;
}

function mapReference(ref: Reference, edit: WardXlsxStructureEdit): Reference[] {
  const first = ref.start[edit.axis];
  if (first === undefined) return [ref];
  const last = ref.end?.[edit.axis] ?? first;
  return mapIntervals(Math.min(first, last), Math.max(first, last), edit).map(({ low, high }) => {
    if (high >= limits[edit.axis])
      throw new Error("An Excel reference would be outside the sheet.");
    return {
      start: { ...ref.start, [edit.axis]: first <= last ? low : high },
      end: ref.end ? { ...ref.end, [edit.axis]: first <= last ? high : low } : undefined,
    };
  });
}

export function readRange(value: string) {
  const range = parseReference(value);
  if (!range) throw new Error("Invalid Excel range.");
  return range;
}

export function formulaReferences(
  formula: string,
  map: (ref: Reference, qualifier: string, reference: string) => string,
): string {
  return formula.replace(
    formulaToken,
    (
      token: string,
      qualifier: string | undefined,
      reference: string | undefined,
      at: number,
      input: string,
    ) => {
      if (token.startsWith('"') || token.startsWith("#")) return token;
      if (!reference || token.includes("[") || (qualifier && /[:[\]]/.test(qualifier))) {
        throw new Error(
          "This Excel operation does not support external, table or 3D formula references.",
        );
      }
      const ref = parseReference(reference);
      if (!ref) return token; // An identifier that is outside Excel's address limits is a defined name.
      if (!qualifier && !ref.end && /^\s*\(/.test(input.slice(at + token.length))) return token;
      return map(ref, qualifier ?? "", reference);
    },
  );
}

export function shiftFormula(formula: string, row: number, column: number) {
  if (!row && !column) return formula;
  const shift = (point: Coordinate): Coordinate | undefined => {
    const newRow = point.row === undefined || point.absoluteRow ? point.row : point.row + row;
    const newColumn =
      point.column === undefined || point.absoluteColumn ? point.column : point.column + column;
    if (
      (newRow !== undefined && (newRow < 0 || newRow >= limits.row)) ||
      (newColumn !== undefined && (newColumn < 0 || newColumn >= limits.column))
    )
      return;
    return { ...point, row: newRow, column: newColumn };
  };
  return formulaReferences(formula, (ref, qualifier) => {
    const start = shift(ref.start);
    const end = ref.end && shift(ref.end);
    if (!start || (ref.end && !end)) return `${qualifier}#REF!`;
    return qualifier + formatReference({ start, end });
  });
}

export function rewriteFormula(
  formula: string,
  owner: string | undefined,
  target: string,
  edit: WardXlsxStructureEdit,
) {
  return formulaReferences(formula, (ref, qualifier, original) => {
    let sheet = qualifier ? qualifier.slice(0, -1) : owner;
    if (sheet?.startsWith("'")) sheet = sheet.slice(1, -1).replaceAll("''", "'");
    if (!sheet) throw new Error("This Excel operation requires a sheet-qualified workbook name.");
    if (sheet.toLowerCase() !== target.toLowerCase()) return qualifier + original;
    const ranges = mapReference(ref, edit);
    if (ranges.length > 1)
      throw new Error("This move would split a formula reference into separate ranges.");
    return qualifier + (ranges[0] ? formatReference(ranges[0]) : "#REF!");
  });
}

export function expandSharedFormulas(sheet: Document, rejectAdvanced = true) {
  const shared = new Map<string, { origin: Coordinate; formula: string }>();
  const formulas = elements(sheet, "f").filter(
    (formula) => formula.parentElement?.localName === "c",
  );
  for (const formula of formulas) {
    const type = formula.getAttribute("t");
    if (rejectAdvanced && (type === "array" || type === "dataTable"))
      throw new Error("This Excel operation does not support array formulas or data tables.");
    if (type !== "shared" || !formula.textContent) continue;
    shared.set(attribute(formula, "si"), {
      origin: readRange(attribute(formula.parentElement!, "r")).start,
      formula: formula.textContent,
    });
  }
  for (const formula of formulas) {
    if (formula.getAttribute("t") !== "shared") continue;
    const anchor = shared.get(attribute(formula, "si"));
    if (!anchor) throw new Error("The workbook has a missing shared formula.");
    const point = readRange(attribute(formula.parentElement!, "r")).start;
    formula.textContent = shiftFormula(
      anchor.formula,
      point.row! - anchor.origin.row!,
      point.column! - anchor.origin.column!,
    );
    for (const attr of ["t", "si", "ref"]) formula.removeAttribute(attr);
  }
}

function editColumns(sheet: Document, edit: WardXlsxStructureEdit) {
  if (edit.axis !== "column") return;
  const columns = elements(sheet, "cols")[0];
  if (!columns) return;
  const transformed: { column: Element; low: number; high: number }[] = [];
  for (const column of elements(columns, "col")) {
    const low = Number(attribute(column, "min")) - 1;
    const high = Number(attribute(column, "max")) - 1;
    const intervals = mapIntervals(low, high, edit);
    if (edit.kind === "insert" && low <= edit.start - 1 && high === edit.start - 1)
      intervals[0]!.high += edit.count; // An inserted column takes the preceding column's width and style.
    for (const range of intervals) {
      if (range.low >= limits.column) continue;
      const part = column.cloneNode(true) as Element;
      const clampedHigh = Math.min(range.high, limits.column - 1);
      part.setAttribute("min", String(range.low + 1));
      part.setAttribute("max", String(clampedHigh + 1));
      transformed.push({ column: part, low: range.low, high: clampedHigh });
    }
  }
  columns.replaceChildren(...transformed.sort((a, b) => a.low - b.low).map(({ column }) => column));
  if (!transformed.length) columns.remove();
}

function editCells(sheet: Document, edit: WardXlsxStructureEdit) {
  const data = elements(sheet, "sheetData")[0];
  if (!data) throw new Error("The worksheet is missing its cell data.");
  const rows: { row: Element; number: number }[] = [];
  let minRow = limits.row;
  let maxRow = -1;
  let minColumn = limits.column;
  let maxColumn = -1;
  for (const row of Array.from(data.children)) {
    const index = Number(attribute(row, "r")) - 1;
    const rowIndex = edit.axis === "row" ? mapIndex(index, edit) : index;
    if (rowIndex === undefined) continue;
    if (rowIndex >= limits.row) throw new Error("An Excel row would move outside the worksheet.");
    row.setAttribute("r", String(rowIndex + 1));
    if (edit.axis === "column") row.removeAttribute("spans");
    const cells: { cell: Element; index: number }[] = [];
    for (const cell of Array.from(row.children)) {
      if (cell.localName !== "c")
        throw new Error("This worksheet contains an unsupported row structure.");
      const coordinate = readRange(attribute(cell, "r")).start;
      if (coordinate.column === undefined || coordinate.row !== index) {
        throw new Error("The workbook contains an invalid Excel cell.");
      }
      const column = edit.axis === "column" ? mapIndex(coordinate.column, edit) : coordinate.column;
      if (column === undefined) continue;
      if (column >= limits.column)
        throw new Error("An Excel cell would move outside the worksheet.");
      cell.setAttribute("r", `${columnLetters(column)}${rowIndex + 1}`);
      cells.push({ cell, index: column });
      minColumn = Math.min(minColumn, column);
      maxColumn = Math.max(maxColumn, column);
      minRow = Math.min(minRow, rowIndex);
      maxRow = Math.max(maxRow, rowIndex);
    }
    row.replaceChildren(...cells.sort((a, b) => a.index - b.index).map(({ cell }) => cell));
    rows.push({ row, number: rowIndex });
  }
  data.replaceChildren(...rows.sort((a, b) => a.number - b.number).map(({ row }) => row));
  const dimension = elements(sheet, "dimension")[0];
  if (dimension) {
    const first = maxRow < 0 ? "A1" : `${columnLetters(minColumn)}${minRow + 1}`;
    const last = maxRow < 0 ? first : `${columnLetters(maxColumn)}${maxRow + 1}`;
    dimension.setAttribute("ref", first === last ? first : `${first}:${last}`);
  }
}

function editMerges(sheet: Document, edit: WardXlsxStructureEdit) {
  const merges = elements(sheet, "mergeCells")[0];
  if (!merges) return;
  for (const merge of elements(merges, "mergeCell")) {
    const old = readRange(attribute(merge, "ref"));
    const low = old.start[edit.axis]!;
    const high = old.end?.[edit.axis] ?? low;
    const last = edit.start + edit.count - 1;
    const intersects = edit.start <= high && last >= low;
    if (edit.kind === "delete" && intersects && (edit.start > low || last < high)) {
      throw new Error("Select the entire merged cell before deleting rows or columns.");
    }
    const [range, extra] = mapReference(old, edit);
    if (extra || (range && mapIndex(low, edit) !== range.start[edit.axis])) {
      throw new Error("The Excel edit would split or displace the start of a merged cell.");
    }
    if (range) merge.setAttribute("ref", formatReference(range));
    else merge.remove();
  }
  const count = elements(merges, "mergeCell").length;
  if (count) merges.setAttribute("count", String(count));
  else merges.remove();
}

function nearestSurvivingPoint(index: number, edit: WardXlsxStructureEdit) {
  return mapIndex(index, edit) ?? edit.start;
}

function editViews(sheet: Document, edit: WardXlsxStructureEdit) {
  for (const view of [...elements(sheet, "sheetView"), ...elements(sheet, "pane")]) {
    const point = view.getAttribute("topLeftCell");
    if (point) {
      const { start } = readRange(point);
      const index = start[edit.axis]!;
      const moved = nearestSurvivingPoint(index, edit);
      view.setAttribute(
        "topLeftCell",
        formatCoordinate({
          ...start,
          [edit.axis]: Math.min(moved, limits[edit.axis] - 1),
        }),
      );
    }
    if (
      view.localName !== "pane" ||
      edit.kind === "move" ||
      !view.getAttribute("state")?.startsWith("frozen")
    )
      continue;
    const key = edit.axis === "column" ? "xSplit" : "ySplit";
    const original = Number(view.getAttribute(key) ?? "0");
    if (original <= edit.start) continue;
    const split =
      edit.kind === "insert"
        ? original + edit.count
        : original - Math.min(edit.count, original - edit.start);
    if (split >= limits[edit.axis])
      throw new Error("The frozen pane would be outside the worksheet.");
    if (split) view.setAttribute(key, String(split));
    else view.removeAttribute(key);
    const x = Number(view.getAttribute("xSplit") ?? "0");
    const y = Number(view.getAttribute("ySplit") ?? "0");
    if (!x && !y) {
      view.remove();
      for (const selection of elements(sheet, "selection")) selection.removeAttribute("pane");
    } else if (!x || !y) {
      view.setAttribute("activePane", x ? "topRight" : "bottomLeft");
      const valid = x ? "topRight" : "bottomLeft";
      for (const selection of elements(sheet, "selection")) {
        if (selection.getAttribute("pane") !== valid) selection.remove();
      }
    }
  }
  for (const pane of elements(sheet, "pane")) {
    const point = pane.getAttribute("topLeftCell");
    if (!point || !pane.getAttribute("state")?.startsWith("frozen")) continue;
    const { start } = readRange(point);
    const column = Math.max(start.column!, Number(pane.getAttribute("xSplit") ?? "0"));
    const row = Math.max(start.row!, Number(pane.getAttribute("ySplit") ?? "0"));
    pane.setAttribute("topLeftCell", formatCoordinate({ ...start, column, row }));
  }
  for (const selection of elements(sheet, "selection")) {
    const active = selection.getAttribute("activeCell");
    if (active) {
      const { start } = readRange(active);
      const index = nearestSurvivingPoint(start[edit.axis]!, edit);
      selection.setAttribute(
        "activeCell",
        formatCoordinate({ ...start, [edit.axis]: Math.min(index, limits[edit.axis] - 1) }),
      );
    }
    const sqref = selection.getAttribute("sqref");
    if (!sqref) continue;
    const mapped = sqref
      .trim()
      .split(/\s+/)
      .flatMap((range) => mapReference(readRange(range), edit))
      .map(formatReference);
    selection.setAttribute(
      "sqref",
      mapped.join(" ") || selection.getAttribute("activeCell") || "A1",
    );
    selection.removeAttribute("activeCellId");
  }
}

function conditionalFormulaOffset(
  formulas: readonly Element[],
  initial: Coordinate,
  edit: WardXlsxStructureEdit,
) {
  if (edit.kind !== "move") return false;
  const absolute = edit.axis === "row" ? "absoluteRow" : "absoluteColumn";
  let offset = false;
  for (const formula of formulas) {
    formulaReferences(formula.textContent ?? "", (ref, qualifier, raw) => {
      if (
        [ref.start, ref.end].some(
          (point) =>
            point &&
            !point[absolute] &&
            point[edit.axis] !== undefined &&
            (point[edit.axis] !== initial[edit.axis] || !!qualifier),
        )
      )
        offset = true;
      return qualifier + raw;
    });
  }
  return offset;
}

function splitConditionalFormatting(
  formatting: Element,
  ranges: readonly Reference[],
  initial: Coordinate,
  owner: string,
  edit: WardXlsxStructureEdit,
) {
  const lanes = ranges.reduce(
    (size, range) =>
      size + (range.end?.[edit.axis] ?? range.start[edit.axis]!) - range.start[edit.axis]! + 1,
    0,
  );
  if (lanes > 4_096)
    throw new Error("This move would create too many Excel conditional formatting ranges.");
  const seen = new Set<string>();
  for (const range of ranges) {
    const low = range.start[edit.axis]!;
    const high = range.end?.[edit.axis] ?? low;
    for (let lane = low; lane <= high; lane += 1) {
      const origin = { ...range.start, [edit.axis]: lane };
      const segment = { start: origin, end: range.end && { ...range.end, [edit.axis]: lane } };
      const mapped = mapReference(segment, edit)[0]!;
      const sqref = formatReference(mapped);
      if (seen.has(sqref)) continue;
      seen.add(sqref);
      const next = formatting.cloneNode(true) as Element;
      next.setAttribute("sqref", sqref);
      for (const formula of elements(next, "formula")) {
        const shifted = shiftFormula(
          formula.textContent ?? "",
          origin.row! - initial.row!,
          origin.column! - initial.column!,
        );
        formula.textContent = rewriteFormula(shifted, owner, owner, edit);
      }
      formatting.before(next);
    }
  }
  formatting.remove();
}

function editConditionalFormatting(
  sheet: WardXlsxSheet,
  target: string,
  edit: WardXlsxStructureEdit,
) {
  const editedSheet = sheet.name === target;
  let splitRules = false;
  for (const formatting of elements(sheet.xml, "conditionalFormatting")) {
    const formulas = elements(formatting, "formula");
    if (!editedSheet) {
      for (const formula of formulas)
        formula.textContent = rewriteFormula(formula.textContent ?? "", sheet.name, target, edit);
      continue;
    }
    const ranges = attribute(formatting, "sqref").trim().split(/\s+/).map(readRange);
    const initial = ranges[0]!.start;
    if (conditionalFormulaOffset(formulas, initial, edit)) {
      splitConditionalFormatting(formatting, ranges, initial, sheet.name, edit);
      splitRules = true;
      continue;
    }
    const originalPieces = ranges.flatMap((range) => {
      const axis = range.start[edit.axis]!;
      return indexPieces(axis, range.end?.[edit.axis] ?? axis, edit).map((piece) => ({
        range,
        piece,
      }));
    });
    if (!originalPieces.length) {
      formatting.remove();
      continue;
    }

    const mappedRanges = ranges.flatMap((range) => mapReference(range, edit));
    // Excel's relative rule is anchored at the start of the first sqref rectangle.
    const nextStart = mappedRanges[0]!.start;
    const first = originalPieces.find(
      ({ piece, range }) =>
        piece.low === nextStart[edit.axis] &&
        range.start.row === (edit.axis === "row" ? range.start.row : nextStart.row) &&
        range.start.column === (edit.axis === "column" ? range.start.column : nextStart.column),
    );
    const nextOrigin = first ? { ...first.range.start, [edit.axis]: first.piece.origin } : initial;
    for (const formula of formulas) {
      const text = formula.textContent ?? "";
      const shifted = shiftFormula(
        text,
        nextOrigin.row! - initial.row!,
        nextOrigin.column! - initial.column!,
      );
      formula.textContent = rewriteFormula(shifted, sheet.name, target, edit);
    }
    formatting.setAttribute("sqref", mappedRanges.map(formatReference).join(" "));
  }
  if (splitRules) {
    const rules = elements(sheet.xml, "cfRule").sort(
      (a, b) => Number(attribute(a, "priority")) - Number(attribute(b, "priority")),
    );
    for (const [index, rule] of rules.entries()) rule.setAttribute("priority", String(index + 1));
  }
}

function validateOperation(edit: WardXlsxStructureEdit, foundSheet: boolean) {
  const limit = limits[edit.axis];
  if (
    !foundSheet ||
    !Number.isInteger(edit.start) ||
    !Number.isInteger(edit.count) ||
    edit.start < 0 ||
    edit.count < 1 ||
    edit.start + edit.count > limit
  ) {
    throw new Error("Choose a valid Excel row or column range.");
  }
  if (edit.kind !== "move") return true;
  const { before, start, count } = edit;
  if (!Number.isInteger(before) || before < 0 || before > limit)
    throw new Error("Choose a valid Excel move destination.");
  if (before === start || before === start + count) return false;
  if (before > start && before < start + count)
    throw new Error("Move the selection outside the selected range.");
  return true;
}

export function applyWardXlsxStructure(
  sheets: readonly WardXlsxSheet[],
  workbook: Document,
  edit: WardXlsxStructureEdit,
): void {
  const worksheet = sheets.findIndex(({ index }, position) => (index ?? position) === edit.sheet);
  if (!validateOperation(edit, worksheet !== -1)) return;
  // Validate and edit clones first so failures leave the entire live workbook unchanged.
  const staged = sheets.map((sheet) => ({ ...sheet, xml: sheet.xml.cloneNode(true) as Document }));
  const stagedBook = workbook.cloneNode(true) as Document;
  const edited = staged[worksheet]!;
  for (const part of unsupportedSheetParts) {
    if (elements(edited.xml, part).length)
      throw new Error(`This Excel operation would affect unsupported worksheet content (${part}).`);
  }
  editMerges(edited.xml, edit);
  editColumns(edited.xml, edit);
  for (const sheet of staged) {
    const formulas = elements(sheet.xml, "f").filter(
      (formula) => formula.parentElement?.localName === "c",
    );
    if (
      sheet === edited ||
      formulas.some((formula) => /![A-Z$\d]/i.test(formula.textContent ?? ""))
    ) {
      expandSharedFormulas(sheet.xml);
      for (const formula of formulas) {
        const text = formula.textContent ?? "";
        const mapped = rewriteFormula(text, sheet.name, edited.name, edit);
        if (mapped !== text) formula.textContent = mapped;
      }
    }
    editConditionalFormatting(sheet, edited.name, edit);
  }
  editCells(edited.xml, edit);
  editViews(edited.xml, edit);
  for (const name of elements(stagedBook, "definedName")) {
    const local = name.getAttribute("localSheetId");
    name.textContent = rewriteFormula(
      name.textContent ?? "",
      local === null
        ? undefined
        : staged.find(({ index }, position) => (index ?? position) === Number(local))?.name,
      edited.name,
      edit,
    );
  }
  for (const [index, sheet] of staged.entries()) {
    const original = sheets[index]!.xml;
    original.replaceChild(
      original.importNode(sheet.xml.documentElement, true),
      original.documentElement,
    );
  }
  workbook.replaceChild(
    workbook.importNode(stagedBook.documentElement, true),
    workbook.documentElement,
  );
}
