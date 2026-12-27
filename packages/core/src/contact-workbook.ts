import type { ContactColumn, ContactLayout } from "@rakazo/contracts";
import { contactChange } from "@rakazo/contracts";
import { ContactWorkbookError, openContactBook, readContactSheet } from "./contact-sheet.js";

export { ContactWorkbookError, readContactSheet } from "./contact-sheet.js";

const fields: ContactColumn[] = [
  "name",
  "alias",
  "position",
  "corpId",
  "priority",
  "participation",
  "team",
  "specialty",
  "eligibleCall",
];

export const contactTemplate = {
  corpId: "Corp ID",
  name: "Full name",
  alias: "Alias",
  position: "Position",
  specialty: "Specialty",
  team: "Team",
  priority: "Priority",
  eligibleCall: "Eligible call",
  participation: "Participation",
} satisfies Record<ContactColumn, string>;

const original = [
  "Full Name (English)",
  "Short Name (English)",
  "Post",
  "CMS Code",
  "Priority",
  "Rotate Out",
  "Team",
];

const synonyms: Record<ContactColumn, string[]> = {
  name: [
    "Full Name (English)",
    "Full Name",
    "English Name",
    "English Full Name",
    "Name (English)",
    "Doctor Name",
    "Doctor Full Name",
    "Name",
    "姓名",
    "英文全名",
    "姓名英文",
    "英文姓名",
    "全名",
    "医生姓名",
    "醫生姓名",
    "醫生全名",
    "医生全名",
    "醫生英文姓名",
    "医生英文姓名",
    "醫師姓名",
    "医师姓名",
  ],
  alias: [
    "Short Name (English)",
    "Short Name",
    "English Short Name",
    "Alias",
    "Aliases",
    "Abbreviation",
    "簡稱",
    "简称",
    "短名",
    "別名",
    "别名",
    "英文簡稱",
    "英文简称",
    "英文短名",
    "短名英文",
  ],
  position: [
    "Post",
    "Position",
    "Grade",
    "Job Title",
    "職位",
    "职位",
    "職級",
    "职级",
    "崗位",
    "岗位",
    "職稱",
    "职称",
  ],
  corpId: [
    "CMS Code",
    "CMS ID",
    "Corp ID",
    "Corporate ID",
    "Staff ID",
    "CMS編號",
    "CMS编号",
    "CMS代碼",
    "CMS代码",
    "CMS碼",
    "CMS码",
    "員工編號",
    "员工编号",
    "職員編號",
    "职员编号",
    "工號",
    "工号",
    "企業編號",
    "企业编号",
  ],
  priority: [
    "Priority",
    "Roster Priority",
    "優先",
    "优先",
    "優先次序",
    "优先次序",
    "優先級",
    "优先级",
    "優先順序",
    "优先顺序",
  ],
  participation: [
    "Rotate Out",
    "Rotation",
    "Participation",
    "Rotation Status",
    "輪轉",
    "轮转",
    "輪出",
    "轮出",
    "輪轉狀態",
    "轮转状态",
    "是否輪出",
    "是否轮出",
  ],
  eligibleCall: ["Eligible call"],
  specialty: [
    "Specialty",
    "Speciality",
    "Clinical Specialty",
    "Clinical Speciality",
    "專科",
    "专科",
  ],
  team: [
    "Team",
    "Group",
    "Team Name",
    "小組",
    "小组",
    "團隊",
    "团队",
    "組別",
    "组别",
    "分組",
    "分组",
    "組",
    "组",
  ],
};

type Header = { letter: string; label: string };
type Mapping = Partial<Record<ContactColumn, string>>;
type Inspection = {
  sheets: string[];
  sheet: string;
  headerRow: number;
  columns: Header[];
  mapping: Mapping;
  ambiguous: ContactColumn[];
  alternatives?: Partial<Record<ContactColumn, string[]>>;
  standard: boolean;
};
type Sheet = ReturnType<ReturnType<typeof openContactBook>["read"]>;
const key = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s._()\-:、/]+/gu, "");
const dictionary = new Map(
  fields.flatMap((field) => synonyms[field].map((value) => [key(value), field] as const)),
);

// Match complete labels, including bilingual combinations. A bare "ID" or "Rank" is
// insufficient to establish either the doctor's identity or how they should be scheduled.
function labels(label: string): ContactColumn[] {
  const exact = dictionary.get(key(label));
  if (exact) return [exact];
  const parts = label
    .normalize("NFKC")
    .replace(/\(english\)/giu, "")
    .split(/[()\n/|:]+|(?<=\p{Script=Han})\s*(?=[a-z])|(?<=[a-z])\s*(?=\p{Script=Han})/iu);
  const matches = parts
    .map(key)
    .filter(Boolean)
    .map((part) => dictionary.get(part));
  if (matches.includes(undefined)) return [];
  return [...new Set(matches.filter((v): v is ContactColumn => !!v))];
}

function mappedLetters(columns: Mapping) {
  const letters = fields.map((field) => columns[field]?.trim().toUpperCase());
  // Preserve the Specialty slot if Eligible call is present without it.
  if (!columns.eligibleCall) {
    letters.pop();
    if (!columns.specialty) letters.pop();
  }
  return letters;
}

function standardLetters(columns: Header[]) {
  const header = new Map(columns.map(({ label, letter }) => [key(label), letter]));
  if (
    columns.length === fields.length &&
    fields.every((field) => header.has(key(contactTemplate[field])))
  )
    return fields.map((field) => header.get(key(contactTemplate[field]))!);
  // The seven original fields stay in order. A second recognized heading
  // is not a side note: it requires an explicit column choice in chat.
  const { mapping, ambiguous } = suggest(columns);
  if (ambiguous.length) return;
  const width = original.length + Number(!!mapping.specialty) + Number(!!mapping.eligibleCall);
  const group = columns.slice(0, width);
  if (group.length !== width || group.some(({ letter }, i) => letter !== "ABCDEFGHI"[i])) return;
  const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  const ordered = group.filter(
    ({ letter }) => letter !== mapping.specialty && letter !== mapping.eligibleCall,
  );
  if (ordered.length !== original.length) return;
  if (!original.every((label, i) => normalize(ordered[i]?.label ?? "") === normalize(label)))
    return;
  return mappedLetters(mapping);
}

function suggest(columns: Header[], hints: ContactLayout["columns"] = {}) {
  const mapping: Mapping = {};
  const ambiguous = new Set<ContactColumn>();
  const alternatives: NonNullable<Inspection["alternatives"]> = {};
  const candidates = columns.map((c) => ({ ...c, matches: labels(c.label) }));
  for (const field of fields) {
    const hint = hints[field]?.trim();
    const choices = candidates.filter(({ label, letter, matches }) =>
      hint ? letter === hint.toUpperCase() || key(label) === key(hint) : matches.includes(field),
    );
    const first = choices[0];
    if (choices.length > 1) alternatives[field] = choices.map((c) => c.letter);
    if (first && choices.length === 1 && (hint || first.matches.length === 1))
      mapping[field] = first.letter;
    else if (first || hint) ambiguous.add(field);
  }
  for (const field of fields) {
    if (
      mapping[field] &&
      fields.some((other) => field !== other && mapping[field] === mapping[other])
    )
      ambiguous.add(field);
  }
  for (const field of ambiguous) delete mapping[field];
  return { mapping, ambiguous: [...ambiguous], alternatives };
}

function workbook(bytes: Uint8Array, parser?: DOMParser) {
  const book = openContactBook(bytes, parser ?? new DOMParser(), true);
  const visible = new Map<string, Element>();
  const paths = new Set<string>();
  const names = new Set<string>();
  // Reject a visible sheet that points at a hidden sheet's data, or duplicate names.
  if (book.sheets.length > 256) throw new ContactWorkbookError("limit");
  for (const sheet of book.sheets) {
    const name = sheet.getAttribute("name")?.trim();
    const path = book.path(sheet);
    if (!name || name.length > 128 || names.has(name.toLowerCase()) || paths.has(path))
      throw new ContactWorkbookError("sheet");
    names.add(name.toLowerCase());
    paths.add(path);
    if ((sheet.getAttribute("state") ?? "visible") === "visible") visible.set(name, sheet);
  }
  if (!visible.size) throw new ContactWorkbookError("sheet");
  if (visible.size > 16) throw new ContactWorkbookError("limit");
  return { visible, read: book.read, single: book.sheets.length === 1 };
}

function safe<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ContactWorkbookError) throw error;
    throw new ContactWorkbookError("file");
  }
}

function rowNumber(row: Element, last: number) {
  const line = Number(row.getAttribute("r"));
  if (!Number.isSafeInteger(line) || line <= last || line > 1048576)
    throw new ContactWorkbookError("cell");
  return line;
}
function cells(row: Element, line: number) {
  const found = new Map<string, Element>();
  for (const cell of Array.from(row.getElementsByTagNameNS("*", "c"))) {
    const ref = /^([A-Z]{1,3})([1-9]\d*)$/.exec(cell.getAttribute("r") ?? "");
    const letter = ref?.[1];
    if (
      !letter ||
      (letter.length === 3 && letter > "XFD") ||
      Number(ref?.[2]) !== line ||
      found.has(letter)
    )
      throw new ContactWorkbookError("cell", line);
    found.set(letter, cell);
  }
  return found;
}

function readHeader(sheet: Sheet, row: Element, line: number) {
  const columns: Header[] = [];
  let complete = true;
  for (const [letter, cell] of cells(row, line)) {
    // A note or computed side column should not prevent a review. Such columns are never offered.
    let label: string;
    try {
      label = sheet.text(cell, line);
    } catch {
      complete = false;
      continue;
    }
    // Excel can include styled empty cells far beyond the actual list.
    if (!label) continue;
    if (label.length > 256) {
      complete = false;
      continue;
    }
    if (columns.length >= 256) throw new ContactWorkbookError("limit", line);
    columns.push({ letter, label });
  }
  return { columns, complete };
}

function findHeaders(sheet: Sheet, hints: ContactLayout) {
  const choices = [];
  let last = 0;
  let plainTitle = true;
  for (const row of sheet.rows) {
    const line = rowNumber(row, last);
    last = line;
    if (hints.headerRow ? hints.headerRow !== line : line > 50) {
      if (line > (hints.headerRow ?? 50)) break;
      continue;
    }
    if (["1", "true"].includes(row.getAttribute("hidden") ?? "")) continue;
    const { columns, complete } = readHeader(sheet, row, line);
    if (line === 1) plainTitle = complete && columns.length === 1 && columns[0]?.letter === "A";
    if (!columns.length) continue;
    const matches = new Set(columns.flatMap(({ label }) => labels(label)));
    for (const field of fields) {
      const hint = hints.columns?.[field];
      if (hint && columns.some((c) => key(c.label) === key(hint))) matches.add(field);
    }
    if (!hints.headerRow && (matches.size < 2 || (!matches.has("name") && !matches.has("corpId"))))
      continue;
    choices.push({
      headerRow: line,
      columns,
      ...suggest(columns, hints.columns),
      identifies: matches.has("name") && matches.has("corpId"),
      originalShape: complete && (line === 1 || (line === 2 && plainTitle)),
    });
  }
  return choices;
}

export function inspectContactWorkbook(
  bytes: Uint8Array,
  hints: ContactLayout = {},
  parser?: DOMParser,
): Inspection {
  return safe(() => {
    const book = workbook(bytes, parser);
    const sheets = [...book.visible.keys()];
    const empty: Inspection = {
      sheets,
      sheet: "",
      headerRow: 0,
      columns: [],
      mapping: {},
      ambiguous: [],
      standard: false,
    };
    if (hints.sheet && !book.visible.has(hints.sheet)) return empty;
    const names = hints.sheet ? [hints.sheet] : sheets;
    const found = names.flatMap((sheet) =>
      findHeaders(book.read(book.visible.get(sheet)!), hints).map((candidate) => ({
        ...candidate,
        sheet,
      })),
    );
    const complete = found.filter((c) => c.identifies);
    const choices = complete.length ? complete : found;
    const selected = choices[0];
    if (!selected || choices.length !== 1) {
      const possible = [...new Set(choices.map((c) => c.sheet))];
      if (possible.length === 1) empty.sheet = possible[0]!;
      else if (names.length === 1) empty.sheet = names[0]!;
      return empty;
    }
    const { sheet, headerRow, columns, mapping, ambiguous, alternatives } = selected;
    const standard =
      book.single &&
      !hints.sheet &&
      !hints.headerRow &&
      !hints.columns &&
      selected.originalShape &&
      !ambiguous.length &&
      standardLetters(columns)?.filter(Boolean).length === columns.length;
    return { sheets, sheet, headerRow, columns, mapping, ambiguous, alternatives, standard };
  });
}

function readCell(sheet: Sheet, cell: Element, line: number) {
  if (cell.getElementsByTagNameNS("*", "f").length) throw new ContactWorkbookError("formula", line);
  let value: string;
  try {
    value = sheet.text(cell, line);
  } catch {
    throw new ContactWorkbookError("cell", line);
  }
  if (value.length > 256) throw new ContactWorkbookError("limit", line);
  return value;
}

// Apply only the manager's final choices. Do not refill optional columns they cleared.
export function mappedContactRows(
  bytes: Uint8Array,
  layout: ContactLayout,
  parser?: DOMParser,
): { line: number; values: string[] }[] {
  return safe(() => {
    const { sheet: name, headerRow, columns = {} } = layout;
    if (!name) throw new ContactWorkbookError("sheet");
    if (!headerRow || !Number.isSafeInteger(headerRow) || headerRow < 1 || headerRow > 1048576)
      throw new ContactWorkbookError("header");
    const letters = mappedLetters(columns);
    const mapped = letters.filter((v): v is string => !!v);
    if (!letters[0] || !letters[3] || mapped.some((letter) => !/^[A-Z]{1,3}$/.test(letter)))
      throw new ContactWorkbookError("mapping");
    if (new Set(mapped).size !== mapped.length) throw new ContactWorkbookError("duplicate");
    const book = workbook(bytes, parser);
    const source = book.visible.get(name);
    if (!source) throw new ContactWorkbookError("sheet");
    return readRows(book.read(source), letters, headerRow);
  });
}

export function readStandardContactRows(bytes: Uint8Array) {
  const sheet = readContactSheet(bytes);
  let last = 0;
  for (const row of sheet.rows) {
    const line = rowNumber(row, last);
    last = line;
    const { columns } = readHeader(sheet, row, line);
    if (!columns.length || (line === 1 && columns.length === 1 && columns[0]?.letter === "A"))
      continue;
    const letters = standardLetters(columns);
    if (!letters) throw new ContactWorkbookError("header", line);
    return readRows(sheet, letters, line);
  }
  throw new ContactWorkbookError("header");
}

function readRows(sheet: Sheet, letters: (string | undefined)[], headerRow: number) {
  const code = letters[3];
  if (!code) throw new ContactWorkbookError("mapping");
  const result: { line: number; values: string[] }[] = [];
  let last = 0;
  let headers: string[] | undefined;
  for (const row of sheet.rows) {
    const line = rowNumber(row, last);
    last = line;
    const all = cells(row, line);
    const values = letters.map((letter) => {
      const cell = letter && all.get(letter);
      return cell ? readCell(sheet, cell, line) : "";
    });
    if (line < headerRow) {
      // A late row choice must not silently drop earlier doctors from a complete list.
      if (
        values[3] &&
        (values.filter(Boolean).length > 1 ||
          contactChange.shape.corpId.safeParse(values[3]).success)
      )
        throw new ContactWorkbookError("header", line);
      continue;
    }
    if (line === headerRow) {
      if (["1", "true"].includes(row.getAttribute("hidden") ?? "") || !values[0] || !values[3])
        throw new ContactWorkbookError("header", line);
      if (letters.some((letter, i) => letter && !values[i]))
        throw new ContactWorkbookError("mapping", line);
      headers = values;
      continue;
    }
    if (!headers) throw new ContactWorkbookError("header");
    if (!values.some(Boolean)) continue;
    if (
      (key(values[0]!) === key(headers[0]!) && key(values[3]!) === key(headers[3]!)) ||
      (labels(values[0]!).includes("name") && labels(values[3]!).includes("corpId"))
    )
      throw new ContactWorkbookError("header", line);
    const id = all.get(code);
    if (values[3] && !["s", "inlineStr", "str"].includes(id?.getAttribute("t") ?? ""))
      throw new ContactWorkbookError("numericId", line);
    if (result.length >= 1000) throw new ContactWorkbookError("limit", line);
    result.push({ line, values });
  }
  if (!headers) throw new ContactWorkbookError("header");
  if (!result.length) throw new ContactWorkbookError("empty");
  return result;
}
