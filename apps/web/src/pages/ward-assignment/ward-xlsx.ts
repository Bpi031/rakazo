import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { formatAssignmentLabel } from "./assignment-label";
import type { AssignmentRow, WardDemo, WardMonth, WardSheet, WardSourceCell } from "./model";
import { assignedDoctor, assignmentDoctorIds, firstDoctorRow } from "./model";
import { formatPlannedLeave, readPlannedLeave } from "./planned-leave";
import { findWardCalendar, showWardCalendarDays } from "./ward-calendar";
import { applyWardXlsxCellMove, rewriteMovedFormula } from "./ward-xlsx-cell-move";
import {
  createDefaultWardStyles,
  createWardXlsxStyles,
  readWardWorkbookStyles,
} from "./ward-xlsx-cell-style";
import type { WardXlsxEdit, WardXlsxSheet } from "./ward-xlsx-structure";
import {
  applyWardXlsxStructure,
  expandSharedFormulas,
  rewriteFormula,
} from "./ward-xlsx-structure";

const bookPath = "xl/workbook.xml";
const relationshipsPath = "xl/_rels/workbook.xml.rels";
const worksheetType =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet";
const worksheetMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
const maxArchiveSize = 24 * 1024 * 1024;
const maxExpandedSize = 96 * 1024 * 1024;
const maxRenderedRows = 4_000;
const maxRenderedColumns = 256;
const spreadsheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationshipNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const wardStyleVersion = 3;

export function rewriteWardPendingFormulas(sheets: WardSheet[], edit: WardXlsxEdit): WardSheet[] {
  const target = sheets.find((sheet) => sheet.source?.native?.index === edit.sheet);
  if (!target) return sheets;
  const destination =
    edit.kind === "moveCells"
      ? sheets.find((sheet) => sheet.source?.native?.index === edit.destinationSheet)
      : undefined;
  return sheets.map((sheet) => {
    const native = sheet.source?.native;
    if (!native) return sheet;
    let changed = false;
    const positions =
      destination === sheet
        ? new Map(native.columns.map(({ key }, index) => [key, index]))
        : undefined;
    const rows = sheet.rows.map((row, rowIndex) => {
      let cells: AssignmentRow["cells"] | undefined;
      let sourceCells: AssignmentRow["sourceCells"];
      for (const [key, formula] of Object.entries(row.cells)) {
        const original = row.sourceCells?.[key];
        if (!formula.startsWith("=") || formula === original?.nativeValue) continue;
        let result: string;
        if (edit.kind === "moveCells" && destination) {
          const columnIndex = positions?.get(key) ?? -1;
          const moved =
            rowIndex >= edit.to.row &&
            rowIndex < edit.to.row + edit.height &&
            columnIndex >= edit.to.column &&
            columnIndex < edit.to.column + edit.width;
          result = rewriteMovedFormula(
            formula.slice(1),
            moved ? target.name : sheet.name,
            sheet.name,
            target.name,
            destination.name,
            edit,
          );
        } else if (edit.kind !== "moveCells") {
          result = rewriteFormula(formula.slice(1), sheet.name, target.name, edit);
        } else continue;
        const relocated = `=${result}`;
        if (relocated === formula) continue;
        cells ??= { ...row.cells };
        cells[key] = relocated;
        if (relocated === original?.nativeValue) {
          // The original package formula is also mapped, so this edit still must be written.
          sourceCells ??= { ...row.sourceCells };
          sourceCells[key] = { ...original, nativeValue: undefined };
        }
      }
      if (!cells) return row;
      changed = true;
      return { ...row, cells, ...(sourceCells && { sourceCells }) };
    });
    return changed ? { ...sheet, rows } : sheet;
  });
}

function nodes(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

function attribute(node: Element | undefined, key: string): string {
  return node?.getAttribute(key) ?? "";
}

function parseXml(bytes: Uint8Array | undefined, path: string): Document {
  if (!bytes) throw new Error(`The workbook is missing ${path}.`);
  const xml = strFromU8(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error(`Invalid XML in ${path}.`);
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (nodes(document, "parsererror").length) throw new Error(`Invalid XML in ${path}.`);
  return document;
}

function encodeXml(document: Document): Uint8Array<ArrayBuffer> {
  return new Uint8Array(strToU8(new XMLSerializer().serializeToString(document)));
}

function openArchive(bytes: Uint8Array) {
  if (bytes.byteLength > maxArchiveSize) throw new Error("Choose a workbook under 24 MB.");
  let expandedSize = 0;
  return unzipSync(bytes, {
    filter({ originalSize }) {
      expandedSize += originalSize;
      if (expandedSize > maxExpandedSize) throw new Error("The expanded workbook is too large.");
      return true;
    },
  });
}

function targetPath(relationship: Element): string {
  const base = new URL("https://workbook.invalid/xl/workbook.xml");
  const url = new URL(attribute(relationship, "Target"), base);
  if (
    attribute(relationship, "TargetMode") === "External" ||
    url.origin !== base.origin ||
    !url.pathname.startsWith("/xl/") ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid workbook relationship.");
  return decodeURIComponent(url.pathname.slice(1));
}

function cellString(node: Element | undefined): string {
  return node
    ? nodes(node, "t")
        .filter((text) => text.parentElement?.localName !== "rPh")
        .map((text) => text.textContent ?? "")
        .join("")
    : "";
}

export function readPackage(bytes: Uint8Array) {
  const archive = openArchive(bytes);
  const book = parseXml(archive[bookPath], bookPath);
  const relationships = parseXml(archive[relationshipsPath], relationshipsPath);
  const relations = nodes(relationships, "Relationship");
  const sheets = nodes(book, "sheet").flatMap((sheet, index) => {
    const id =
      sheet.getAttributeNS(relationshipNamespace, "id") ??
      Array.from(sheet.attributes).find((entry) => entry.localName === "id")?.value;
    const relation = relations.find((entry) => attribute(entry, "Id") === id);
    if (!relation || !attribute(relation, "Type").endsWith("/worksheet")) return [];
    const path = targetPath(relation);
    return [{ name: attribute(sheet, "name"), path, index, xml: parseXml(archive[path], path) }];
  });
  if (!sheets.length) throw new Error("The file does not contain worksheets.");
  const stringsRelation = relations.find((entry) =>
    attribute(entry, "Type").endsWith("/sharedStrings"),
  );
  const stringEntries = stringsRelation
    ? nodes(parseXml(archive[targetPath(stringsRelation)], "shared strings"), "si")
    : [];
  const strings = stringEntries.map(cellString);
  const stylesRelation = relations.find((entry) => attribute(entry, "Type").endsWith("/styles"));
  const stylesPath = stylesRelation ? targetPath(stylesRelation) : undefined;
  const styles = stylesPath ? parseXml(archive[stylesPath], "styles") : undefined;
  const themeRelation = relations.find((entry) => attribute(entry, "Type").endsWith("/theme"));
  const theme = themeRelation ? parseXml(archive[targetPath(themeRelation)], "theme") : undefined;
  return {
    archive,
    book,
    relationships,
    sheets,
    strings,
    stringEntries,
    styles,
    stylesPath,
    theme,
  };
}

export function readWardXlsxPreviewParts(source: NonNullable<WardMonth["nativeWorkbook"]>) {
  const { sheets, book, styles, theme } = readPackage(source.bytes);
  replayWardXlsxEdits(sheets, book, source.edits);
  return { sheets, styles, theme, date1904: workbookUses1904(book) };
}

function workbookUses1904(book: Document) {
  const dateSystem = attribute(nodes(book, "workbookPr")[0], "date1904");
  return dateSystem === "1" || dateSystem === "true";
}

export function excelColumnName(index: number): string {
  let value = index + 1;
  let name = "";
  while (value > 0) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

export function excelCellPosition(address: string) {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(address);
  if (!match) return null;
  const column = [...match[1]!].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0);
  return { col: column - 1, row: Number(match[2]) - 1 };
}

export function excelCellValue(cell: Element, strings: readonly string[]) {
  const raw = nodes(cell, "v")[0]?.textContent ?? "";
  const type = attribute(cell, "t");
  if (type === "s") return strings[Number(raw)] ?? "";
  if (type === "inlineStr") return cellString(nodes(cell, "is")[0]);
  if (type === "b") return raw === "1" ? "TRUE" : "FALSE";
  return raw;
}

function valuesForCell(cell: Element, strings: readonly string[]) {
  const display = excelCellValue(cell, strings);
  const formula = nodes(cell, "f")[0];
  return {
    display,
    value: formula?.textContent ? `=${formula.textContent}` : display,
    reviewReadOnly:
      !!formula ||
      cell.hasAttribute("cm") ||
      cell.hasAttribute("vm") ||
      attribute(cell, "t") === "e",
  };
}

export function importWardXlsx(bytes: Uint8Array, fileName: string): WardMonth {
  const input = readPackage(bytes);
  const styles = readWardWorkbookStyles(input.styles, input.theme);
  const date1904 = workbookUses1904(input.book);
  const sheets: WardSheet[] = input.sheets.map(({ name, index, xml }) => {
    const body = nodes(xml, "sheetData")[0];
    const storedRows = body ? nodes(body, "row") : [];
    const merges = nodes(xml, "mergeCell").flatMap((merge) => {
      const [from, to] = attribute(merge, "ref").split(":").map(excelCellPosition);
      return from && to ? [{ from, to }] : [];
    });
    let rowCount = Math.max(1, ...storedRows.map((row) => Number(attribute(row, "r"))));
    let colCount = 1;
    for (const cell of body ? nodes(body, "c") : []) {
      const position = excelCellPosition(attribute(cell, "r"));
      if (position) colCount = Math.max(colCount, position.col + 1);
    }
    for (const { to } of merges) {
      rowCount = Math.max(rowCount, to.row + 1);
      colCount = Math.max(colCount, to.col + 1);
    }
    if (rowCount > maxRenderedRows || colCount > maxRenderedColumns)
      throw new Error("This workbook is larger than the editor can open safely.");
    const rowId = (row: number) => `worksheet-${index}-row-${row}`;
    const rows: AssignmentRow[] = Array.from({ length: rowCount }, (_, row) => ({
      id: rowId(row),
      corpId: null,
      sourceRow: row + 1,
      cells: {},
      sourceCells: {},
    }));
    for (const record of storedRows) {
      const row = rows[Number(attribute(record, "r")) - 1];
      if (!row) continue;
      const points = Number(attribute(record, "ht"));
      if (points > 0) row.sourceHeight = points * (4 / 3);
      for (const cell of nodes(record, "c")) {
        const key = attribute(cell, "r").replace(/\d+$/, "");
        const { display, value, reviewReadOnly } = valuesForCell(cell, input.strings);
        if (value) row.cells[key] = value;
        const styleId = attribute(cell, "s") || "0";
        row.sourceCells![key] = {
          ...styles[Number(styleId)],
          text: display,
          nativeValue: value,
          nativeStyleId: styleId,
          ...(reviewReadOnly && { reviewReadOnly }),
        };
      }
    }
    const format = nodes(xml, "sheetFormatPr")[0];
    const defaultWidth = Number(attribute(format, "defaultColWidth")) || 8.43;
    const columnRanges = nodes(xml, "col");
    const columns = Array.from({ length: colCount }, (_, col) => {
      const setting = columnRanges.find(
        (range) =>
          Number(attribute(range, "min")) <= col + 1 && col + 1 <= Number(attribute(range, "max")),
      );
      const width = Number(attribute(setting, "width")) || defaultWidth;
      return {
        key: excelColumnName(col),
        width: Math.max(26, Math.round(width * 7 + 5)),
        hidden: attribute(setting, "hidden") === "1",
      };
    });
    const leavePartners: Record<string, string> = {};
    for (const row of rows.slice(0, 12))
      for (const [position, { key }] of columns.entries())
        if (position > 0 && /^(?:planned\s+leave)$/i.test(row.cells[key]?.trim() ?? ""))
          leavePartners[columns[position - 1]!.key] = key;
    const pane = nodes(xml, "pane")[0];
    const frozen = attribute(pane, "state").startsWith("frozen");
    const frozenThrough = frozen
      ? (columns[Number(attribute(pane, "xSplit")) - 1]?.key ?? null)
      : null;
    const frozenRows = frozen ? Number(attribute(pane, "ySplit")) || 0 : 0;
    const calendar = findWardCalendar(rows, columns, date1904);
    if (calendar)
      showWardCalendarDays(rows[calendar.calendarHeader]!, calendar.dailyColumns, date1904);
    return {
      id: `worksheet-${index}`,
      name,
      rows,
      layout: { doctorColumns: [], frozenThrough },
      source: {
        titleLines: [],
        native: {
          index,
          columns,
          frozenRows,
          leavePartners,
          ...(calendar ?? { dailyColumns: [] }),
          ...(date1904 && { calendarDate1904: true }),
        },
        merges: merges.map(({ from, to }) => ({
          columns: columns.slice(from.col, to.col + 1).map(({ key }) => key),
          rowIds: rows.slice(from.row, to.row + 1).map(({ id }) => id),
        })),
      },
    };
  });
  return {
    sheets,
    special: [],
    plannedLeave: {},
    nativeWorkbook: { fileName, bytes, edits: [], styleVersion: wardStyleVersion },
  };
}

export function refreshSavedWardStyles(workbook: WardDemo): WardDemo {
  const stylesBySource = new Map<Uint8Array, { palette: WardSourceCell[]; date1904: boolean }>();
  const months = { ...workbook.months };
  for (const [month, saved] of Object.entries(months)) {
    const source = saved.nativeWorkbook;
    if (!source || (source.styleVersion ?? 0) >= wardStyleVersion) continue;
    let originalStyles = stylesBySource.get(source.bytes);
    if (!originalStyles) {
      const { styles, theme, book } = readPackage(source.bytes);
      originalStyles = {
        palette: readWardWorkbookStyles(styles, theme),
        date1904: workbookUses1904(book),
      };
      stylesBySource.set(source.bytes, originalStyles);
    }
    const { palette, date1904 } = originalStyles;
    months[month] = {
      ...saved,
      nativeWorkbook: { ...source, styleVersion: wardStyleVersion },
      sheets: saved.sheets.map((sheet) => {
        const rows = sheet.rows.map((row) => {
          if (!row.sourceCells || !palette.length) return row;
          const sourceCells = Object.fromEntries(
            Object.entries(row.sourceCells).map(([key, cell]) => {
              const { nativeStyleId, nativeFormat, text, nativeValue, reviewReadOnly } = cell;
              const current =
                nativeStyleId === undefined ? undefined : palette[Number(nativeStyleId)];
              return [
                key,
                current
                  ? { ...current, nativeStyleId, nativeFormat, text, nativeValue, reviewReadOnly }
                  : cell,
              ] as const;
            }),
          );
          return { ...row, sourceCells };
        });
        const native = sheet.source?.native;
        if (!native) return { ...sheet, rows };
        const { dailyColumns, calendarHeader, calendarWeekdayRow: _oldWeekday, ...base } = native;
        const oldDateRow = rows[calendarHeader ?? -1];
        if (oldDateRow?.sourceCells && calendarHeader !== undefined) {
          const sourceCells = { ...oldDateRow.sourceCells };
          for (const key of dailyColumns) {
            const cell = sourceCells[key];
            if (cell?.nativeValue && /^\d+$/.test(cell.nativeValue))
              sourceCells[key] = { ...cell, text: cell.nativeValue };
          }
          rows[calendarHeader] = { ...oldDateRow, sourceCells };
        }
        const calendar = findWardCalendar(rows, native.columns, date1904);
        if (calendar)
          showWardCalendarDays(rows[calendar.calendarHeader]!, calendar.dailyColumns, date1904);
        // Preserve the range already configured by older workbooks once, without using dates on new edits.
        const oldStart = Math.max(native.frozenRows, (calendarHeader ?? -2) + 2);
        const oldAnchor = sheet.layout?.doctorColumns?.length && rows[oldStart]?.id;
        return {
          ...sheet,
          rows,
          ...(oldAnchor &&
            sheet.layout?.firstDoctorRowId === undefined && {
              layout: { ...sheet.layout, firstDoctorRowId: oldAnchor },
            }),
          source: {
            ...sheet.source!,
            native: {
              ...base,
              ...(calendar ?? { dailyColumns: [] }),
              ...(date1904 && { calendarDate1904: true as const }),
            },
          },
        };
      }),
    };
  }
  return stylesBySource.size ? { ...workbook, months } : workbook;
}

function make(document: Document, name: string): Element {
  return document.createElementNS(document.documentElement.namespaceURI, name);
}

export function getOrInsertCell(xml: Document, row: Element, address: string) {
  let cell = Array.from(row.children).find((child) => attribute(child, "r") === address);
  if (!cell) {
    cell = make(xml, "c");
    cell.setAttribute("r", address);
    const col = excelCellPosition(address)!.col;
    const following = Array.from(row.children).find(
      (child) => (excelCellPosition(attribute(child, "r"))?.col ?? Infinity) > col,
    );
    row.insertBefore(cell, following ?? null);
  }
  return cell;
}

function addTextCell(
  xml: Document,
  row: Element,
  address: string,
  value: string,
  formula: boolean,
) {
  const cell = getOrInsertCell(xml, row, address);
  for (const child of Array.from(cell.children))
    if (["f", "v", "is"].includes(child.localName)) child.remove();
  cell.removeAttribute("t");
  if (!value) return;
  if (formula && value.startsWith("=")) {
    const f = make(xml, "f");
    f.textContent = value.slice(1);
    cell.prepend(f);
  } else if (formula && /^-?(?:\d+\.\d+|0|[1-9]\d*)$/.test(value)) {
    const v = make(xml, "v");
    v.textContent = value;
    cell.prepend(v);
  } else {
    cell.setAttribute("t", "inlineStr");
    const inline = make(xml, "is");
    const text = make(xml, "t");
    text.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
    text.textContent = value;
    inline.append(text);
    cell.prepend(inline);
  }
}

function appendSheet(
  input: ReturnType<typeof readPackage>,
  tableName: string,
  cells: readonly (readonly string[])[],
  keepBlankCells = false,
) {
  const { archive, book, relationships } = input;
  if (
    nodes(book, "sheet").some(
      (sheet) => attribute(sheet, "name").toLowerCase() === tableName.toLowerCase(),
    )
  )
    throw new Error(`A worksheet named “${tableName}” already exists.`);
  const sheetList = nodes(book, "sheets")[0];
  if (!sheetList) throw new Error("The workbook has no sheet index.");
  const nextId =
    1 + Math.max(0, ...nodes(book, "sheet").map((sheet) => Number(attribute(sheet, "sheetId"))));
  let number = nextId;
  while (archive[`xl/worksheets/sheet${number}.xml`]) number++;
  const path = `xl/worksheets/sheet${number}.xml`;
  const usedRelations = new Set(
    nodes(relationships, "Relationship").map((relation) => attribute(relation, "Id")),
  );
  let relationId = "rIdWardContactList";
  while (usedRelations.has(relationId)) relationId += "_";
  const relation = make(relationships, "Relationship");
  relation.setAttribute("Id", relationId);
  relation.setAttribute("Type", worksheetType);
  relation.setAttribute("Target", path.slice(3));
  relationships.documentElement.append(relation);
  const sheet = make(book, "sheet");
  sheet.setAttribute("name", tableName);
  sheet.setAttribute("sheetId", String(nextId));
  sheet.setAttributeNS(relationshipNamespace, "r:id", relationId);
  sheetList.append(sheet);
  const types = parseXml(archive["[Content_Types].xml"], "content types");
  const override = make(types, "Override");
  override.setAttribute("PartName", `/${path}`);
  override.setAttribute("ContentType", worksheetMime);
  types.documentElement.append(override);
  const xml = book.implementation.createDocument(spreadsheetNamespace, "worksheet");
  const views = make(xml, "sheetViews");
  const view = make(xml, "sheetView");
  view.setAttribute("workbookViewId", "0");
  views.append(view);
  xml.documentElement.append(views);
  const body = make(xml, "sheetData");
  xml.documentElement.append(body);
  for (const [index, line] of cells.entries()) {
    const row = make(xml, "row");
    row.setAttribute("r", String(index + 1));
    body.append(row);
    for (const [col, value] of line.entries())
      if (value || keepBlankCells)
        addTextCell(xml, row, `${excelColumnName(col)}${index + 1}`, value, false);
  }
  archive[path] = encodeXml(xml);
  archive[relationshipsPath] = encodeXml(relationships);
  archive["[Content_Types].xml"] = encodeXml(types);
}

export function addWardXlsxSheet(current: WardMonth, name: string): WardMonth {
  const source = current.nativeWorkbook;
  if (!source) throw new Error("Open an Excel workbook first.");
  if (
    !name.trim() ||
    name.length > 31 ||
    /[:\\/?*[\]]/.test(name) ||
    name.startsWith("'") ||
    name.endsWith("'")
  )
    throw new Error("Choose a valid Excel sheet name of up to 31 characters.");
  const input = readPackage(source.bytes);
  appendSheet(input, name, [Array.from({ length: 8 }, () => "")], true);
  input.archive[bookPath] = encodeXml(input.book);
  const bytes = zipSync(input.archive, { level: 3 });
  const created = importWardXlsx(bytes, source.fileName).sheets.at(-1);
  if (!created || created.name !== name) throw new Error("Could not create the worksheet.");
  return {
    ...current,
    sheets: [...current.sheets, created],
    nativeWorkbook: { ...source, bytes },
  };
}

function updatePane(xml: Document, columnCount: number, rowCount: number): boolean {
  const view = nodes(xml, "sheetView")[0];
  if (!view) return false;
  let pane = nodes(view, "pane")[0];
  if (
    (Number(attribute(pane, "xSplit")) || 0) === columnCount &&
    (Number(attribute(pane, "ySplit")) || 0) === rowCount
  )
    return false;
  if (!columnCount && !rowCount) {
    pane?.remove();
  } else {
    pane ??= make(xml, "pane");
    if (!pane.parentElement) view.prepend(pane);
    for (const [key, count] of [
      ["xSplit", columnCount],
      ["ySplit", rowCount],
    ] as const) {
      if (count) pane.setAttribute(key, String(count));
      else pane.removeAttribute(key);
    }
    pane.setAttribute("topLeftCell", `${excelColumnName(columnCount)}${rowCount + 1}`);
    pane.setAttribute("state", "frozen");
    pane.setAttribute(
      "activePane",
      columnCount ? (rowCount ? "bottomRight" : "topRight") : "bottomLeft",
    );
  }
  for (const selection of nodes(view, "selection")) selection.remove();
  return true;
}

function setWidth(xml: Document, body: Element, index: number, pixels: number) {
  let columns = nodes(xml, "cols")[0];
  if (!columns) {
    columns = make(xml, "cols");
    body.before(columns);
  }
  const original = Array.from(columns.children).find(
    (element) =>
      Number(attribute(element, "min")) <= index && index <= Number(attribute(element, "max")),
  );
  const updated = original ? (original.cloneNode() as Element) : make(xml, "col");
  updated.setAttribute("min", String(index));
  updated.setAttribute("max", String(index));
  updated.setAttribute("width", String((pixels - 5) / 7));
  updated.setAttribute("customWidth", "1");
  if (!original) {
    const following = Array.from(columns.children).find(
      (element) => Number(attribute(element, "min")) > index,
    );
    columns.insertBefore(updated, following ?? null);
    return;
  }
  if (Number(attribute(original, "min")) < index) {
    const before = original.cloneNode() as Element;
    before.setAttribute("max", String(index - 1));
    original.before(before);
  }
  original.before(updated);
  if (Number(attribute(original, "max")) > index) {
    const after = original.cloneNode() as Element;
    after.setAttribute("min", String(index + 1));
    original.before(after);
  }
  original.remove();
}

function updateMerges(xml: Document, sheet: WardSheet) {
  const native = sheet.source?.native;
  if (!native?.mergesEdited) return;
  const mergeCells = make(xml, "mergeCells");
  const positions = new Map(sheet.rows.map((row, index) => [row.id, index]));
  const columns = new Map(native.columns.map(({ key }, index) => [key, index]));
  for (const merge of sheet.source?.merges ?? []) {
    const rowIndices = merge.rowIds.map((id) => positions.get(id));
    const colIndices = merge.columns.map((key) => columns.get(key));
    const row = rowIndices[0];
    const col = colIndices[0];
    if (
      row === undefined ||
      col === undefined ||
      rowIndices.some((index, offset) => index !== row + offset) ||
      colIndices.some((index, offset) => index !== col + offset)
    )
      throw new Error(`A merged range in ${sheet.name} is no longer contiguous.`);
    const ref = `${excelColumnName(col)}${row + 1}:${excelColumnName(col + colIndices.length - 1)}${row + rowIndices.length}`;
    const cell = make(xml, "mergeCell");
    cell.setAttribute("ref", ref);
    mergeCells.append(cell);
  }
  mergeCells.setAttribute("count", String(mergeCells.children.length));
  const old = nodes(xml, "mergeCells")[0];
  if (!mergeCells.children.length) old?.remove();
  else if (old) old.replaceWith(mergeCells);
  else {
    const following = Array.from(xml.documentElement.children).find((child) =>
      [
        "phoneticPr",
        "conditionalFormatting",
        "dataValidations",
        "hyperlinks",
        "printOptions",
        "pageMargins",
        "pageSetup",
        "extLst",
      ].includes(child.localName),
    );
    xml.documentElement.insertBefore(mergeCells, following ?? null);
  }
}

function requireRecalculation(input: ReturnType<typeof readPackage>) {
  const { archive, book, relationships } = input;
  const chain = nodes(relationships, "Relationship").find((node) =>
    attribute(node, "Type").endsWith("/calcChain"),
  );
  if (chain) {
    const path = targetPath(chain);
    delete archive[path];
    chain.remove();
    const types = parseXml(archive["[Content_Types].xml"], "content types");
    nodes(types, "Override")
      .find((node) => attribute(node, "PartName") === `/${path}`)
      ?.remove();
    archive["[Content_Types].xml"] = encodeXml(types);
    archive[relationshipsPath] = encodeXml(relationships);
  }
  const calculation = nodes(book, "calcPr")[0];
  if (calculation) calculation.setAttribute("fullCalcOnLoad", "1");
}

export function validateWardXlsxEdits(
  source: NonNullable<WardMonth["nativeWorkbook"]>,
  edits: typeof source.edits,
) {
  const input = readPackage(source.bytes);
  replayWardXlsxEdits(input.sheets, input.book, edits);
}

export function replayWardXlsxEdits(
  sheets: readonly WardXlsxSheet[],
  book: Document,
  edits: readonly WardXlsxEdit[],
) {
  for (const edit of edits) {
    if (edit.kind === "moveCells") applyWardXlsxCellMove(sheets, book, edit);
    else applyWardXlsxStructure(sheets, book, edit);
  }
}

function attachWardStylePart({ archive, relationships }: ReturnType<typeof readPackage>) {
  let path = "xl/styles.xml";
  let suffix = 1;
  while (archive[path]) path = `xl/wardStyles${suffix++}.xml`;
  const usedIds = new Set(
    nodes(relationships, "Relationship").map((node) => attribute(node, "Id")),
  );
  let relationshipId = "rIdWardStyles";
  while (usedIds.has(relationshipId)) relationshipId += "_";
  const relation = make(relationships, "Relationship");
  relation.setAttribute("Id", relationshipId);
  relation.setAttribute("Type", `${relationshipNamespace}/styles`);
  relation.setAttribute("Target", path.slice(3));
  relationships.documentElement.append(relation);
  archive[relationshipsPath] = encodeXml(relationships);

  const types = parseXml(archive["[Content_Types].xml"], "content types");
  const override = make(types, "Override");
  override.setAttribute("PartName", `/${path}`);
  override.setAttribute(
    "ContentType",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
  );
  types.documentElement.append(override);
  archive["[Content_Types].xml"] = encodeXml(types);
  return path;
}

export function exportWardXlsx(
  workbook: WardMonth,
  month: string,
  doctors: Readonly<Record<string, { name: string }>>,
  contactCells?: readonly (readonly string[])[],
): Uint8Array {
  const source = workbook.nativeWorkbook;
  if (!source) throw new Error("Open an Excel workbook before exporting.");
  const input = readPackage(source.bytes);
  let styles = input.styles;
  let styleWriter = styles ? createWardXlsxStyles(styles) : undefined;
  replayWardXlsxEdits(input.sheets, input.book, source.edits);
  let changed = source.edits.length > 0;
  for (const sheet of workbook.sheets) {
    const native = sheet.source?.native;
    const entry = native && input.sheets.find(({ index }) => index === native.index);
    if (!native || !entry) continue;
    const { xml, path } = entry;
    const body = nodes(xml, "sheetData")[0];
    if (!body) throw new Error("A worksheet has no cell data.");
    const existingRows = new Map(
      Array.from(body.children).map((row) => [Number(attribute(row, "r")), row]),
    );
    const dimension = nodes(xml, "dimension")[0];
    const dimensionRef = attribute(dimension, "ref").split(":");
    const dimensionEnd = excelCellPosition(dimensionRef.at(-1) ?? "");
    let lastRow = dimensionEnd?.row ?? 0;
    let lastCol = dimensionEnd?.col ?? 0;
    const ensureRow = (rowNumber: number) => {
      const existing = existingRows.get(rowNumber);
      if (existing) return existing;
      const row = make(xml, "row");
      row.setAttribute("r", String(rowNumber));
      const following = Array.from(body.children).find(
        (candidate) => Number(attribute(candidate, "r")) > rowNumber,
      );
      body.insertBefore(row, following ?? null);
      existingRows.set(rowNumber, row);
      return row;
    };
    const doctorColumns = new Set(sheet.layout?.doctorColumns ?? []);
    const doctorStart = firstDoctorRow(sheet) ?? sheet.rows.length;
    const leaveOwners = new Map(
      Object.entries(native.leavePartners).map(([doctor, leave]) => [leave, doctor]),
    );
    let sheetChanged = source.edits.length > 0;
    const sharedFormulas = new Set(
      nodes(xml, "f")
        .filter((formula) => formula.getAttribute("t") === "shared")
        .map((formula) => attribute(formula.parentElement ?? undefined, "r")),
    );
    const boundary = sheet.layout?.frozenThrough;
    if (boundary !== undefined) {
      const frozenColumns = boundary
        ? native.columns.findIndex(({ key }) => key === boundary) + 1
        : 0;
      if (updatePane(xml, frozenColumns, native.frozenRows)) sheetChanged = true;
    }
    for (const [index, column] of native.columns.entries()) {
      const width = sheet.layout?.columnWidths?.[column.key];
      if (width === undefined || width === column.width) continue;
      setWidth(xml, body, index + 1, width);
      sheetChanged = true;
    }
    if (native.mergesEdited) {
      updateMerges(xml, sheet);
      sheetChanged = true;
    }
    const mergedFollowers = new Set<string>();
    for (const merge of nodes(xml, "mergeCell")) {
      const [from, to] = attribute(merge, "ref").split(":").map(excelCellPosition);
      if (!from || !to) continue;
      for (let row = from.row; row <= to.row; row++)
        for (let col = from.col; col <= to.col; col++)
          if (row !== from.row || col !== from.col) mergedFollowers.add(`${col}:${row}`);
    }
    for (const [index, assignment] of sheet.rows.entries()) {
      const rowNumber = index + 1;
      const existingRow = existingRows.get(rowNumber);
      const stylesAt = new Map(
        Array.from(existingRow?.children ?? []).map((cell) => [
          attribute(cell, "r"),
          attribute(cell, "s") || "0",
        ]),
      );
      if (
        assignment.sourceHeight &&
        Math.abs(Number(attribute(existingRow, "ht")) - assignment.sourceHeight * 0.75) > 0.001
      ) {
        const row = ensureRow(rowNumber);
        row.setAttribute("ht", String(assignment.sourceHeight * 0.75));
        row.setAttribute("customHeight", "1");
        sheetChanged = true;
      }
      for (const [col, { key }] of native.columns.entries()) {
        const original = assignment.sourceCells?.[key];
        const owner = leaveOwners.get(key);
        const doctor = doctorColumns.has(key) ? assignedDoctor(assignment, key) : "";
        const leaveDoctor =
          index >= doctorStart && owner && doctorColumns.has(owner)
            ? assignedDoctor(assignment, owner)
            : "";
        const leaveEntry = leaveDoctor ? workbook.plannedLeave?.[leaveDoctor] : undefined;
        const leave = leaveEntry === undefined ? undefined : readPlannedLeave(leaveEntry, month);
        const text = doctor
          ? formatAssignmentLabel(doctors[doctor]?.name ?? doctor, assignment.appearance?.[key])
          : leaveDoctor && leave && !leave.needsReview
            ? formatPlannedLeave(leave.days)
            : (assignment.cells[key] ?? "");
        const address = `${excelColumnName(col)}${rowNumber}`;
        if (original?.nativeFormat && !styleWriter) {
          styles = createDefaultWardStyles();
          styleWriter = createWardXlsxStyles(styles);
        }
        const styleId = original?.nativeFormat
          ? styleWriter!.styleId(original.nativeStyleId ?? "0", original.nativeFormat)
          : original?.nativeStyleId;
        const styleChanged = styleId !== undefined && styleId !== (stylesAt.get(address) ?? "0");
        const valueChanged =
          text !== (original?.nativeValue ?? "") &&
          (!(doctor || leaveDoctor) || !mergedFollowers.has(`${col}:${index}`));
        if (!styleChanged && !valueChanged) continue;
        lastRow = Math.max(lastRow, index);
        lastCol = Math.max(lastCol, col);
        const row = ensureRow(rowNumber);
        if (valueChanged) {
          if (sharedFormulas.has(address)) {
            expandSharedFormulas(xml, false);
            sharedFormulas.clear();
          }
          addTextCell(xml, row, address, text, !doctor && !leaveDoctor);
        }
        if (styleChanged) {
          const cell = getOrInsertCell(xml, row, address);
          if (styleId === "0") cell.removeAttribute("s");
          else cell.setAttribute("s", styleId);
        }
        sheetChanged = true;
      }
    }
    if (sheetChanged) {
      if (dimension && (lastRow !== dimensionEnd?.row || lastCol !== dimensionEnd?.col)) {
        dimension.setAttribute(
          "ref",
          `${dimensionRef[0]}:${excelColumnName(lastCol)}${lastRow + 1}`,
        );
      }
      input.archive[path] = encodeXml(xml);
      changed = true;
    }
  }
  const regularIds = new Set(
    workbook.sheets.flatMap((sheet) => sheet.rows.flatMap(assignmentDoctorIds)),
  );
  const additional = workbook.special.filter((row) => row.corpId && !regularIds.has(row.corpId));
  if (additional.length) {
    appendSheet(input, "Additional doctors", [
      ["Doctor", "Reason"],
      ...additional.flatMap((row) =>
        row.corpId ? [[doctors[row.corpId]?.name ?? row.corpId, row.cells.notes ?? ""]] : [],
      ),
    ]);
    changed = true;
  }
  if (contactCells) {
    appendSheet(input, "Doctor Contact List", contactCells);
    changed = true;
  }
  if (!changed) return source.bytes.slice();
  if (styleWriter?.changed() && styles)
    input.archive[input.stylesPath ?? attachWardStylePart(input)] = encodeXml(styles);
  requireRecalculation(input);
  input.archive[bookPath] = encodeXml(input.book);
  return zipSync(input.archive, { level: 3 });
}
