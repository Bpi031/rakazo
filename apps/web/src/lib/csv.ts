import { downloadArtifactBytes } from "./pages/artifact-open";

/** Preserve CSV delimiters and line breaks; never let an untrusted cell open as a formula. */
export function encodeCsv(rows: readonly (readonly string[])[]): string {
  return rows
    .map((row) =>
      row
        .map((value) => {
          const formula = /^[=+@-]/u.test(value.normalize("NFKC").trimStart());
          const cell = formula || /^[\t\r\n]/u.test(value) ? `'${value}` : value;
          return /[",\r\n]/u.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
        })
        .join(","),
    )
    .join("\r\n");
}

export function downloadCsv(filename: string, csv: string) {
  // Excel on Windows otherwise guesses a legacy encoding for Chinese names.
  downloadArtifactBytes(
    filename,
    "text/csv;charset=utf-8",
    new TextEncoder().encode(`\uFEFF${csv}`),
  );
}
