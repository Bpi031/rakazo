import { newClientId } from "@rakazo/core";

interface HandoffTarget {
  userId: string;
  spaceId: string;
  botId: string;
}

interface DraftFileHandoff extends HandoffTarget {
  token: string;
  files: readonly File[];
}

// Navigation stores only a token. The workbook stays in memory, like other unsent attachments.
let pending: DraftFileHandoff | undefined;

export function stageDraftFileHandoff(
  files: File | readonly File[],
  target: HandoffTarget,
): { draftFileHandoff: string } {
  const token = newClientId();
  pending = { ...target, token, files: files instanceof File ? [files] : files };
  return { draftFileHandoff: token };
}

export function openDraftFileHandoff(
  navigationState: unknown,
  target: HandoffTarget,
  attach: (files: readonly File[], requireAll: boolean) => boolean,
): boolean {
  const draft = pending;
  if (
    !draft ||
    typeof navigationState !== "object" ||
    navigationState === null ||
    !("draftFileHandoff" in navigationState) ||
    navigationState.draftFileHandoff !== draft.token ||
    target.userId !== draft.userId ||
    target.spaceId !== draft.spaceId ||
    target.botId !== draft.botId ||
    !attach(draft.files, true)
  )
    return false;
  if (pending === draft) pending = undefined;
  return true;
}
