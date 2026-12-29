import { readContactSheet } from "@rakazo/core/contact-workbook";
import type { Doctor } from "./model";
import { normalizeCorpId } from "./model";

export { readContactSheet };

const MAX_ROWS = 1_000;

export function parseDoctorContactWorkbook(bytes: Uint8Array, keyLabel = "Corp ID"): Doctor[] {
  const { rows, text } = readContactSheet(bytes, "Doctors");
  const records: Doctor[] = [];
  const seen = new Set<string>();
  let hasHeaders = false;
  let hasAliases = false;
  const headerError = `The first row must contain "${keyLabel}", "Name", and optionally "Aliases".`;

  for (const [index, row] of rows.entries()) {
    const line = Number(row.getAttribute("r")) || index + 1;
    const values: Record<string, string> = {};
    for (const cell of row.getElementsByTagNameNS("*", "c")) {
      const column = /^([A-Z]+)\d+$/.exec(cell.getAttribute("r") ?? "")?.[1];
      if (
        column &&
        (line === 1 || column === "A" || column === "B" || (hasAliases && column === "C"))
      ) {
        values[column] = text(cell, line);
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
