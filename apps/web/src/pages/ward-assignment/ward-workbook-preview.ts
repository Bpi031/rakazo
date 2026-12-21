import { formatAssignmentLabel } from "./assignment-label";
import type { Doctor, WardMonth, WardSheet, WardSourceCell } from "./model";
import { assignedDoctor } from "./model";
import { readPlannedLeave } from "./planned-leave";
import type { ExcelScalar, FormulaRuntime } from "./ward-formula-preview";
import {
  compareWardFormulaValues,
  evaluateWardFormula,
  excelText,
  formulaBudget,
  parseExcelPoint,
  parseWardFormula,
} from "./ward-formula-preview";
import { excelColumnName, readWardXlsxPreviewParts } from "./ward-xlsx";
import { readWardFontProperties, wardColorResolver } from "./ward-xlsx-cell-style";
import { shiftFormula } from "./ward-xlsx-structure";

const nodes = (parent: Document | Element, name: string) =>
  Array.from(parent.getElementsByTagNameNS("*", name));
const item = (parent: Document | Element | undefined, name: string) =>
  parent?.getElementsByTagNameNS("*", name)[0];

type Rectangle = { top: number; left: number; bottom: number; right: number };
type Rule = {
  ranges: Rectangle[];
  formulas: ReturnType<typeof parseWardFormula>[];
  operator?: string;
  priority: number;
  stop: boolean;
  format: WardSourceCell;
};

function readRanges(text: string): Rectangle[] {
  return text
    .trim()
    .split(/\s+/)
    .flatMap((range) => {
      const [start, end = start] = range.split(":");
      const first = parseExcelPoint(start ?? "");
      const last = parseExcelPoint(end ?? "");
      return first && last
        ? [{ top: first.row, left: first.column, bottom: last.row, right: last.column }]
        : [];
    });
}

function readConditionalFormatting(xml: Document, formats: WardSourceCell[]) {
  const rules: Rule[] = [];
  let hasUnsupported = false;
  for (const block of nodes(xml, "conditionalFormatting")) {
    if (!block.hasAttribute("sqref")) {
      hasUnsupported = true;
      continue;
    }
    const ranges = readRanges(block.getAttribute("sqref") ?? "");
    if (!ranges.length) continue;
    for (const rule of nodes(block, "cfRule")) {
      const formulas = nodes(rule, "formula").map((formula) =>
        parseWardFormula(formula.textContent ?? ""),
      );
      const type = rule.getAttribute("type");
      const id = rule.getAttribute("dxfId");
      const operator = type === "cellIs" ? (rule.getAttribute("operator") ?? "") : undefined;
      if (
        (type !== "expression" && type !== "cellIs") ||
        !formulas.length ||
        formulas.some((formula) => !formula) ||
        id === null ||
        !formats[Number(id)]
      ) {
        hasUnsupported = true;
        continue;
      }
      if (
        operator !== undefined &&
        !Object.hasOwn(cellOperators, operator) &&
        operator !== "between" &&
        operator !== "notBetween"
      ) {
        hasUnsupported = true;
        continue;
      }
      rules.push({
        ranges,
        formulas,
        ...(operator && { operator }),
        priority: Number(rule.getAttribute("priority")) || Infinity,
        stop: rule.getAttribute("stopIfTrue") === "1" || rule.getAttribute("stopIfTrue") === "true",
        format: formats[Number(id)]!,
      });
    }
  }
  return { rules: rules.sort((left, right) => left.priority - right.priority), hasUnsupported };
}

const cellOperators: Readonly<Record<string, string>> = {
  equal: "=",
  notEqual: "<>",
  greaterThan: ">",
  lessThan: "<",
  greaterThanOrEqual: ">=",
  lessThanOrEqual: "<=",
};

function readSheetMetadata(xml: Document, formats: WardSourceCell[]) {
  const formulas = new Map<string, string>();
  const types = new Map<string, string>();
  const shared = new Map<
    string,
    { point: NonNullable<ReturnType<typeof parseExcelPoint>>; formula: string }
  >();
  const pendingShared: { address: string; id: string }[] = [];
  for (const cell of nodes(xml, "c")) {
    const address = cell.getAttribute("r");
    if (!address) continue;
    const type = cell.getAttribute("t");
    if (type) types.set(address, type);
    const formula = item(cell, "f");
    if (!formula) continue;
    const text = formula.textContent;
    if (text) formulas.set(address, `=${text}`);
    const id = formula.getAttribute("si");
    if (formula.getAttribute("t") === "shared" && id !== null) {
      const point = parseExcelPoint(address);
      if (text && point) shared.set(id, { point, formula: text });
      else pendingShared.push({ address, id });
    }
  }
  for (const { address, id } of pendingShared) {
    const anchor = shared.get(id);
    const point = parseExcelPoint(address);
    if (!anchor || !point) continue;
    try {
      formulas.set(
        address,
        `=${shiftFormula(anchor.formula, point.row - anchor.point.row, point.column - anchor.point.column)}`,
      );
    } catch {
      // The cached value remains available for shared formulas outside the supported reference syntax.
    }
  }
  const formulaRows = new Set(
    Array.from(formulas.keys(), (address) => parseExcelPoint(address)?.row),
  );
  const hiddenRows = new Set(
    nodes(xml, "row")
      .filter((row) => ["1", "true"].includes(row.getAttribute("hidden") ?? ""))
      .map((row) => Number(row.getAttribute("r")) - 1),
  );
  const defaultHeight = Number(item(xml, "sheetFormatPr")?.getAttribute("defaultRowHeight"));
  const gridLines = item(xml, "sheetView")?.getAttribute("showGridLines");
  return {
    formulas,
    formulaRows,
    types,
    layout: {
      defaultRowHeight: defaultHeight > 0 ? (defaultHeight * 4) / 3 : 20,
      hiddenRows,
      showGridLines: gridLines !== "0" && gridLines !== "false",
    },
    ...readConditionalFormatting(xml, formats),
  };
}

type PreviewMetadata = {
  sheets: Map<number, ReturnType<typeof readSheetMetadata>>;
  date1904: boolean;
};
const metadataCache = new WeakMap<NonNullable<WardMonth["nativeWorkbook"]>, PreviewMetadata>();

function previewMetadata(source: NonNullable<WardMonth["nativeWorkbook"]>): PreviewMetadata {
  const cached = metadataCache.get(source);
  if (cached) return cached;
  const { sheets, styles, theme, date1904 } = readWardXlsxPreviewParts(source);
  const color = wardColorResolver(styles, theme);
  const dxfs = item(styles, "dxfs");
  const formats = Array.from(dxfs?.children ?? [], (format): WardSourceCell => {
    const pattern = item(format, "patternFill");
    const backgroundColor = color(item(pattern, "fgColor") ?? item(pattern, "bgColor"));
    return {
      ...readWardFontProperties(item(format, "font"), color, true),
      ...(backgroundColor && { backgroundColor }),
    };
  });
  const loaded = {
    sheets: new Map(sheets.map(({ index, xml }) => [index, readSheetMetadata(xml, formats)])),
    date1904,
  };
  metadataCache.set(source, loaded);
  return loaded;
}

type InputSheet = {
  name: string;
  rows: WardSheet["rows"];
  metadata?: ReturnType<typeof readSheetMetadata>;
  columns: Map<string, { position: number; letter: string }>;
  keys: string[];
  doctors: Set<string>;
  leaveOwners: Map<string, string>;
  results: Map<string, ExcelScalar>;
  rulesByRow: Map<number, Rule[]>;
  stylesByCell: Map<string, WardSourceCell | undefined>;
};

const numericCell = /^-?(?:\d+\.\d+|0|[1-9]\d*)$/;
type CellInput = { value?: string; type?: string; formula?: string; fallback?: string };
const blankCell: CellInput = {};

export function createWardWorkbookPreview(
  month: WardMonth,
  doctors: Readonly<Record<string, Doctor>>,
  monthKey: string,
) {
  if (!month.nativeWorkbook) return;
  const metadata = previewMetadata(month.nativeWorkbook);
  const byIndex = new Map<number, InputSheet>();
  const byName = new Map<string, InputSheet>();
  for (const sheet of month.sheets) {
    const native = sheet.source?.native;
    if (!native) continue;
    const keys = native.columns.map(({ key }) => key);
    const input: InputSheet = {
      name: sheet.name,
      rows: sheet.rows,
      metadata: metadata.sheets.get(native.index),
      columns: new Map(
        keys.map((key, position) => [key, { position, letter: excelColumnName(position) }]),
      ),
      keys,
      doctors: new Set(sheet.layout?.doctorColumns),
      leaveOwners: new Map(
        Object.entries(native.leavePartners).map(([doctor, leave]) => [leave, doctor]),
      ),
      results: new Map(),
      rulesByRow: new Map(),
      stylesByCell: new Map(),
    };
    byIndex.set(native.index, input);
    byName.set(sheet.name.toLowerCase(), input);
  }

  function readInput(sheet: InputSheet, rowIndex: number, key: string): CellInput {
    const row = sheet.rows[rowIndex];
    if (!row) return blankCell;
    const original = row.sourceCells?.[key];
    const raw = row.cells[key] ?? "";
    if (sheet.doctors.has(key)) {
      const doctor = assignedDoctor(row, key);
      if (doctor)
        return {
          value: formatAssignmentLabel(doctors[doctor]?.name ?? doctor, row.appearance?.[key]),
        };
    }
    const owner = sheet.leaveOwners.get(key);
    if (owner && sheet.doctors.has(owner)) {
      const doctor = assignedDoctor(row, owner);
      const leave = doctor ? month.plannedLeave?.[doctor] : undefined;
      if (leave !== undefined) {
        const resolved = readPlannedLeave(leave, monthKey);
        if (!resolved.needsReview) return { value: resolved.display };
      }
    }
    if (raw === original?.nativeValue || (original?.nativeValue === undefined && !raw)) {
      const address = `${sheet.columns.get(key)?.letter}${rowIndex + 1}`;
      const formula = sheet.metadata?.formulas.get(address);
      return {
        value: raw,
        formula,
        type: sheet.metadata?.types.get(address),
        fallback: original?.text ?? raw,
      };
    }
    if (raw.startsWith("=")) return { formula: raw };
    return { value: raw, type: numericCell.test(raw) ? "n" : "inlineStr" };
  }

  function formulaInput(sheet: InputSheet, row: number, key: string): CellInput | undefined {
    if (!sheet.metadata?.formulaRows.has(row) && !sheet.rows[row]?.cells[key]?.startsWith("="))
      return;
    const input = readInput(sheet, row, key);
    if (input.formula) return input;
  }

  const parsed = new Map<string, ReturnType<typeof parseWardFormula>>();
  const evaluating = new Set<string>();

  function readValue(
    sheet: InputSheet,
    row: number,
    key: string,
    spend: FormulaRuntime["spend"],
  ): ExcelScalar | undefined {
    const input = readInput(sheet, row, key);
    if (!input.formula) {
      if (!input.value) return null;
      if (input.type === "b") return input.value === "TRUE";
      if (input.type === "e") return { error: input.value };
      if (input.type === undefined || input.type === "n") {
        const number = Number(input.value);
        if (Number.isFinite(number)) return number;
      }
      return input.value;
    }
    const coordinate = `${row}:${key}`;
    if (sheet.results.has(coordinate)) return sheet.results.get(coordinate);
    const evaluation = `${sheet.name}\0${coordinate}`;
    if (evaluating.has(evaluation) || evaluating.size >= 64) return;
    if (!parsed.has(input.formula)) parsed.set(input.formula, parseWardFormula(input.formula));
    evaluating.add(evaluation);
    try {
      const computed = evaluateWardFormula(parsed.get(input.formula), runtime(sheet, spend));
      if (computed === undefined) return;
      const result = computed ?? 0;
      sheet.results.set(coordinate, result);
      return result;
    } finally {
      evaluating.delete(evaluation);
    }
  }

  function runtime(
    sheet: InputSheet,
    spend: FormulaRuntime["spend"],
    offset?: FormulaRuntime["offset"],
  ): FormulaRuntime {
    return {
      sheet: sheet.name,
      date1904: metadata.date1904,
      offset,
      spend,
      read(name, row, column) {
        const target = byName.get(name.toLowerCase());
        const key = target?.keys[column];
        return !target
          ? { error: "#REF!" }
          : key === undefined
            ? null
            : readValue(target, row, key, spend);
      },
    };
  }

  return {
    worksheetLayout(sheetIndex: number) {
      return byIndex.get(sheetIndex)?.metadata?.layout;
    },
    formula(sheetIndex: number, row: number, key: string) {
      const sheet = byIndex.get(sheetIndex);
      return sheet && formulaInput(sheet, row, key)?.formula;
    },
    calculated(sheetIndex: number, row: number, key: string) {
      const sheet = byIndex.get(sheetIndex);
      const input = sheet && formulaInput(sheet, row, key);
      if (!sheet || !input?.formula) return;
      const value = readValue(sheet, row, key, formulaBudget());
      return value === undefined
        ? { text: input.fallback || input.formula, live: false }
        : { text: excelText(value), live: true };
    },
    hasUnsupportedFormatting(sheetIndex: number) {
      return byIndex.get(sheetIndex)?.metadata?.hasUnsupported ?? false;
    },
    conditionalStyle(sheetIndex: number, row: number, key: string) {
      const sheet = byIndex.get(sheetIndex);
      if (!sheet?.metadata?.rules.length) return;
      let rules = sheet.rulesByRow.get(row);
      if (!rules) {
        rules = sheet.metadata.rules.filter(({ ranges }) =>
          ranges.some(({ top, bottom }) => row >= top && row <= bottom),
        );
        sheet.rulesByRow.set(row, rules);
      }
      const location = rules.length ? sheet.columns.get(key) : undefined;
      if (!location) return;
      const col = location.position;
      const address = `${row}:${key}`;
      if (sheet.stylesByCell.has(address)) return sheet.stylesByCell.get(address);
      let format: WardSourceCell | undefined;
      let inRuleRange = false;
      for (const rule of rules) {
        if (
          !rule.ranges.some(
            ({ top, bottom, left, right }) =>
              row >= top && row <= bottom && col >= left && col <= right,
          )
        )
          continue;
        inRuleRange = true;
        const origin = rule.ranges[0]!;
        const clock = formulaBudget();
        const context = runtime(sheet, clock, { row: row - origin.top, column: col - origin.left });
        const result = evaluateWardFormula(rule.formulas[0], context);
        if (result === undefined || (typeof result === "object" && result !== null)) continue;
        let matches: boolean;
        if (!rule.operator) {
          matches = result === true || (typeof result === "number" && result !== 0);
        } else {
          const value = readValue(sheet, row, key, clock);
          if (value === undefined || (typeof value === "object" && value !== null)) continue;
          if (rule.operator === "between" || rule.operator === "notBetween") {
            const last = evaluateWardFormula(rule.formulas[1], context);
            if (last === undefined || (typeof last === "object" && last !== null)) continue;
            const between =
              compareWardFormulaValues(">=", value, result) &&
              compareWardFormulaValues("<=", value, last);
            matches = rule.operator === "between" ? between : !between;
          } else {
            matches = compareWardFormulaValues(cellOperators[rule.operator]!, value, result);
          }
        }
        if (!matches) continue;
        format = { ...rule.format, ...format };
        if (rule.stop) break;
      }
      if (inRuleRange) sheet.stylesByCell.set(address, format);
      return format;
    },
  };
}
