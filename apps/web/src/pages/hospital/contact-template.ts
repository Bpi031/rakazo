import { contactTemplate } from "@rakazo/core/contact-workbook";
import { downloadWorkbook, relNs, sheetNs, singleSheetWorkbook } from "./xlsx";

const styles = `<styleSheet xmlns="${sheetNs}">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF185761"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf xfId="0"/><xf xfId="0" numFmtId="49" applyNumberFormat="1"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" indent="1" horizontal="left"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

export function contactTemplateWorkbook() {
  const fields = Object.entries(contactTemplate);
  const letter = (i: number) => String.fromCharCode(65 + i);
  const cols = fields
    .map(
      ([field, label], i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${field === "name" ? 34 : Math.max(18, label.length + 6)}" customWidth="1" style="1"/>`,
    )
    .join("");
  const header = fields
    .map(([, label], i) => `<c r="${letter(i)}1" t="inlineStr" s="2"><is><t>${label}</t></is></c>`)
    .join("");
  const status = letter(fields.findIndex(([field]) => field === "participation"));
  const workbook = `<workbook xmlns="${sheetNs}" xmlns:r="${relNs}"><sheets><sheet name="Contact List" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const sheet = `<worksheet xmlns="${sheetNs}">
<sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>
<cols>${cols}</cols><sheetData><row r="1" ht="24" customHeight="1">${header}</row></sheetData>
<dataValidations count="1"><dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${status}2:${status}1001"><formula1>"In,Out1,Out2"</formula1></dataValidation></dataValidations>
</worksheet>`;
  return singleSheetWorkbook(workbook, sheet, styles);
}

export function downloadContactTemplate() {
  downloadWorkbook(contactTemplateWorkbook(), "Contact-List-template.xlsx");
}
