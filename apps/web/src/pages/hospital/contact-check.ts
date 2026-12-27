import type { ContactChange, HospitalDoctor, HospitalInput } from "@rakazo/contracts";
import { contactChange } from "@rakazo/contracts";
import { readStandardContactRows } from "@rakazo/core/contact-workbook";

const key = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
export const readContactList = readStandardContactRows;
export type ContactRows = ReturnType<typeof readContactList>;
export type ImportScope = NonNullable<HospitalInput<"prepareContacts">["scope"]>;

export function checkContacts(
  rows: ContactRows,
  doctors: readonly (Pick<HospitalDoctor, "id" | "name" | "aliases"> &
    Partial<Pick<HospitalDoctor, "corpId" | "active" | "verified">>)[],
) {
  const names = new Map<string, Set<string>>();
  for (const doctor of doctors) {
    for (const label of [doctor.name, ...doctor.aliases]) {
      const k = key(label);
      if (!k) continue;
      const ids = names.get(k) ?? new Set<string>();
      ids.add(doctor.id);
      names.set(k, ids);
    }
  }
  const counts = (column: number) => {
    const map = new Map<string, number>();
    for (const { values } of rows) {
      const k = key(values[column]!);
      map.set(k, (map.get(k) ?? 0) + 1);
    }
    return map;
  };
  const codes = counts(3);
  const fullNames = counts(0);
  const byCode = new Map<string, (typeof doctors)[number][]>();
  for (const d of doctors)
    if (d.corpId) {
      const code = key(d.corpId);
      byCode.set(code, [...(byCode.get(code) ?? []), d]);
    }
  return rows.map(({ line, values }) => {
    const full = key(values[0]!);
    const short = key(values[1]!);
    const code = key(values[3]!);
    const candidates = new Set([...(names.get(full) ?? []), ...(names.get(short) ?? [])]);
    const issues: (
      | "missingCode"
      | "duplicateCode"
      | "missingName"
      | "duplicateName"
      | "ambiguous"
      | "noMatch"
      | "shortOnly"
      | "invalid"
      | "differentName"
      | "conflict"
      | "newDoctor"
    )[] = [];
    if (!code) issues.push("missingCode");
    else if (codes.get(code)! > 1) issues.push("duplicateCode");
    if (!full) issues.push("missingName");
    else if (fullNames.get(full)! > 1) issues.push("duplicateName");
    if (candidates.size > 1) issues.push("ambiguous");
    else if (full && !candidates.size) issues.push("noMatch");
    else if (full && !names.has(full)) issues.push("shortOnly");
    const [name, alias, position, rawCode, priority, rotation, team, specialty, eligibleCall] =
      values;
    const participation = rotation
      ? ({ in: "In", out1: "Out1", out2: "Out2" } as Record<string, string>)[key(rotation)]
      : undefined;
    const parsed = contactChange.safeParse({
      corpId: rawCode,
      name,
      alias: alias || undefined,
      position: position || undefined,
      specialty: specialty || undefined,
      priority: priority || undefined,
      eligibleCall: eligibleCall || undefined,
      team: team || undefined,
      participation,
    });
    const invalid = !parsed.success || (!!rotation && !participation);
    if (code && full && invalid) issues.push("invalid");
    const records = byCode.get(code) ?? [];
    const doctor = records[0];
    if (doctor && (records.length !== 1 || !doctor.active || !doctor.verified))
      issues.push("conflict");
    else if (doctor && full && key(doctor.name) !== full) issues.push("differentName");
    else if (byCode.size && !doctor && !invalid && candidates.size) issues.push("newDoctor");
    const change =
      !invalid && codes.get(code) === 1 && !issues.includes("conflict") ? parsed.data : undefined;
    return { line, values, issues, change };
  });
}

export function contactImport(
  rows: ContactRows,
  doctors: HospitalDoctor[],
  requested?: ImportScope,
  hasRotation = true,
) {
  const changes: ContactChange[] = [];
  const skippedCodes = new Set<string>();
  const skipped: number[] = [];
  for (const { change, values, line } of checkContacts(rows, doctors)) {
    if (change) changes.push(change);
    else {
      skipped.push(line);
      const id = contactChange.shape.corpId.safeParse(values[3]);
      if (id.success) skippedCodes.add(id.data);
    }
  }
  const codes = new Set(changes.map((change) => change.corpId));
  const incomplete = doctors.some((d) => d.active && d.verified && !codes.has(d.corpId));
  const scope = requested ?? (incomplete ? "partial" : "full");
  // A blank cell in the full roster means participating. A skipped column is never an instruction.
  if (scope === "full" && hasRotation) {
    for (const change of changes) change.participation ??= "In";
  }
  return { changes, skippedCodes: [...skippedCodes], skipped, scope };
}
