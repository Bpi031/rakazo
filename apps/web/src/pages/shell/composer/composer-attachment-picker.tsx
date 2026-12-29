import { useLingui } from "@lingui/react/macro";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { Contact, Paperclip, Plus } from "lucide-react";
import type { RefObject } from "react";
import { useRef } from "react";
import { attachmentPickerAccept } from "../../../lib/composer/attachment-picker-accept";

const ATTACHMENT_ACCEPT = attachmentPickerAccept(navigator.userAgent);

export function ComposerAttachmentPicker({
  attachButtonRef,
  disabled,
  expanded,
  fileInputRef,
  contactMode,
  onPick,
  onBotPick,
}: {
  attachButtonRef: RefObject<HTMLButtonElement | null>;
  disabled?: boolean;
  expanded: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  contactMode: boolean;
  onPick: (files: FileList | readonly File[] | null) => void;
  onBotPick: (files: FileList) => void;
}) {
  const { t } = useLingui();
  const botFilesRef = useRef<HTMLInputElement>(null);
  const attach = (
    <Button
      ref={attachButtonRef}
      variant="ghost"
      size="icon"
      aria-label={t`Attach file`}
      disabled={disabled}
      onClick={contactMode ? undefined : () => fileInputRef.current?.click()}
      className={`col-start-1 shrink-0 rounded-full border border-border bg-muted text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${
        expanded ? "row-start-2" : ""
      }`}
    >
      <Plus size={16} strokeWidth={2} />
    </Button>
  );
  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={contactMode ? ".xlsx" : ATTACHMENT_ACCEPT}
        className="hidden"
        onChange={(event) => {
          const files = event.target.files;
          onPick(
            contactMode
              ? Array.from(files ?? []).filter((file) => file.name.toLowerCase().endsWith(".xlsx"))
              : files,
          );
        }}
      />
      {contactMode ? (
        <>
          <input
            ref={botFilesRef}
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            onChange={(event) => {
              const files = event.target.files;
              if (files?.length) onBotPick(files);
              event.target.value = "";
            }}
          />
          <DropdownMenu>
            <DropdownMenuTrigger render={attach} disabled={disabled} />
            <DropdownMenuContent align="start" side="top">
              <DropdownMenuItem onClick={() => botFilesRef.current?.click()}>
                <Paperclip />
                {t`Attach files to bot`}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => fileInputRef.current?.click()}>
                <Contact />
                {t`Contact List only`}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : (
        attach
      )}
    </>
  );
}
