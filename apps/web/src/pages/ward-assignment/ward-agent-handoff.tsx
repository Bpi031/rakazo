import { Trans, useLingui } from "@lingui/react/macro";
import { attachmentMaxBytes, attachmentSizeLabel } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  Field,
  FieldLabel,
  OptionSelect,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useNavigate } from "react-router-dom";
import { stageDraftFileHandoff } from "../../lib/composer/draft-file-handoff";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function WardAgentHandoff({
  files,
  onClose,
  beforeOpen,
}: {
  files: readonly File[];
  onClose: () => void;
  beforeOpen?: () => Promise<readonly File[]>;
}) {
  const { t, i18n } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions());
  const bots = useQuery(queries.bots.list.queryOptions());
  const [botId, setBotId] = useState<string | null>(null);
  const id = useId();
  const currentBots = (bots.data ?? []).filter(
    (bot) => bot.spaceId === me.data?.spaceId && !bot.archivedAt,
  );
  const selectedBot = currentBots.find((bot) => bot.id === botId);
  const maxBytes = attachmentMaxBytes(me.data);
  const tooLarge = Boolean(me.data && files.some((file) => file.size > maxBytes));
  const accessible = me.isSuccess && bots.isSuccess;
  const options = currentBots
    .toSorted((left, right) => left.name.localeCompare(right.name, i18n.locale))
    .map((bot) => ({ value: bot.id, label: bot.name }));

  const open = useSave({
    rememberInput: false,
    save: async () => {
      if (!selectedBot || !me.data || !accessible || tooLarge)
        throw new Error(t`Choose an accessible Agent.`);
      const currentFiles = beforeOpen ? await beforeOpen() : files;
      return { currentFiles, bot: selectedBot, user: me.data };
    },
    onSaved: ({ currentFiles, bot, user }) => {
      const state = stageDraftFileHandoff(currentFiles, {
        botId: bot.id,
        spaceId: user.spaceId,
        userId: user.userId,
      });
      navigate(`/app/${encodeURIComponent(bot.id)}`, { state });
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogTitle>
          <Trans>Open in Agent chat</Trans>
        </DialogTitle>
        <DialogDescription className="break-words">
          {files.map((file) => file.name).join(", ")}
        </DialogDescription>
        <Field>
          <FieldLabel htmlFor={id}>
            <Trans>Agent</Trans>
          </FieldLabel>
          <OptionSelect
            id={id}
            value={selectedBot?.id ?? null}
            options={options}
            onValueChange={setBotId}
            disabled={open.pending || !accessible || !options.length || tooLarge}
          />
        </Field>
        {tooLarge ? (
          <p className="text-body-sm text-destructive" role="alert">
            <Trans>The attachment limit is {attachmentSizeLabel(maxBytes)}.</Trans>
          </p>
        ) : me.isError || bots.isError ? (
          <div className="flex flex-wrap items-center gap-2" role="alert">
            <p className="text-body-sm text-destructive">{t`Could not load Agents.`}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (me.isError) void me.refetch();
                if (bots.isError) void bots.refetch();
              }}
            >
              <Trans>Retry</Trans>
            </Button>
          </div>
        ) : !accessible ? (
          <p className="text-body-sm text-muted-foreground" role="status">
            <Trans>Loading Agents…</Trans>
          </p>
        ) : !options.length ? (
          <p className="text-body-sm text-muted-foreground">
            <Trans>No Agents in this workspace.</Trans>
          </p>
        ) : null}
        {open.error && (
          <p className="text-body-sm text-destructive" role="alert">
            {open.error.message}
          </p>
        )}
        <DialogFooter>
          <Button
            onClick={() => open.run()}
            disabled={open.pending || !accessible || !selectedBot || tooLarge}
          >
            <Trans>Add to draft</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
