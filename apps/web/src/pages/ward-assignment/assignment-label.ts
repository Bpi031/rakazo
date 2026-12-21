import type { AssignmentAppearance, Doctor } from "./model";

export function splitAssignmentLabel(text: string): { name: string; suffix?: string } {
  const value = text.trim();
  let name = value;
  while (value.length - name.length < 160) {
    const token = name.slice(-160).match(/(?:\([^()]+\)|（[^（）]+）|[#*＃＊]+)$/u)?.[0];
    if (!token) break;
    name = name.slice(0, -token.length).trimEnd();
  }
  return name && name !== value
    ? { name, suffix: value.slice(name.length).trim() }
    : { name: value };
}

export function normalizeAssignmentName(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function resolveAssignmentLabel(
  doctors: Doctor[],
  raw: string,
): { corpId: string; suffix?: string } | null {
  return indexAssignmentLabels(doctors)(raw);
}

export function indexAssignmentLabels(doctors: readonly Doctor[]) {
  const ids = new Map<string, string>();
  const names = new Map<string, string[]>();
  for (const doctor of doctors) {
    ids.set(normalizeAssignmentName(doctor.corpId), doctor.corpId);
    for (const name of new Set([doctor.name, ...doctor.aliases].map(normalizeAssignmentName))) {
      const matches = names.get(name);
      if (matches) matches.push(doctor.corpId);
      else names.set(name, [doctor.corpId]);
    }
  }
  return (raw: string, eligible?: (corpId: string) => boolean) => {
    const { name, suffix } = splitAssignmentLabel(raw);
    if (!name) return { corpId: "" };
    const normalizedName = normalizeAssignmentName(name);
    for (const query of new Set([normalizeAssignmentName(raw), normalizedName])) {
      const note = query === normalizedName ? suffix : undefined;
      const byId = ids.get(query);
      if (byId && (!eligible || eligible(byId))) return { corpId: byId, suffix: note };
      const allMatches = names.get(query) ?? [];
      const matches = eligible ? allMatches.filter(eligible) : allMatches;
      if (matches.length > 1) return null;
      if (matches[0]) return { corpId: matches[0], suffix: note };
    }
    return null;
  };
}

export function formatAssignmentLabel(name: string, appearance?: AssignmentAppearance): string {
  if (!name || !appearance?.suffix) return name;
  return `${name} ${appearance.suffix}`;
}

export type ResponsibilityMarker = "#" | "*";
export const doctorQualifiers = ["HHH", "ICU"] as const;
export type DoctorQualifier = (typeof doctorQualifiers)[number];
const emptyDoctorQualifiers: ReadonlySet<string> = new Set();

export function readDoctorQualifiers(suffix?: string): {
  tags: ReadonlySet<string>;
  remaining?: string;
} {
  if (!suffix) return { tags: emptyDoctorQualifiers };
  const tags = new Set<string>();
  const remaining = suffix
    .replace(/\([^()]*\)|（[^（）]*）/gu, (part) => {
      const label = part.slice(1, -1).trim();
      if (!label) return part;
      const key = label.normalize("NFKC").toUpperCase();
      tags.add(key === "HHH" || key === "ICU" ? key : label);
      return "";
    })
    .replace(/\s+/gu, " ")
    .trim();
  return { tags, remaining: remaining || undefined };
}

export function displayDoctorName(value: string): { name: string; tags: ReadonlySet<string> } {
  if (!/[)）]/u.test(value)) return { name: value, tags: emptyDoctorQualifiers };
  const { name, suffix } = splitAssignmentLabel(value);
  // An imported cell can contain several names. A trailing note might only apply to the last one.
  if (/[/\r\n]/u.test(name)) return { name: value, tags: emptyDoctorQualifiers };
  const { tags, remaining } = readDoctorQualifiers(suffix);
  return tags.size
    ? { name: formatAssignmentLabel(name, { suffix: remaining }), tags }
    : { name: value, tags };
}

export function setDoctorQualifier(
  suffix: string | undefined,
  qualifier: DoctorQualifier,
  enabled: boolean,
) {
  if (enabled) return [suffix, `(${qualifier})`].filter(Boolean).join(" ");
  const result = (suffix ?? "")
    .replace(/\([^()]*\)|（[^（）]*）/gu, (part) => {
      const key = part.normalize("NFKC").slice(1, -1).trim().toUpperCase();
      return key === qualifier ? "" : part;
    })
    .replace(/\s+/gu, " ")
    .trim();
  return result || undefined;
}

export function hasResponsibilityMarker(suffix: string | undefined, marker: ResponsibilityMarker) {
  return (suffix ?? "")
    .replace(/\([^()]*\)|（[^（）]*）/gu, "")
    .normalize("NFKC")
    .includes(marker);
}

export function setResponsibilityMarker(
  suffix: string | undefined,
  marker: ResponsibilityMarker,
  enabled: boolean,
): string | undefined {
  if (enabled) return [suffix, marker].filter(Boolean).join(" ");
  const result = (suffix ?? "")
    .replace(/\([^()]*\)|（[^（）]*）|[#＃*＊]/gu, (part) =>
      part.normalize("NFKC") === marker ? "" : part,
    )
    .replace(/\s+/gu, " ")
    .trim();
  return result || undefined;
}
