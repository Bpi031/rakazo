import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_OFFICE_MIME_TYPES } from "@rakazo/contracts";
import { usesRosterStorage } from "../../policy/rule-storage.js";
import type { ReplyState, RunContext } from "../assembly/run-context.js";

export function isOfficeDeliveryBlock(block: MessageBlock) {
  return (
    block.kind === "file" && ATTACHMENT_OFFICE_MIME_TYPES.some((type) => type === block.mimeType)
  );
}

export function isRosterDeliveryReply(
  ctx: Pick<RunContext, "bot" | "tools"> & {
    state: { reply: Pick<ReplyState, "officeAttachmentPosted"> };
  },
) {
  return ctx.state.reply.officeAttachmentPosted === true && usesRosterStorage(ctx);
}

// These rules apply only to text accompanying delivered files, not proof checks.
const checksum = String.raw`(?:\x60|\*{1,2})?(?:(?:[a-z][a-z0-9_-]{0,40})?sha[- ]?256|checksum|(?:source|solution|review|file) digest)(?:\x60|\*{1,2})?\s*[:=]\s*(?:\x60|\*{1,2})?\s*[0-9a-f]{64}(?![0-9a-z])(?:\x60|\*{1,2})?`;
const parenthesizedReceipt = new RegExp(String.raw`[ \t]*\(\s*${checksum}\s*\)`, "giu");
const inlineReceipt = new RegExp(String.raw`(?<![\w/])[ \t]*${checksum}`, "giu");
const standaloneDigest = /(?<![\w/#])\x60[0-9a-f]{64}\x60(?![\w/])/giu;
const workspacePath =
  /^(?:\/home\/rakazo\/|\.\/)?(?:workspace|rost-reviewed-jobs)\/|^\/home\/rakazo\//u;
const plainWorkspaceFile =
  /(?<![\w/\x60])(?:(?:\/home\/rakazo\/|\.\/)?(?:workspace|rost-reviewed-jobs)\/|\/home\/rakazo\/)[\p{L}\p{N}_.~/-]+/gu;

function filename(path: string) {
  return path.split("/").at(-1) ?? path;
}

export function formatRosterDeliveryReply(text: string) {
  return text
    .replace(parenthesizedReceipt, "")
    .replace(inlineReceipt, "")
    .replace(standaloneDigest, "")
    .replace(/\x60([^\x60\n]+)\x60/gu, (span, value: string) => {
      if (workspacePath.test(value)) return filename(value);
      if (/^(?:\S*\/)?rost validate(?:\s|$)/u.test(value)) return "roster validation";
      if (/^(?:\S*\/)?verify_export\.py(?:\s|$)/u.test(value)) return "saved-file checks";
      return span;
    })
    .replace(plainWorkspaceFile, filename)
    .replace(
      /(?:^|[ \t]+)(?:under|in|with|via|by) (?:headless )?LibreOffice(?: (?:Calc|Writer))?\b/giu,
      "",
    )
    .replace(
      /^([ \t]*(?:#{1,6} +)?(?:\*{1,2})?)Attached Deliverables[ \t]*\([^\n)]*(?:LibreOffice|readback)[^\n)]*\)((?:\*{1,2})?[ \t]*)$/gimu,
      "$1Files attached$2",
    )
    .replace(/^[ \t]*[-*][ \t]*[.,;:]?[ \t]*(?=\n|$)/gmu, "");
}
