import { createHash } from "node:crypto";
import type { AdapterContext, ArtifactStore } from "@rakazo/adapter-kit";
import { inspectContactWorkbook } from "@rakazo/core/contact-workbook";
import type { reviewFile } from "./contact-scope.js";

type Upload = NonNullable<Awaited<ReturnType<typeof reviewFile>>>;

// A header may be unfamiliar. Never allow arbitrary row selection, formulas,
// links, long free text, email addresses or phone numbers through this tool.
function shortLabel(value: string) {
  return (
    value.length <= 64 &&
    /^[\p{L}\p{M}\p{N} _.,()（）&/#+%-]+$/u.test(value) &&
    /\p{L}/u.test(value) &&
    !/^[+-]|www\./i.test(value) &&
    value.replace(/[^\p{N}]/gu, "").length < 5
  );
}

export async function contactHeaders(
  artifacts: Pick<ArtifactStore, "get">,
  context: AdapterContext,
  file: Upload,
  sheet?: string,
) {
  const bytes = await artifacts.get(file.storageKey, context);
  if (
    bytes.byteLength !== file.size ||
    createHash("sha256").update(bytes).digest("hex") !== file.hash
  )
    return;
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM();
  try {
    const header = inspectContactWorkbook(bytes, { sheet }, new dom.window.DOMParser());
    if (
      !header.headerRow ||
      !shortLabel(header.sheet) ||
      (sheet && sheet !== header.sheet) ||
      header.ambiguous.length ||
      header.columns.length > 32 ||
      !(header.mapping.corpId || header.mapping.name) ||
      new Set(Object.values(header.mapping)).size < 2
    )
      return;
    const columns = header.columns.map(({ letter, label }) => ({ letter, label }));
    if (columns.some((c) => !shortLabel(c.label) || !/^[A-Z]{1,3}$/.test(c.letter))) return;
    if (
      new Set(columns.map((c) => c.label.normalize("NFKC").toLowerCase())).size !== columns.length
    )
      return;
    // Even a short, plausible heading or sheet name may be someone's name. Only send
    // workbook coordinates and keys from the closed vocabulary of contact fields.
    return {
      headerRow: header.headerRow,
      columns: columns.map(({ letter }) => letter),
      mapping: header.mapping,
    };
  } finally {
    dom.window.close();
  }
}
