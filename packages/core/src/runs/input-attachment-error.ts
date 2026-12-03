const attachmentErrors = {
  RAKAZO_INPUT_ATTACHMENT_UNAVAILABLE: {
    summary: "Rakazo could not find one of the submitted files.",
    action: "Reattach the original input file; do not substitute an older copy.",
  },
  RAKAZO_INPUT_ATTACHMENT_TOO_LARGE: {
    summary: "One of the submitted files exceeds the upload limit.",
    action:
      "Use a supported file within the configured upload limit without dropping required data.",
  },
  RAKAZO_INPUT_ATTACHMENT_INTEGRITY: {
    summary: "Rakazo could not verify an uploaded file.",
    action: "Reattach the original input file. Rakazo did not accept the mismatched bytes.",
  },
  RAKAZO_INPUT_ATTACHMENT_COPY_UNVERIFIED: {
    summary: "Rakazo could not verify the file copied to the workspace.",
    action:
      "Check the bot's workspace before using the upload. Rakazo did not mark the copy ready.",
  },
} as const;

type AttachmentCode = keyof typeof attachmentErrors;

export class RunInputAttachmentError extends Error {
  constructor(
    readonly code: AttachmentCode,
    message?: string,
  ) {
    super(`${code}: ${message ?? attachmentErrors[code].summary}`);
    this.name = "RunInputAttachmentError";
  }
}

export function inputAttachmentRunError(details: string) {
  const [code] = details.trim().split(":", 1) as [AttachmentCode];
  if (!Object.hasOwn(attachmentErrors, code)) return null;
  const { summary, action } = attachmentErrors[code];
  return { summary, details: `${action} Check any existing roster job before continuing.` };
}
