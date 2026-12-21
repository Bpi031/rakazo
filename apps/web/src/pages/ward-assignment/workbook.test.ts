// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeUrl } from "node:url";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseDoctorContactWorkbook } from "./workbook";

const workbookNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function xlsx(rows: string, sheet = "Doctors") {
  const book = `<workbook xmlns="${workbookNs}" xmlns:r="${relNs}">
    <sheets><sheet name="${sheet}" sheetId="1" r:id="rSheet" /></sheets></workbook>`;
  const relations = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rSheet" Type="${relNs}/worksheet" Target="worksheets/people.xml" />
    <Relationship Id="rText" Type="${relNs}/sharedStrings" Target="/xl/sharedStrings.xml" />
    </Relationships>`;
  const strings = `<sst xmlns="${workbookNs}"><si><t>Corp ID</t></si><si><t>Name</t></si>
    <si><r><t>Dr Mira</t></r><r><t> Rowan</t></r></si></sst>`;
  const data = `<worksheet xmlns="${workbookNs}"><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>
    <c r="C1" t="inlineStr"><is><t>Aliases</t></is></c></row>${rows}</sheetData></worksheet>`;
  return zipSync({
    "xl/workbook.xml": strToU8(book),
    "xl/_rels/workbook.xml.rels": strToU8(relations),
    "xl/sharedStrings.xml": strToU8(strings),
    "xl/worksheets/people.xml": strToU8(data),
  });
}

describe("parseDoctorContactWorkbook", () => {
  it("recognizes the headers of the blank downloadable contact list template", () => {
    const path = new NodeUrl(
      "../../../public/ward-assignment/doctor-roster-template.xlsx",
      import.meta.url,
    );
    expect(() => parseDoctorContactWorkbook(new Uint8Array(readFileSync(path)))).toThrow(
      'Add at least one doctor to the "Doctors" sheet before importing.',
    );
  });

  it("follows workbook relationships and reads inline and shared names with optional aliases", () => {
    const input = xlsx(`<row r="2"><c r="A2" t="inlineStr"><is><t> demo-019 </t></is></c>
      <c r="B2" t="s"><v>2</v></c><c r="C2" t="inlineStr"><is><t>M Rowan | 米拉 | M Rowan</t></is></c></row>`);
    expect(parseDoctorContactWorkbook(input)).toEqual([
      { corpId: "DEMO-019", name: "Dr Mira Rowan", aliases: ["M Rowan", "米拉"] },
    ]);
  });

  it("rejects duplicate normalized Corp IDs and reports their Excel row", () => {
    const input = xlsx(`<row r="2"><c r="A2"><v>abc001</v></c><c r="B2" t="s"><v>2</v></c></row>
      <row r="8"><c r="A8"><v>ABC001</v></c><c r="B8" t="s"><v>2</v></c></row>`);
    expect(() => parseDoctorContactWorkbook(input)).toThrow("Excel row 8 repeats Corp ID ABC001.");
  });

  it("rejects a workbook with a different worksheet name", () => {
    expect(() => parseDoctorContactWorkbook(xlsx("", "Sheet1"))).toThrow('sheet named "Doctors"');
  });

  it("rejects formulas instead of using a potentially stale cached value", () => {
    const input = xlsx(
      `<row r="2"><c r="A2"><f>123</f><v>123</v></c><c r="B2" t="s"><v>2</v></c></row>`,
    );
    expect(() => parseDoctorContactWorkbook(input)).toThrow("Paste its value before importing.");
  });
});
