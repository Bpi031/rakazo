import type { DirectoryView, MonthlyDoctor } from "@rakazo/contracts";

const fillableText = ["team", "priority", "eligibleCall"] as const;

export function previousRosterMonth(month: string): string | null {
  if (month === "2000-01" || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) return null;
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5));
  return index === 1 ? `${year - 1}-12` : `${year}-${String(index - 1).padStart(2, "0")}`;
}

export function planRosterCarryForward(
  current: Pick<DirectoryView, "doctors" | "monthly" | "archivedDoctorIds">,
  previous: DirectoryView["monthly"],
) {
  return current.doctors.flatMap((doctor) => {
    const { id: doctorId } = doctor;
    if (current.archivedDoctorIds?.includes(doctorId)) return [];
    if (!doctor.active || !doctor.verified || !Object.hasOwn(previous, doctorId)) return [];
    const source = previous[doctorId]!;
    const base = Object.hasOwn(current.monthly, doctorId) ? current.monthly[doctorId]! : null;
    const fields: MonthlyDoctor = { ...(base ?? source) };
    let fieldCount = 0;
    if (!base?.participation && source.participation) {
      fields.participation = source.participation;
      fieldCount++;
    }
    for (const field of fillableText) {
      if (source[field] !== "" && (base === null || base[field] === "")) {
        fields[field] = source[field];
        fieldCount++;
      }
    }
    return fieldCount ? [{ doctorId, base, fields, fieldCount }] : [];
  });
}
