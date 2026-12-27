// @vitest-environment jsdom
import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import {
  inspectContactWorkbook,
  mappedContactRows,
  readContactSheet,
  readStandardContactRows,
} from "./contact-workbook.js";

const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

function workbook(...sheets: { name: string; rows: string; state?: string }[]) {
  const index = sheets
    .map(
      ({ name, state }, i) => `<sheet name="${name}" state="${state ?? "visible"}" r:id="s${i}"/>`,
    )
    .join("");
  const links = sheets
    .map(
      (_, i) => `<Relationship Id="s${i}" Type="${rel}/worksheet" Target="worksheets/${i}.xml"/>`,
    )
    .join("");
  return zipSync({
    "xl/workbook.xml": strToU8(`<workbook xmlns:r="${rel}"><sheets>${index}</sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(
      `<Relationships>${links}<Relationship Id="strings" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ),
    "xl/sharedStrings.xml": strToU8("<sst><si><r><t>00</t></r><r><t>07</t></r></si></sst>"),
    ...Object.fromEntries(
      sheets.map(({ rows }, i) => [
        `xl/worksheets/${i}.xml`,
        strToU8(`<worksheet><sheetData>${rows}</sheetData></worksheet>`),
      ]),
    ),
  });
}

function row(line: number, cells: Record<string, string>, extra = "") {
  const values = Object.entries(cells)
    .map(([letter, text]) => `<c r="${letter}${line}" t="inlineStr"><is><t>${text}</t></is></c>`)
    .join("");
  return `<row r="${line}">${values}${extra}</row>`;
}

const sheet = "List";
const simple = row(1, { A: "Name", B: "Corp ID" });
const layout = { sheet, headerRow: 1, columns: { name: "A", corpId: "B" } };
const doctor = row(4, { A: "Example Doctor", B: "0007" });

it("only recognizes the original single-sheet format without hints as standard", () => {
  const rows =
    row(1, { A: "Monthly list" }, '<c r="B1" s="3"/>') +
    row(
      2,
      {
        A: "Full Name (English)",
        B: "Short Name (English)",
        C: "Post",
        D: "CMS Code",
        E: "Priority",
        F: "Rotate Out",
        G: "Team",
      },
      '<c r="H2" s="2"/>',
    );
  const extra = rows.replace('<c r="H2" s="2"/>', '<c r="H2"><f>1</f></c>');
  expect(inspectContactWorkbook(workbook({ name: sheet, rows: extra })).standard).toBe(false);
  const book = workbook({ name: sheet, rows });
  expect(inspectContactWorkbook(book, {}, new DOMParser())).toMatchObject({
    sheet,
    headerRow: 2,
    standard: true,
    mapping: {
      name: "A",
      alias: "B",
      position: "C",
      corpId: "D",
      priority: "E",
      participation: "F",
      team: "G",
    },
  });
  expect(inspectContactWorkbook(book, { sheet }).standard).toBe(false);
  const multiple = workbook({ name: "Notes", rows: "" }, { name: sheet, rows });
  expect(inspectContactWorkbook(multiple)).toMatchObject({ sheet, standard: false });
  expect(() => readContactSheet(multiple)).toThrow("single-sheet");
});

it.each([3, 7])("keeps the standard layout with a Specialty column at index %i", (index) => {
  function withSpecialty(line: number, cells: string[], value: string) {
    cells.splice(index, 0, value);
    return row(line, Object.fromEntries(cells.map((v, i) => ["ABCDEFGH"[i], v])));
  }
  const rows =
    withSpecialty(
      1,
      [
        "Full Name (English)",
        "Short Name (English)",
        "Post",
        "CMS Code",
        "Priority",
        "Rotate Out",
        "Team",
      ],
      "Specialty",
    ) + withSpecialty(3, ["Sam", "", "RS", "001", "0", "", "D"], "Medicine");
  const book = workbook({ name: sheet, rows });
  const { standard, mapping } = inspectContactWorkbook(book);
  expect(standard).toBe(true);
  const expected = [{ line: 3, values: ["Sam", "", "RS", "001", "0", "", "D", "Medicine"] }];
  expect(readStandardContactRows(book)).toEqual(expected);
  expect(mappedContactRows(book, { sheet, headerRow: 1, columns: mapping })).toEqual(expected);
});

it("keeps eligible calls in both the manual and chat imports and rejects conflicting rotation headings", () => {
  const legacy = {
    A: "Full Name (English)",
    B: "Short Name (English)",
    C: "Post",
    D: "CMS Code",
    E: "Priority",
    F: "Rotate Out",
    G: "Team",
  };
  const withColumn = (label: string, value: string) =>
    workbook({
      name: sheet,
      rows: row(1, { ...legacy, H: label }) + row(2, { A: "Sam", D: "007", H: value }),
    });
  const book = withColumn("Eligible call", "A/B");
  const { mapping, standard } = inspectContactWorkbook(book);
  const expected = [{ line: 2, values: ["Sam", "", "", "007", "", "", "", "", "A/B"] }];
  expect(mappedContactRows(book, { sheet, headerRow: 1, columns: mapping })).toEqual(expected);
  expect(readStandardContactRows(book)).toEqual(expected);
  expect(standard).toBe(true);

  const duplicate = withColumn("Rotation", "Out2");
  expect(inspectContactWorkbook(duplicate)).toMatchObject({
    standard: false,
    ambiguous: ["participation"],
  });
  expect(() => readStandardContactRows(duplicate)).toThrowError(
    expect.objectContaining({ code: "header", line: 1 }),
  );
});

it("maps reordered bilingual headings, preserves text codes and source rows, and ignores unselected cells", () => {
  const rows =
    row(1, { A: "Monthly list" }) +
    row(5, {
      A: "組別 / Group",
      B: "職級",
      C: "優先次序",
      D: "轮转",
      E: "Short Name",
      F: "專科 / Speciality",
      G: "医生姓名 (Doctor Name)",
      AA: "員工編號",
      AB: "Notes",
    }) +
    row(
      7,
      {
        A: "North",
        B: "Registrar",
        C: "1",
        D: "Out2",
        E: "ED",
        F: "Medicine",
        G: "Example Doctor",
      },
      '<c r="AA7" t="s"><v>0</v></c><c r="AB7"><f>1</f></c>',
    ) +
    row(10, { AA: "009" }) +
    row(11, { AB: "Ignored" });
  const book = workbook({ name: sheet, rows });
  const info = inspectContactWorkbook(book);
  expect(info.mapping).toEqual({
    name: "G",
    alias: "E",
    position: "B",
    corpId: "AA",
    priority: "C",
    participation: "D",
    team: "A",
    specialty: "F",
  });
  const { team: _team, ...columns } = info.mapping;
  expect(
    mappedContactRows(book, { sheet, headerRow: info.headerRow, columns }, new DOMParser()),
  ).toEqual([
    { line: 7, values: ["Example Doctor", "ED", "Registrar", "0007", "1", "Out2", "", "Medicine"] },
    { line: 10, values: ["", "", "", "009", "", "", "", ""] },
  ]);
});

it("leaves competing sheets and rows unselected, even when a hidden sheet looks like a match", () => {
  const repeated = simple + doctor + row(8, { A: "Doctor Name", B: "Staff ID" });
  const book = workbook(
    { name: "Archive", state: "veryHidden", rows: simple },
    { name: "Other", rows: simple },
    { name: sheet, rows: repeated },
  );
  expect(inspectContactWorkbook(book)).toMatchObject({
    sheets: ["Other", sheet],
    sheet: "",
    headerRow: 0,
  });
  expect(inspectContactWorkbook(book, { sheet })).toMatchObject({ sheet, headerRow: 0 });
  expect(inspectContactWorkbook(book, { sheet: "Archive" }).sheet).toBe("");
  expect(() => mappedContactRows(book, { ...layout, sheet: "Archive" })).toThrowError(
    expect.objectContaining({ code: "sheet" }),
  );
  expect(() => mappedContactRows(book, layout)).toThrowError(
    expect.objectContaining({ code: "header", line: 8 }),
  );
  expect(() => mappedContactRows(book, { ...layout, headerRow: 8 })).toThrowError(
    expect.objectContaining({ code: "header", line: 1 }),
  );
});

it("accepts explicit label and letter suggestions but never guesses through duplicate labels, colliding columns or a bare Rank", () => {
  const rows = row(6, {
    A: "English Name",
    B: "Name",
    C: "CMS Code",
    D: "Staff ID",
    E: "Grade",
    F: "Rank",
    G: "Rotation",
    H: "Unit label",
  });
  const book = workbook({ name: sheet, rows });
  expect(inspectContactWorkbook(book)).toMatchObject({
    ambiguous: ["name", "corpId"],
    mapping: { position: "E", participation: "G" },
  });
  expect(
    inspectContactWorkbook(book, {
      columns: { name: "English Name", corpId: "d", team: "Unit label" },
    }).mapping,
  ).toEqual({ name: "A", corpId: "D", position: "E", participation: "G", team: "H" });
  const conflict = inspectContactWorkbook(book, { columns: { name: "C", corpId: "C" } });
  expect(conflict.mapping.name).toBeUndefined();
  expect(conflict.mapping.corpId).toBeUndefined();
  expect(conflict.mapping.priority).toBeUndefined();
});

it("allows a manager to specify unknown labels outside the scan window without guessing optional fields", () => {
  const rows =
    row(52, { A: "Person", B: "Code", C: "Team" }) + row(60, { A: "Doc", B: "X1", C: "Blue" });
  const book = workbook({ name: sheet, rows });
  expect(inspectContactWorkbook(book).headerRow).toBe(0);
  const hints = { sheet, headerRow: 52, columns: { name: "Person", corpId: "Code" } };
  expect(inspectContactWorkbook(book, hints).mapping).toEqual({
    name: "A",
    corpId: "B",
    team: "C",
  });
  expect(mappedContactRows(book, { ...layout, headerRow: 52 })).toEqual([
    { line: 60, values: ["Doc", "", "", "X1", "", "", ""] },
  ]);
});

it("does not drop an ID-only row when a suggested heading is late", () => {
  const book = workbook({
    name: sheet,
    rows: row(1, { B: "001" }) + row(2, { A: "Doctor Name", B: "Staff ID" }) + doctor,
  });
  expect(() => mappedContactRows(book, { ...layout, headerRow: 2 })).toThrowError(
    expect.objectContaining({ code: "header", line: 1 }),
  );
});

it("recognizes bilingual labels separated by spaces and keeps conflicting labels unresolved", () => {
  const book = workbook({
    name: sheet,
    rows: row(4, {
      A: "醫生姓名 Full Name (English)",
      B: "CMS Code / 員工編號",
      C: "Team / Rotation",
      D: "Rank",
      E: "Priority",
    }),
  });
  const info = inspectContactWorkbook(book);
  expect(info.mapping).toEqual({ name: "A", corpId: "B", priority: "E" });
  expect(info.ambiguous).toEqual(["participation", "team"]);
});

it("refuses missing, overlapping and nonexistent mappings", () => {
  const book = workbook({ name: sheet, rows: simple + doctor });
  expect(() =>
    mappedContactRows(book, { sheet, headerRow: 1, columns: { name: "A" } }),
  ).toThrowError(expect.objectContaining({ code: "mapping" }));
  expect(() =>
    mappedContactRows(book, { ...layout, columns: { name: "A", corpId: "a" } }),
  ).toThrowError(expect.objectContaining({ code: "duplicate" }));
  expect(() =>
    mappedContactRows(book, { ...layout, columns: { name: "A", corpId: "K" } }),
  ).toThrowError(expect.objectContaining({ code: "header" }));
});

it.each([
  ["formula", '<c r="B3" t="str"><f>1</f><v>0001</v></c>'],
  ["numericId", '<c r="B3"><v>1</v></c>'],
  ["cell", '<c r="B3" t="s"><v>999</v></c>'],
])("reports %s in the selected column at its original row", (code, extra) => {
  const book = workbook({ name: sheet, rows: simple + row(3, { A: "Doc" }, extra) });
  expect(() => mappedContactRows(book, layout)).toThrowError(
    expect.objectContaining({ code, line: 3 }),
  );
});

it("rejects malformed input, excessive visible sheets and lists over the row limit", () => {
  expect(() => inspectContactWorkbook(new Uint8Array(25))).toThrowError(
    expect.objectContaining({ code: "file" }),
  );
  const many = workbook(
    ...Array.from({ length: 17 }, (_, i) => ({ name: String(i), rows: simple })),
  );
  expect(() => inspectContactWorkbook(many)).toThrowError(
    expect.objectContaining({ code: "limit" }),
  );
  const rows =
    simple +
    Array.from({ length: 1001 }, (_, i) => row(i + 2, { A: "Doc", B: String(i) })).join("");
  expect(() => mappedContactRows(workbook({ name: sheet, rows }), layout)).toThrowError(
    expect.objectContaining({ code: "limit", line: 1002 }),
  );
});
