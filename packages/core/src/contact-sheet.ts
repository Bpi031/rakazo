/// <reference lib="dom" />
import { strFromU8, unzipSync } from "fflate";

const WORKBOOK = "xl/workbook.xml";
const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PART_BYTES = 8 * 1024 * 1024;

export class ContactWorkbookError extends Error {
  constructor(
    readonly code:
      | "file"
      | "limit"
      | "sheet"
      | "header"
      | "mapping"
      | "duplicate"
      | "formula"
      | "numericId"
      | "cell"
      | "empty",
    readonly line?: number,
  ) {
    super(code);
    this.name = "ContactWorkbookError";
  }
}

function archive(bytes: Uint8Array, smart: boolean) {
  if (bytes.byteLength > MAX_FILE_BYTES) {
    if (smart) throw new ContactWorkbookError("limit");
    throw new Error("Choose an Excel file smaller than 5 MB.");
  }
  let total = 0;
  return (paths: readonly string[]) => {
    const seen = new Set<string>();
    let entries = 0;
    return unzipSync(bytes, {
      filter({ name, originalSize, size, compression }) {
        if (smart && ++entries > 2048) throw new ContactWorkbookError("limit");
        if (!paths.includes(name)) return false;
        if (seen.has(name) || (!compression && size !== originalSize))
          throw new ContactWorkbookError("file");
        seen.add(name);
        total += originalSize;
        if (smart && (originalSize > MAX_PART_BYTES || total > 16 * 1024 * 1024))
          throw new ContactWorkbookError("limit");
        if (originalSize > MAX_PART_BYTES) throw new Error("A worksheet is too large to import.");
        return true;
      },
    });
  };
}

function elements(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

function readXml(
  bytes: Uint8Array | undefined,
  label: string,
  parser: DOMParser,
  smart: boolean,
): Document {
  if (!bytes) throw new Error(`The workbook is missing ${label}.`);
  const text = strFromU8(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error(`Invalid XML in ${label}.`);
  // Bound DOM allocation as well as the inflated XML size on the chat path.
  if (smart) {
    let nodes = 0;
    for (const _tag of text.matchAll(/<(?!\/)/g))
      if (++nodes > 120_000) throw new ContactWorkbookError("limit");
  }
  const document = parser.parseFromString(text, "application/xml");
  if (elements(document, "parsererror").length) throw new Error(`Invalid XML in ${label}.`);
  return document;
}

function relationPath(relation: Element | undefined, type: string): string {
  const target = relation?.getAttribute("Target");
  if (
    !target ||
    !relation?.getAttribute("Type")?.endsWith(`/${type}`) ||
    relation.getAttribute("TargetMode") === "External"
  ) {
    throw new Error(`The workbook has an invalid ${type} relationship.`);
  }
  const base = new URL("https://workbook.invalid/xl/workbook.xml");
  const url = new URL(target, base);
  const pathname = decodeURIComponent(url.pathname);
  if (url.origin !== base.origin || url.search || url.hash || !pathname.startsWith("/xl/")) {
    throw new Error(`The workbook has an invalid ${type} relationship.`);
  }
  return pathname.slice(1);
}

function spreadsheetText(root: Element): string {
  // Phonetic annotations are separate from the actual text in well-formed XLSX cells.
  return elements(root, "t")
    .filter((node) => node.parentElement?.localName !== "rPh")
    .map((node) => node.textContent ?? "")
    .join("");
}

function cellText(cell: Element, strings: readonly string[], line: number): string {
  if (elements(cell, "f").length) {
    throw new Error(`Excel row ${line} contains a formula. Paste its value before importing.`);
  }
  const type = cell.getAttribute("t");
  const raw = elements(cell, "v")[0]?.textContent ?? "";
  if (type === "s") {
    const value = strings[Number(raw)];
    if (!/^\d+$/.test(raw) || value === undefined) {
      throw new Error(`Excel row ${line} has an invalid text value.`);
    }
    return value;
  }
  if (type === "inlineStr") return spreadsheetText(cell);
  if (type === "e" || type === "b" || type === "d") {
    throw new Error(`Excel row ${line} contains a cell that must be text.`);
  }
  return raw;
}

export function openContactBook(bytes: Uint8Array, parser: DOMParser, smart: boolean) {
  const parts = archive(bytes, smart);
  const bookParts = parts([WORKBOOK, WORKBOOK_RELS]);
  const workbook = readXml(bookParts[WORKBOOK], "its workbook index", parser, smart);
  const sheets = elements(workbook, "sheet");
  const relationships = elements(
    readXml(bookParts[WORKBOOK_RELS], "its relationship index", parser, smart),
    "Relationship",
  );
  const sharedStrings = relationships.find((entry) =>
    entry.getAttribute("Type")?.endsWith("/sharedStrings"),
  );
  const stringsPath = sharedStrings ? relationPath(sharedStrings, "sharedStrings") : undefined;
  let strings: string[] | undefined;
  function path(sheet: Element) {
    const id = Array.from(sheet.attributes).find(
      (attribute) =>
        attribute.localName === "id" && attribute.namespaceURI?.endsWith("/relationships"),
    )?.value;
    const links = relationships.filter((entry) => entry.getAttribute("Id") === id);
    if (smart && (!id || links.length !== 1)) throw new ContactWorkbookError("sheet");
    return relationPath(links[0], "worksheet");
  }
  function read(sheet: Element) {
    const sheetPath = path(sheet);
    const sheetParts = parts(stringsPath && !strings ? [sheetPath, stringsPath] : [sheetPath]);
    strings ??= stringsPath
      ? elements(readXml(sheetParts[stringsPath], "its shared strings", parser, smart), "si").map(
          spreadsheetText,
        )
      : [];
    const values = strings;
    const worksheet = readXml(sheetParts[sheetPath], "the contact sheet", parser, smart);
    const data = elements(worksheet, "sheetData");
    if (smart && (worksheet.documentElement.localName !== "worksheet" || data.length > 1))
      throw new ContactWorkbookError("sheet");
    const rows = data[0] ? elements(data[0], "row") : [];
    return { rows, text: (cell: Element, line: number) => cellText(cell, values, line).trim() };
  }
  return { sheets, path, read };
}

// Existing manual imports keep their single-sheet / exact-name contract.
export function readContactSheet(bytes: Uint8Array, sheetName?: string, parser = new DOMParser()) {
  const book = openContactBook(bytes, parser, false);
  if (!sheetName && book.sheets.length !== 1)
    throw new Error("Choose a single-sheet contact list.");
  const sheet = sheetName
    ? book.sheets.find((entry) => entry.getAttribute("name") === sheetName)
    : book.sheets[0];
  if (!sheet) throw new Error('The workbook must contain a sheet named "Doctors".');
  return book.read(sheet);
}
