export type DoctorChoice = {
  name: string;
  corpId: string;
  aliases?: readonly string[];
};

export type DoctorFilterValue = { query: string; key?: string };

export function doctorChoiceKey(doctor: DoctorChoice) {
  return doctor.corpId;
}

export function doctorChoiceLabel(doctor: DoctorChoice) {
  return doctor.name && doctor.name !== doctor.corpId
    ? `${doctor.name} (${doctor.corpId})`
    : doctor.corpId;
}

function normalize(value: string) {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function matchesDoctor(doctor: DoctorChoice, query: string) {
  const searchable = normalize([doctor.name, doctor.corpId, ...(doctor.aliases ?? [])].join(" "));
  return normalize(query)
    .split(/\s+/u)
    .every((term) => searchable.includes(term));
}

export function matchesDoctorFilter<T extends DoctorChoice>(
  doctor: T | undefined,
  filter: DoctorFilterValue,
  getKey: (doctor: T) => string = doctorChoiceKey,
) {
  if (filter.key !== undefined) return !!doctor && getKey(doctor) === filter.key;
  return !filter.query.trim() || (!!doctor && matchesDoctor(doctor, filter.query));
}
