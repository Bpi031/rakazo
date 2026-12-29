// @vitest-environment jsdom
import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { checkContacts, contactImport, readContactList } from "./contact-check";

it("only proposes In for blank Rotate Out cells on a complete list with that column mapped", () => {
  const rows = [
    { line: 3, values: ["Sam", "", "", "001", "", "", "D", "Medicine"] },
    { line: 4, values: ["Lee", "", "", "002", "", "Out1", "", ""] },
    { line: 5, values: ["Joe", "", "", "003", "", "Out2", "", ""] },
  ];
  const doctor = {
    id: "one",
    name: "Sam",
    corpId: "001",
    aliases: [],
    email: "",
    specialty: "",
    position: "",
    verified: true,
    active: true,
    senior: false,
    employee: true,
  };
  const directory = [doctor, { ...doctor, id: "four", corpId: "004", name: "Dev" }];
  for (const complete of [
    contactImport(rows, []),
    contactImport(rows, [doctor]),
    contactImport(rows, directory, "full"),
  ]) {
    expect(complete.scope).toBe("full");
    expect(complete.changes.map((c) => c.participation)).toEqual(["In", "Out1", "Out2"]);
    expect(complete.changes[0]).toMatchObject({ team: "D", specialty: "Medicine" });
    expect(complete.changes[1]?.specialty).toBeUndefined();
  }
  for (const partial of [
    contactImport(rows, directory),
    contactImport(rows, [doctor], "partial"),
  ]) {
    expect(partial.scope).toBe("partial");
    expect(partial.changes.map((c) => c.participation)).toEqual([undefined, "Out1", "Out2"]);
  }
  expect(
    contactImport(rows.slice(0, 1), [], "full", false).changes[0]?.participation,
  ).toBeUndefined();
});

it("flags every colliding row without treating codes or short names as verified identities", () => {
  const checks = checkContacts(
    [
      { line: 3, values: ["Alex Smith", "AS", "", "a-01"] },
      { line: 5, values: [" Alex   SMITH ", "Sam", "", "A-01"] },
      { line: 6, values: ["New Person", "AS", "", ""] },
      { line: 7, values: ["", "Alias", "", "C"] },
      { line: 8, values: ["Same", "", "", "D"] },
      { line: 9, values: ["Another Doctor", "", "", "E"] },
    ],
    [
      { id: "1", name: "Alex Smith", aliases: ["AS", "Same"] },
      { id: "2", name: "Sam", aliases: ["Same"] },
      { id: "3", name: "Another Doctor", aliases: ["Another Doctor"] },
    ],
  );
  expect(checks.map((row) => row.issues)).toEqual([
    ["duplicateCode", "duplicateName"],
    ["duplicateCode", "duplicateName", "ambiguous"],
    ["missingCode", "shortOnly"],
    ["missingName"],
    ["ambiguous"],
    [],
  ]);
});

function workbook(code: string, header = "CMS Code", extra = "", dataRows?: string) {
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const labels = [
    "Full Name (English)",
    "Short Name (English)",
    "Post",
    header,
    "Priority",
    "Rotate Out",
    "Team",
  ];
  const fields = labels
    .map((v, i) => `<c r="${"ABCDEFG"[i]}2" t="inlineStr"><is><t>${v}</t></is></c>`)
    .join("");
  return zipSync({
    "xl/workbook.xml": strToU8(
      `<workbook xmlns:r="${rel}"><sheets><sheet name="List" r:id="s"/>${extra}</sheets></workbook>`,
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships><Relationship Id="s" Type="${rel}/worksheet" Target="worksheets/data.xml"/><Relationship Id="st" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8("<sst><si><t>Example Doctor</t></si><si><t>001</t></si></sst>"),
    "xl/worksheets/data.xml": strToU8(`<worksheet><sheetData>
    <row r="2">${fields}</row>
    ${
      dataRows ??
      `<row r="9"><c r="A9" t="s"><v>0</v></c>${code}<c r="F9" t="inlineStr"><is><t>Out1</t></is></c></row>
    <row r="10"><c r="K10"><f>1+1</f></c></row>`
    }
    </sheetData></worksheet>`),
  });
}

it("imports a 97-row monthly workbook with 81 participating doctors, 15 out and one missing ID", () => {
  const rows = Array.from({ length: 97 }, (_, i) => {
    const line = i + 3;
    const cell = (column: string, value: string) =>
      `<c r="${column}${line}" t="inlineStr"><is><t>${value}</t></is></c>`;
    const code = i === 96 ? "" : cell("D", `D${i}`);
    const rotation = i < 15 ? cell("F", i < 12 ? "Out1" : "Out2") : "";
    return `<row r="${line}">${cell("A", `Example ${i}`)}${code}${rotation}</row>`;
  }).join("");
  const data = readContactList(workbook("", "CMS Code", "", rows));
  const batch = contactImport(data, []);
  expect(batch.skipped).toEqual([99]);
  expect(batch.changes).toHaveLength(96);
  expect(
    ["In", "Out1", "Out2"].map(
      (value) => batch.changes.filter((c) => c.participation === value).length,
    ),
  ).toEqual([81, 12, 3]);
});

it("keeps original row numbers and code text, ignores side notes and rejects unsafe layouts", () => {
  expect(readContactList(workbook('<c r="D9" t="s"><v>1</v></c>'))).toEqual([
    { line: 9, values: ["Example Doctor", "", "", "001", "", "Out1", ""] },
  ]);
  expect(() => readContactList(workbook("", "Corp ID"))).toThrow();
  expect(() =>
    readContactList(workbook("", "CMS Code", '<sheet name="Other" r:id="s"/>')),
  ).toThrow();
  expect(() => readContactList(workbook('<c r="D9"><f>1+1</f><v>2</v></c>'))).toThrow();
  expect(() => readContactList(workbook('<c r="D9"><v>1</v></c>'))).toThrow();
});
