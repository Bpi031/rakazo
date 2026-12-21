import { strFromU8, unzipSync } from "fflate";
import type { Doctor } from "./model";
import { normalizeCorpId } from "./model";

const WORKBOOK = "xl/workbook.xml";
const WORKBOOK_RELS = "xl/_rels/workbook.xml.rels";
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 1_000;

function parts(bytes: Uint8Array, paths: readonly string[]) {
  return unzipSync(bytes, {
    filter({ name, originalSize }) {
      if (!paths.includes(name)) return false;
      if (originalSize > MAX_PART_BYTES) throw new Error("A worksheet is too large to import.");
      return true;
    },
  });
}

function elements(root: Document | Element, name: string): Element[] {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

function readXml(bytes: Uint8Array | undefined, label: string): Document {
  if (!bytes) throw new Error(`The workbook is missing ${label}.`);
  const text = strFromU8(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error(`Invalid XML in ${label}.`);
  const document = new DOMParser().parseFromString(text, "application/xml");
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

export function parseDoctorContactWorkbook(bytes: Uint8Array, keyLabel = "Corp ID"): Doctor[] {
  if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Choose an Excel file smaller than 5 MB.");
  const bookParts = parts(bytes, [WORKBOOK, WORKBOOK_RELS]);
  const workbook = readXml(bookParts[WORKBOOK], "its workbook index");
  const sheet = elements(workbook, "sheet").find(
    (entry) => entry.getAttribute("name") === "Doctors",
  );
  if (!sheet) throw new Error('The workbook must contain a sheet named "Doctors".');
  const id = Array.from(sheet.attributes).find(
    (attribute) =>
      attribute.localName === "id" && attribute.namespaceURI?.endsWith("/relationships"),
  )?.value;
  const relationships = elements(
    readXml(bookParts[WORKBOOK_RELS], "its relationship index"),
    "Relationship",
  );
  const sheetPath = relationPath(
    relationships.find((entry) => entry.getAttribute("Id") === id),
    "worksheet",
  );
  const sharedStrings = relationships.find((entry) =>
    entry.getAttribute("Type")?.endsWith("/sharedStrings"),
  );
  const stringsPath = sharedStrings ? relationPath(sharedStrings, "sharedStrings") : undefined;
  const sheetParts = parts(bytes, stringsPath ? [sheetPath, stringsPath] : [sheetPath]);
  const strings = stringsPath
    ? elements(readXml(sheetParts[stringsPath], "its shared strings"), "si").map(spreadsheetText)
    : [];
  const worksheet = readXml(sheetParts[sheetPath], 'the "Doctors" sheet');
  const sheetData = elements(worksheet, "sheetData")[0];
  const rows = sheetData ? elements(sheetData, "row") : [];
  const records: Doctor[] = [];
  const seen = new Set<string>();
  let hasHeaders = false;
  let hasAliases = false;
  const headerError = `The first row must contain "${keyLabel}", "Name", and optionally "Aliases".`;

  for (const [index, row] of rows.entries()) {
    const line = Number(row.getAttribute("r")) || index + 1;
    const values: Record<string, string> = {};
    for (const cell of elements(row, "c")) {
      const column = /^([A-Z]+)\d+$/.exec(cell.getAttribute("r") ?? "")?.[1];
      if (
        column &&
        (line === 1 || column === "A" || column === "B" || (hasAliases && column === "C"))
      ) {
        values[column] = cellText(cell, strings, line).trim();
      }
    }
    if (line === 1) {
      if (
        (values.A !== keyLabel && values.A !== "Corp ID") ||
        values.B !== "Name" ||
        (values.C && values.C !== "Aliases") ||
        Object.entries(values).some(([key, value]) => !["A", "B", "C"].includes(key) && value)
      ) {
        throw new Error(headerError);
      }
      hasHeaders = true;
      hasAliases = values.C === "Aliases";
      continue;
    }
    if (!hasHeaders) break;
    if (!values.A && !values.B && !values.C) continue;
    if (!values.A || !values.B)
      throw new Error(`Excel row ${line} must have a ${keyLabel} and a name.`);
    const corpId = normalizeCorpId(values.A);
    if (!/^[A-Z0-9][A-Z0-9._-]{0,63}$/.test(corpId)) {
      throw new Error(`Excel row ${line} has an invalid ${keyLabel}.`);
    }
    if (seen.has(corpId)) throw new Error(`Excel row ${line} repeats ${keyLabel} ${corpId}.`);
    const aliases = [
      ...new Set(
        (values.C ?? "")
          .split("|")
          .map((alias) => alias.trim())
          .filter(Boolean),
      ),
    ];
    if (values.B.length > 160 || aliases.some((alias) => alias.length > 160)) {
      throw new Error(`Excel row ${line} has a name longer than 160 characters.`);
    }
    seen.add(corpId);
    records.push({ corpId, name: values.B, aliases });
    if (records.length > MAX_ROWS)
      throw new Error("The workbook can contain at most 1,000 doctors.");
  }

  if (!hasHeaders) throw new Error(headerError);
  if (!records.length)
    throw new Error('Add at least one doctor to the "Doctors" sheet before importing.');
  return records;
}
