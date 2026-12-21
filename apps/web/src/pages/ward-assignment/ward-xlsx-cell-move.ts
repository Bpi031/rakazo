import type { Coordinate, Reference, WardXlsxCellMove, WardXlsxSheet } from "./ward-xlsx-structure";
import {
  attribute,
  columnLetters,
  elements,
  expandSharedFormulas,
  formatReference,
  formulaReferences,
  limits,
  readRange,
  shiftFormula,
  unsupportedSheetParts,
} from "./ward-xlsx-structure";

type GridPoint = WardXlsxCellMove["from"];

type Rectangle = { top: number; left: number; bottom: number; right: number };

function moveRectangle(point: GridPoint, edit: WardXlsxCellMove): Rectangle {
  return {
    top: point.row,
    left: point.column,
    bottom: point.row + edit.height - 1,
    right: point.column + edit.width - 1,
  };
}

function referenceRectangle({ start, end = start }: Reference): Rectangle | undefined {
  if (
    start.row === undefined ||
    start.column === undefined ||
    end.row === undefined ||
    end.column === undefined
  )
    return;
  return {
    top: Math.min(start.row, end.row),
    left: Math.min(start.column, end.column),
    bottom: Math.max(start.row, end.row),
    right: Math.max(start.column, end.column),
  };
}

function contains(outer: Rectangle, inner: Rectangle) {
  return (
    inner.top >= outer.top &&
    inner.left >= outer.left &&
    inner.bottom <= outer.bottom &&
    inner.right <= outer.right
  );
}

function intersection(a: Rectangle, b: Rectangle): Rectangle | undefined {
  const top = Math.max(a.top, b.top);
  const left = Math.max(a.left, b.left);
  const bottom = Math.min(a.bottom, b.bottom);
  const right = Math.min(a.right, b.right);
  if (top <= bottom && left <= right) return { top, left, bottom, right };
}

function shiftCoordinate(point: Coordinate, edit: WardXlsxCellMove): Coordinate {
  return {
    ...point,
    row: point.row! + edit.to.row - edit.from.row,
    column: point.column! + edit.to.column - edit.from.column,
  };
}

function shiftRectangle(area: Rectangle, edit: WardXlsxCellMove): Rectangle {
  const dy = edit.to.row - edit.from.row;
  const dx = edit.to.column - edit.from.column;
  return {
    top: area.top + dy,
    left: area.left + dx,
    bottom: area.bottom + dy,
    right: area.right + dx,
  };
}

function rectangleReference({ top, left, bottom, right }: Rectangle) {
  const first = `${columnLetters(left)}${top + 1}`;
  return top === bottom && left === right ? first : `${first}:${columnLetters(right)}${bottom + 1}`;
}

export function rewriteMovedFormula(
  formula: string,
  owner: string | undefined,
  nextOwner: string | undefined,
  source: string,
  destination: string,
  edit: WardXlsxCellMove,
) {
  const moved = moveRectangle(edit.from, edit);
  return formulaReferences(formula, (ref, qualifier, original) => {
    const sheet = qualifier
      ? qualifier
          .slice(0, -1)
          .replace(/^'(.*)'$/s, "$1")
          .replaceAll("''", "'")
      : owner;
    const range = referenceRectangle(ref);
    const followsMove =
      sheet?.toLowerCase() === source.toLowerCase() && range && contains(moved, range);
    const nextSheet = followsMove ? destination : sheet;
    let sheetQualifier = qualifier;
    if (nextSheet && (!qualifier || nextSheet !== sheet)) {
      sheetQualifier =
        qualifier || nextSheet !== nextOwner ? `'${nextSheet.replaceAll("'", "''")}'!` : "";
    }
    return (
      sheetQualifier +
      (followsMove
        ? formatReference({
            start: shiftCoordinate(ref.start, edit),
            end: ref.end && shiftCoordinate(ref.end, edit),
          })
        : original)
    );
  });
}

function insertBeforeWorksheetParts(sheet: Document, element: Element, laterParts: string[]) {
  const root = sheet.documentElement;
  const after = Array.from(root.children).find((child) => laterParts.includes(child.localName));
  root.insertBefore(element, after ?? null);
}

const afterConditionalFormatting = [
  "dataValidations",
  "hyperlinks",
  "printOptions",
  "pageMargins",
  "pageSetup",
  "headerFooter",
  "rowBreaks",
  "colBreaks",
  "customProperties",
  "cellWatches",
  "ignoredErrors",
  "smartTags",
  "drawing",
  "legacyDrawing",
  "legacyDrawingHF",
  "picture",
  "oleObjects",
  "controls",
  "webPublishItems",
  "tableParts",
  "extLst",
];

function moveCellMerges(from: Document, to: Document, edit: WardXlsxCellMove) {
  const origin = moveRectangle(edit.from, edit);
  const destination = moveRectangle(edit.to, edit);
  const moving: Element[] = [];
  for (const sheet of new Set([from, to])) {
    const parent = elements(sheet, "mergeCells")[0];
    if (!parent) continue;
    for (const element of elements(parent, "mergeCell")) {
      const range = referenceRectangle(readRange(attribute(element, "ref")));
      if (!range) throw new Error("This Excel sheet contains an invalid merge.");
      if (sheet === from && intersection(range, origin)) {
        if (!contains(origin, range)) throw new Error("Cut the entire merged cell.");
        moving.push(element);
      } else if (
        sheet === to &&
        intersection(range, destination) &&
        !contains(destination, range)
      ) {
        throw new Error("The destination splits a merged cell.");
      } else if (sheet !== to || !contains(destination, range)) continue;
      element.remove();
    }
    if (parent.childElementCount) parent.setAttribute("count", String(parent.childElementCount));
    else parent.remove();
  }
  if (!moving.length) return;
  let parent = elements(to, "mergeCells")[0];
  if (!parent) {
    parent = to.createElementNS(to.documentElement.namespaceURI, "mergeCells");
    insertBeforeWorksheetParts(to, parent, [
      "phoneticPr",
      "conditionalFormatting",
      ...afterConditionalFormatting,
    ]);
  }
  for (const element of moving) {
    const range = referenceRectangle(readRange(attribute(element, "ref")))!;
    element.setAttribute("ref", rectangleReference(shiftRectangle(range, edit)));
    parent.append(to.adoptNode(element));
  }
  parent.setAttribute("count", String(parent.childElementCount));
}

function cutRectangle(area: Rectangle, hole: Rectangle): Rectangle[] {
  const inside = intersection(area, hole);
  if (!inside) return [area];
  return [
    { ...area, bottom: inside.top - 1 },
    { ...area, top: inside.bottom + 1 },
    { ...inside, left: area.left, right: inside.left - 1 },
    { ...inside, left: inside.right + 1, right: area.right },
  ].filter(({ top, bottom, left, right }) => top <= bottom && left <= right);
}

function moveCellConditions(
  sheets: readonly WardXlsxSheet[],
  from: WardXlsxSheet,
  to: WardXlsxSheet,
  edit: WardXlsxCellMove,
) {
  const origin = moveRectangle(edit.from, edit);
  const output = new Map<WardXlsxSheet, { node: Element; priority: number }[]>(
    sheets.map((sheet) => [sheet, []]),
  );
  for (const sheet of sheets) {
    for (const group of elements(sheet.xml, "conditionalFormatting")) {
      const refs = attribute(group, "sqref").trim().split(/\s+/).map(readRange);
      const ranges = refs.map(referenceRectangle);
      if (ranges.some((range) => !range))
        throw new Error("This Excel move cannot rewrite an unbounded conditional format.");
      const [first] = ranges as Rectangle[];
      const found = sheet === from && ranges.some((area) => area && intersection(origin, area));
      for (const rule of Array.from(group.children)) {
        const priority = Number(rule.getAttribute("priority") ?? "0");
        const fragments = !found
          ? [{ sheet, old: first!, sqref: attribute(group, "sqref") }]
          : (ranges as Rectangle[]).flatMap((area) => {
              const moved = intersection(area, origin);
              return [
                ...cutRectangle(area, origin).map((old) => ({
                  sheet,
                  old,
                  sqref: rectangleReference(old),
                })),
                ...(moved
                  ? [
                      {
                        sheet: to,
                        old: moved,
                        sqref: rectangleReference(shiftRectangle(moved, edit)),
                      },
                    ]
                  : []),
              ];
            });
        if (
          found &&
          !["expression", "cellIs", "containsText", "beginsWith", "endsWith"].includes(
            rule.getAttribute("type") ?? "",
          )
        )
          throw new Error("This cut intersects an unsupported conditional formatting rule.");
        for (const fragment of fragments) {
          const clone = fragment.sheet.xml.importNode(group.cloneNode(false) as Element, false);
          const clonedRule = fragment.sheet.xml.importNode(rule, true);
          clone.setAttribute("sqref", fragment.sqref);
          clone.append(clonedRule);
          for (const formula of elements(clone, "formula")) {
            const text = shiftFormula(
              formula.textContent ?? "",
              fragment.old.top - first!.top,
              fragment.old.left - first!.left,
            );
            formula.textContent = rewriteMovedFormula(
              text,
              sheet.name,
              fragment.sheet.name,
              from.name,
              to.name,
              edit,
            );
          }
          output.get(fragment.sheet)!.push({ node: clone, priority });
        }
      }
      group.remove();
    }
  }
  for (const [sheet, entries] of output) {
    entries.sort((a, b) => a.priority - b.priority);
    for (const [index, { node }] of entries.entries()) {
      node.firstElementChild!.setAttribute("priority", String(index + 1));
      insertBeforeWorksheetParts(sheet.xml, node, afterConditionalFormatting);
    }
  }
}

function moveWorksheetCells(from: Document, to: Document, edit: WardXlsxCellMove) {
  const origin = moveRectangle(edit.from, edit);
  const destination = moveRectangle(edit.to, edit);
  const moving: { cell: Element; row: number; column: number }[] = [];
  const targetData = elements(to, "sheetData")[0];
  if (!targetData) throw new Error("The destination has no worksheet cells.");
  for (const sheet of new Set([from, to])) {
    for (const cell of elements(sheet, "c")) {
      const coordinate = readRange(attribute(cell, "r")).start;
      const area = referenceRectangle({ start: coordinate })!;
      if (sheet === from && contains(origin, area)) {
        const next = shiftCoordinate(coordinate, edit);
        moving.push({ cell, row: next.row!, column: next.column! });
      } else if (sheet !== to || !contains(destination, area)) continue;
      cell.parentElement?.removeAttribute("spans");
      cell.remove();
    }
  }
  const rows = new Map(
    elements(targetData, "row").map((row) => [Number(attribute(row, "r")), row]),
  );
  for (const { cell, row, column } of moving) {
    let parent = rows.get(row + 1);
    if (!parent) {
      parent = to.createElementNS(to.documentElement.namespaceURI, "row");
      parent.setAttribute("r", String(row + 1));
      const after = Array.from(targetData.children).find(
        (node) => Number(attribute(node, "r")) > row + 1,
      );
      targetData.insertBefore(parent, after ?? null);
      rows.set(row + 1, parent);
    }
    cell.setAttribute("r", `${columnLetters(column)}${row + 1}`);
    const after = Array.from(parent.children).find(
      (node) => readRange(attribute(node, "r")).start.column! > column,
    );
    parent.insertBefore(to.adoptNode(cell), after ?? null);
  }
  const dimension = elements(to, "dimension")[0];
  const before = dimension && referenceRectangle(readRange(attribute(dimension, "ref")));
  if (dimension && before) {
    dimension.setAttribute(
      "ref",
      rectangleReference({
        top: Math.min(before.top, destination.top),
        left: Math.min(before.left, destination.left),
        bottom: Math.max(before.bottom, destination.bottom),
        right: Math.max(before.right, destination.right),
      }),
    );
  }
}

export function applyWardXlsxCellMove(
  sheets: readonly WardXlsxSheet[],
  workbook: Document,
  edit: WardXlsxCellMove,
) {
  const sheetAt = (index: number) =>
    sheets.find((sheet, ordinal) => (sheet.index ?? ordinal) === index);
  const from = sheetAt(edit.sheet);
  const to = sheetAt(edit.destinationSheet);
  if (
    !from ||
    !to ||
    !Number.isInteger(edit.width) ||
    !Number.isInteger(edit.height) ||
    edit.width < 1 ||
    edit.height < 1 ||
    ![edit.from, edit.to].every(
      ({ row, column }) =>
        Number.isInteger(row) &&
        Number.isInteger(column) &&
        row >= 0 &&
        column >= 0 &&
        row + edit.height <= limits.row &&
        column + edit.width <= limits.column,
    )
  )
    throw new Error("Choose a valid cut and paste area.");
  for (const sheet of new Set([from, to])) {
    for (const part of unsupportedSheetParts)
      if (elements(sheet.xml, part).length)
        throw new Error(`This cut would affect unsupported worksheet content (${part}).`);
  }
  moveCellMerges(from.xml, to.xml, edit);
  const origin = moveRectangle(edit.from, edit);
  for (const sheet of sheets) {
    expandSharedFormulas(sheet.xml);
    for (const formula of elements(sheet.xml, "f")) {
      const cell = formula.parentElement;
      if (cell?.localName !== "c") continue;
      const area = referenceRectangle(readRange(attribute(cell, "r")))!;
      formula.textContent = rewriteMovedFormula(
        formula.textContent ?? "",
        sheet.name,
        sheet === from && contains(origin, area) ? to.name : sheet.name,
        from.name,
        to.name,
        edit,
      );
    }
  }
  for (const name of elements(workbook, "definedName")) {
    const index = name.getAttribute("localSheetId");
    const owner = index === null ? undefined : sheetAt(Number(index))?.name;
    name.textContent = rewriteMovedFormula(
      name.textContent ?? "",
      owner,
      owner,
      from.name,
      to.name,
      edit,
    );
  }
  moveCellConditions(sheets, from, to, edit);
  moveWorksheetCells(from.xml, to.xml, edit);
}
