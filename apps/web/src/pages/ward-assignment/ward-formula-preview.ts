export type ExcelScalar = number | string | boolean | null | { error: string };

type Point = {
  row: number;
  column: number;
  fixedRow: boolean;
  fixedColumn: boolean;
  sheet?: string;
};
type Formula =
  | { type: "literal"; value: ExcelScalar }
  | { type: "reference"; from: Point; to?: Point }
  | { type: "unary"; operator: string; value: Formula }
  | { type: "binary"; operator: string; left: Formula; right: Formula }
  | { type: "call"; name: string; args: Formula[] };

type Token = {
  type: "word" | "symbol" | "reference" | "literal";
  text: string;
  value?: ExcelScalar;
};
export type FormulaLocation = { row: number; column: number };
export type FormulaRuntime = {
  sheet: string;
  offset?: FormulaLocation;
  date1904: boolean;
  read: (sheet: string, row: number, column: number) => ExcelScalar | undefined;
  spend: (units: number) => void;
};

const tokenPattern =
  /\s+|"(?:[^"]|"")*"|#(?:REF!|VALUE!|DIV\/0!|N\/A|NAME\?|NUM!|NULL!|SPILL!|CALC!)|(?:(?:'(?:[^']|'')+'|[\p{L}\p{N}_.]+)!)?\$?[A-Z]{1,3}\$?[1-9]\d{0,6}(?![\p{L}\p{N}_.])(?!\s*\()|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[\p{L}_][\p{L}\p{N}_.]*|<>|<=|>=|[+*/^&%=<>,:()-]/giuy;
const referencePattern = /^(?:(.+)!)?(\$?)([A-Z]{1,3})(\$?)(\d+)$/i;
const precedence: Readonly<Record<string, number>> = {
  "=": 1,
  "<>": 1,
  "<": 1,
  ">": 1,
  "<=": 1,
  ">=": 1,
  "&": 2,
  "+": 3,
  "-": 3,
  "*": 4,
  "/": 4,
  "^": 5,
};
const valueError = { error: "#VALUE!" };
const refError = { error: "#REF!" };
const unavailable = new Error("Excel formula preview unavailable.");
const supportedFunctions = new Set([
  "AND",
  "AVERAGE",
  "COUNT",
  "COUNTA",
  "COUNTIF",
  "FALSE",
  "IF",
  "ISNUMBER",
  "MAX",
  "MIN",
  "NOT",
  "OR",
  "SEARCH",
  "SUM",
  "TEXT",
  "TRUE",
]);

export function parseExcelPoint(value: string): Point | undefined {
  const match = referencePattern.exec(value);
  if (!match) return;
  const [, owner, fixedColumn, letters, fixedRow, row] = match;
  let column = 0;
  for (const letter of letters!.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  const decodedOwner = owner?.startsWith("'") ? owner.slice(1, -1).replaceAll("''", "'") : owner;
  return {
    row: Number(row) - 1,
    column: column - 1,
    fixedRow: !!fixedRow,
    fixedColumn: !!fixedColumn,
    sheet: decodedOwner,
  };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  tokenPattern.lastIndex = source.startsWith("=") ? 1 : 0;
  while (tokenPattern.lastIndex < source.length) {
    const match = tokenPattern.exec(source);
    if (!match || tokens.length >= 512) throw unavailable;
    const text = match[0];
    if (!text.trim()) continue;
    if (text.startsWith('"')) {
      tokens.push({ type: "literal", text, value: text.slice(1, -1).replaceAll('""', '"') });
    } else if (text.startsWith("#")) {
      tokens.push({ type: "literal", text, value: { error: text.toUpperCase() } });
    } else if (parseExcelPoint(text) && !/^\s*\(/.test(source.slice(tokenPattern.lastIndex))) {
      tokens.push({ type: "reference", text });
    } else if (/^[\d.]/.test(text)) {
      tokens.push({ type: "literal", text, value: Number(text) });
    } else if (/^[\p{L}_]/u.test(text)) {
      tokens.push({ type: "word", text: text.toUpperCase() });
    } else {
      tokens.push({ type: "symbol", text });
    }
  }
  return tokens;
}

export function parseWardFormula(source: string): Formula | undefined {
  if (!source || source.length > 8192) return;
  try {
    const tokens = tokenize(source);
    let cursor = 0;
    function accept(symbol: string) {
      if (tokens[cursor]?.type !== "symbol" || tokens[cursor]?.text !== symbol) return false;
      cursor += 1;
      return true;
    }
    function primary(): Formula {
      if (accept("(")) {
        const value = expression();
        if (!accept(")")) throw unavailable;
        return value;
      }
      if (accept("+")) return { type: "unary", operator: "+", value: expression(6) };
      if (accept("-")) return { type: "unary", operator: "-", value: expression(6) };
      const token = tokens[cursor++];
      if (token?.type === "literal") return { type: "literal", value: token.value ?? null };
      if (token?.type === "reference") {
        const from = parseExcelPoint(token.text)!;
        if (!accept(":")) return { type: "reference", from };
        const end = tokens[cursor++];
        if (end?.type !== "reference") throw unavailable;
        const to = parseExcelPoint(end.text)!;
        if (to.sheet && to.sheet.toLowerCase() !== from.sheet?.toLowerCase()) throw unavailable;
        return { type: "reference", from, to };
      }
      if (token?.type !== "word") throw unavailable;
      if (!accept("(")) {
        if (token.text === "TRUE" || token.text === "FALSE")
          return { type: "literal", value: token.text === "TRUE" };
        throw unavailable;
      }
      if (!supportedFunctions.has(token.text)) throw unavailable;
      const args: Formula[] = [];
      if (!accept(")")) {
        do {
          args.push(expression());
        } while (accept(","));
        if (!accept(")")) throw unavailable;
      }
      return { type: "call", name: token.text, args };
    }
    function expression(minimum = 1): Formula {
      let left = primary();
      while (accept("%")) left = { type: "unary", operator: "%", value: left };
      while (tokens[cursor]?.type === "symbol") {
        const operator = tokens[cursor]!.text;
        const priority = precedence[operator] ?? 0;
        if (priority < minimum) break;
        cursor += 1;
        left = { type: "binary", operator, left, right: expression(priority + 1) };
      }
      return left;
    }
    const parsed = expression();
    return cursor === tokens.length ? parsed : undefined;
  } catch (error) {
    if (error === unavailable) return;
    throw error;
  }
}

type FormulaValue = ExcelScalar | ExcelScalar[];

const isError = (value: ExcelScalar): value is { error: string } =>
  typeof value === "object" && value !== null;
const scalar = (value: FormulaValue): ExcelScalar => (Array.isArray(value) ? valueError : value);
const numeric = (value: ExcelScalar): number => {
  if (typeof value === "string" && !value.trim()) return Number.NaN;
  return isError(value) ? Number.NaN : Number(value);
};
export const excelText = (value: ExcelScalar): string =>
  value === null
    ? ""
    : isError(value)
      ? value.error
      : typeof value === "boolean"
        ? String(value).toUpperCase()
        : String(value);
const positive = (value: ExcelScalar) =>
  value === true || (typeof value === "number" && value !== 0);
const excelNumber = (value: number): ExcelScalar =>
  Number.isFinite(value) ? Number(value.toPrecision(15)) : { error: "#NUM!" };

function valuesAt(runtime: FormulaRuntime, from: Point, to?: Point): FormulaValue {
  const locate = (point: Point) => ({
    row: point.row + (point.fixedRow ? 0 : (runtime.offset?.row ?? 0)),
    column: point.column + (point.fixedColumn ? 0 : (runtime.offset?.column ?? 0)),
  });
  const start = locate(from);
  const end = to ? locate(to) : start;
  const minRow = Math.min(start.row, end.row);
  const minColumn = Math.min(start.column, end.column);
  const maxRow = Math.max(start.row, end.row);
  const maxColumn = Math.max(start.column, end.column);
  if (minRow < 0 || minColumn < 0 || maxRow > 1_048_575 || maxColumn > 16_383) return refError;
  const owner = from.sheet ?? runtime.sheet;
  const read = (row: number, column: number) => {
    const value = runtime.read(owner, row, column);
    if (value === undefined) throw unavailable;
    return value;
  };
  if (!to) return read(start.row, start.column);
  runtime.spend((maxRow - minRow + 1) * (maxColumn - minColumn + 1));
  const result: ExcelScalar[] = [];
  for (let row = minRow; row <= maxRow; row += 1)
    for (let column = minColumn; column <= maxColumn; column += 1) result.push(read(row, column));
  return result;
}

function compare(left: ExcelScalar, right: ExcelScalar): number {
  if (left === null) left = typeof right === "string" ? "" : typeof right === "boolean" ? false : 0;
  if (right === null) right = typeof left === "string" ? "" : typeof left === "boolean" ? false : 0;
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "string" && typeof right === "string") {
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    return a === b ? 0 : a > b ? 1 : -1;
  }
  const order = (value: ExcelScalar) =>
    typeof value === "number" ? 0 : typeof value === "string" ? 1 : Number(value) + 2;
  return order(left) - order(right);
}

function binary(operator: string, left: ExcelScalar, right: ExcelScalar): ExcelScalar {
  if (isError(left)) return left;
  if (isError(right)) return right;
  switch (operator) {
    case "=":
      return compare(left, right) === 0;
    case "<>":
      return compare(left, right) !== 0;
    case "<":
      return compare(left, right) < 0;
    case ">":
      return compare(left, right) > 0;
    case "<=":
      return compare(left, right) <= 0;
    case ">=":
      return compare(left, right) >= 0;
    case "&":
      return excelText(left) + excelText(right);
  }
  const a = numeric(left);
  const b = numeric(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return valueError;
  switch (operator) {
    case "+":
      return excelNumber(a + b);
    case "-":
      return excelNumber(a - b);
    case "*":
      return excelNumber(a * b);
    case "/":
      return b === 0 ? { error: "#DIV/0!" } : excelNumber(a / b);
    case "^":
      return excelNumber(a ** b);
    default:
      throw unavailable;
  }
}

export function compareWardFormulaValues(operator: string, left: ExcelScalar, right: ExcelScalar) {
  return binary(operator, left, right) === true;
}

function excelWildcard(pattern: string) {
  const star = Symbol("star");
  const any = Symbol("any");
  const tokens: (string | typeof star | typeof any)[] = [];
  const lower = pattern.toLowerCase();
  for (let i = 0; i < lower.length; i += 1) {
    const char = lower[i]!;
    if (char === "~" && "*?~".includes(lower[i + 1] ?? " ")) tokens.push(lower[++i]!);
    else tokens.push(char === "*" ? star : char === "?" ? any : char);
  }
  const literal = tokens.every((token) => typeof token === "string") ? tokens.join("") : undefined;
  return (value: string, start: number, requireWhole: boolean, spend: FormulaRuntime["spend"]) => {
    if (literal !== undefined)
      return requireWhole ? (value === literal ? 0 : -1) : value.indexOf(literal, start);
    for (let first = start; first <= value.length; first += 1) {
      let index = first;
      let token = 0;
      let retryToken = -1;
      let retryIndex = -1;
      while (index < value.length) {
        spend(1);
        if (token === tokens.length && !requireWhole) return first;
        if (tokens[token] === star) {
          retryToken = ++token;
          retryIndex = index;
        } else if (tokens[token] === any || tokens[token] === value[index]) {
          token += 1;
          index += 1;
        } else if (retryToken !== -1) {
          token = retryToken;
          index = ++retryIndex;
        } else break;
      }
      if (index === value.length) {
        while (tokens[token] === star) token += 1;
        if (token === tokens.length) return first;
      }
      if (requireWhole) break;
    }
    return -1;
  };
}

const dayMs = 86_400_000;
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });
const weekdayLong = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" });
const monthShort = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const monthLong = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });

function textFormat(value: ExcelScalar, format: string, date1904: boolean): ExcelScalar {
  if (isError(value)) return value;
  const amount = numeric(value);
  if (!Number.isFinite(amount)) return valueError;
  const pattern = format.replace(/^\[\$-(?:en-us|409)\]/i, "");
  if (/^general$/i.test(pattern)) return excelText(amount);
  if (/^0(?:\.0{1,12})?$/.test(pattern)) return amount.toFixed(pattern.split(".")[1]?.length ?? 0);
  const tokens = pattern.toLowerCase().match(/d+|m+|y+|[ ./-]+/g);
  if (!tokens || tokens.join("") !== pattern.toLowerCase()) throw unavailable;
  const serial = Math.floor(amount);
  const date = new Date(
    (date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31)) +
      (serial - (!date1904 && serial >= 60 ? 1 : 0)) * dayMs,
  );
  if (serial < 0 || !Number.isFinite(date.getTime()) || (!date1904 && serial === 60))
    throw unavailable;
  const day = date.getUTCDate();
  const month = date.getUTCMonth() + 1;
  const year = date.getUTCFullYear();
  const padded = (number: number) => String(number).padStart(2, "0");
  const dateParts: Record<string, () => string> = {
    d: () => String(day),
    dd: () => padded(day),
    ddd: () => weekday.format(date),
    dddd: () => weekdayLong.format(date),
    m: () => String(month),
    mm: () => padded(month),
    mmm: () => monthShort.format(date),
    mmmm: () => monthLong.format(date),
    yy: () => padded(year % 100),
    yyyy: () => String(year),
  };
  return tokens
    .map((token) => {
      if (/^[ ./-]+$/.test(token)) return token;
      if (!Object.hasOwn(dateParts, token)) throw unavailable;
      return dateParts[token]!();
    })
    .join("");
}

function call(name: string, args: Formula[], runtime: FormulaRuntime): FormulaValue {
  if (name === "IF" && (args.length === 2 || args.length === 3)) {
    const condition = scalar(evaluate(args[0]!, runtime));
    if (isError(condition)) return condition;
    if (typeof condition === "string") return valueError;
    const result = positive(condition) ? args[1] : args[2];
    return result ? evaluate(result, runtime) : false;
  }
  const values = args.map((arg) => evaluate(arg, runtime));
  const first = scalar(values[0] ?? null);
  const second = scalar(values[1] ?? null);
  if (name === "ISNUMBER" && values.length === 1) return typeof first === "number";
  if (name === "TEXT" && values.length === 2)
    return isError(second) ? second : textFormat(first, excelText(second), runtime.date1904);
  if (name === "SEARCH" && (values.length === 2 || values.length === 3)) {
    if (isError(first)) return first;
    if (isError(second)) return second;
    const text = excelText(second).toLowerCase();
    const start = values.length === 3 ? Math.trunc(numeric(scalar(values[2]!))) - 1 : 0;
    if (!(start >= 0 && start <= text.length)) return valueError;
    const found = excelWildcard(excelText(first))(text, start, false, runtime.spend);
    return found < 0 ? valueError : found + 1;
  }
  if (name === "COUNTIF" && values.length === 2) {
    if (isError(second)) return second;
    const candidates = Array.isArray(values[0]) ? values[0] : [first];
    const match = /^(<>|[<>]=?|=)(.*)$/.exec(excelText(second));
    if (match) {
      const expected = /^-?\d+(?:\.\d+)?$/.test(match[2]!) ? Number(match[2]) : match[2]!;
      return candidates.filter((candidate) => binary(match[1]!, candidate, expected) === true)
        .length;
    }
    const wildcard = typeof second === "string" ? excelWildcard(second) : undefined;
    return candidates.filter(
      (candidate) =>
        !isError(candidate) &&
        (wildcard
          ? wildcard(excelText(candidate).toLowerCase(), 0, true, runtime.spend) >= 0
          : compare(candidate, second) === 0),
    ).length;
  }
  if (name === "TRUE" && !values.length) return true;
  if (name === "FALSE" && !values.length) return false;
  if (name === "AND" || name === "OR" || name === "NOT") {
    const flat = values.flat();
    const error = flat.find(isError);
    if (error) return error;
    if (!flat.length || flat.some((cell) => typeof cell === "string")) return valueError;
    if (name === "NOT") return flat.length === 1 ? !positive(first) : valueError;
    return name === "AND" ? flat.every(positive) : flat.some(positive);
  }
  if (["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA"].includes(name)) {
    const flat = values.flat();
    if (name === "COUNTA") return flat.filter((cell) => cell !== null).length;
    const numbers = flat.filter((cell): cell is number => typeof cell === "number");
    if (name === "COUNT") return numbers.length;
    const error = flat.find(isError);
    if (error) return error;
    const total = numbers.reduce((sum, cell) => sum + cell, 0);
    if (name === "SUM") return excelNumber(total);
    if (name === "AVERAGE")
      return numbers.length ? excelNumber(total / numbers.length) : { error: "#DIV/0!" };
    if (!numbers.length) return 0;
    return name === "MIN" ? Math.min(...numbers) : Math.max(...numbers);
  }
  throw unavailable;
}

function evaluate(formula: Formula, runtime: FormulaRuntime): FormulaValue {
  runtime.spend(1);
  switch (formula.type) {
    case "literal":
      return formula.value;
    case "reference":
      return valuesAt(runtime, formula.from, formula.to);
    case "binary":
      return binary(
        formula.operator,
        scalar(evaluate(formula.left, runtime)),
        scalar(evaluate(formula.right, runtime)),
      );
    case "call":
      return call(formula.name, formula.args, runtime);
    case "unary": {
      const atom = scalar(evaluate(formula.value, runtime));
      if (isError(atom)) return atom;
      const value = numeric(atom);
      if (!Number.isFinite(value)) return valueError;
      return formula.operator === "%" ? value / 100 : formula.operator === "-" ? -value : value;
    }
  }
}

export function evaluateWardFormula(
  formula: Formula | undefined,
  runtime: FormulaRuntime,
): ExcelScalar | undefined {
  if (!formula) return;
  try {
    const result = evaluate(formula, runtime);
    return Array.isArray(result) ? undefined : result;
  } catch (error) {
    if (error === unavailable) return;
    throw error;
  }
}

export function formulaBudget() {
  let available = 16_384;
  return (units: number) => {
    available -= units;
    if (available < 0) throw unavailable;
  };
}
