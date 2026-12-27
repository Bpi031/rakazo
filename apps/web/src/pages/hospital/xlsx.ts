import { strToU8, zipSync } from "fflate";
export const sheetNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
export const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const packageRels = "http://schemas.openxmlformats.org/package/2006/relationships";
const xlsxMime = "application/vnd.openxmlformats-officedocument.spreadsheetml";
function relationships(targets: [type: string, path: string][]) {
  return `<Relationships xmlns="${packageRels}">${targets.map(([type, path], i) => `<Relationship Id="rId${i + 1}" Type="${relNs}/${type}" Target="${path}"/>`).join("")}</Relationships>`;
}

export function singleSheetWorkbook(
  workbook: string,
  sheet: string,
  workbookStyles: string,
  drawing?: string,
) {
  const types = {
    "xl/workbook.xml": `${xlsxMime}.sheet.main+xml`,
    "xl/styles.xml": `${xlsxMime}.styles+xml`,
    "xl/worksheets/sheet1.xml": `${xlsxMime}.worksheet+xml`,
    ...(drawing
      ? {
          "xl/drawings/drawing1.xml": "application/vnd.openxmlformats-officedocument.drawing+xml",
        }
      : {}),
  };
  const parts: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${Object.entries(
      types,
    )
      .map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`)
      .join("")}</Types>`,
    "_rels/.rels": relationships([["officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": workbook,
    "xl/_rels/workbook.xml.rels": relationships([
      ["worksheet", "worksheets/sheet1.xml"],
      ["styles", "styles.xml"],
    ]),
    "xl/styles.xml": workbookStyles,
    "xl/worksheets/sheet1.xml": sheet,
  };
  if (drawing) {
    parts["xl/drawings/drawing1.xml"] = drawing;
    parts["xl/worksheets/_rels/sheet1.xml.rels"] = relationships([
      ["drawing", "../drawings/drawing1.xml"],
    ]);
  }
  return zipSync(
    Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)])),
  );
}

export function downloadWorkbook(bytes: Uint8Array, filename: string) {
  const file = new Blob([new Uint8Array(bytes)], {
    type: `${xlsxMime}.sheet`,
  });
  const url = URL.createObjectURL(file);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  } finally {
    // Let browsers start consuming the Blob before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
