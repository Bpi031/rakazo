import { useEffect } from "react";
import { useLocation, useParams } from "react-router-dom";
import { openDraftFileHandoff } from "../../../lib/composer/draft-file-handoff";
export function useDraftHandoff(
  userId: string | undefined,
  spaceId: string | undefined,
  active: string | undefined,
  attach: Parameters<typeof openDraftFileHandoff>[2],
) {
  const { botId, groupId } = useParams();
  const { state } = useLocation();
  useEffect(() => {
    if (!groupId && userId && spaceId && botId && botId === active)
      openDraftFileHandoff(state, { userId, spaceId, botId }, attach);
  }, [userId, spaceId, botId, active, state, attach, groupId]);
}
