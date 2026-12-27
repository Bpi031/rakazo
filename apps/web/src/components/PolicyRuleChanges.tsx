import { Trans } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";

type RuleVersion = { required: boolean; text: string | null };
export type RuleChange = {
  id: string;
  before: RuleVersion | null;
  after: RuleVersion | null;
};

function Version({ version }: { version: RuleVersion }) {
  return (
    <div className="min-w-0">
      <p className="font-medium">
        {version.required ? <Trans>Required</Trans> : <Trans>Preference</Trans>}
      </p>
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {version.text?.replace(/^Require:\s*/, "") ?? <Trans>See the full rule text below.</Trans>}
      </p>
    </div>
  );
}

export function PolicyRuleChanges({ reason, changes }: { reason: string; changes?: RuleChange[] }) {
  return (
    <div className="min-w-0 space-y-3 text-body [overflow-wrap:anywhere]">
      <ChatMarkdown rosterReply>{reason}</ChatMarkdown>
      {!!changes?.length && (
        <details className="border-t border-border pt-2 text-body-sm">
          <summary className="cursor-pointer font-medium">
            <Trans>Compare rules ({changes.length})</Trans>
          </summary>
          <ul className="max-h-80 divide-y divide-border overflow-auto">
            {changes.map(({ id, before, after }) => (
              <li key={id} className="space-y-2 py-3">
                <p className="font-semibold">
                  {!before ? (
                    <Trans>Added</Trans>
                  ) : !after ? (
                    <Trans>Removed</Trans>
                  ) : (
                    <Trans>Changed</Trans>
                  )}
                  {": "}
                  {id.replaceAll("_", " ")}
                </p>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2">
                  {before && (
                    <>
                      <dt className="text-muted-foreground">
                        <Trans>Before</Trans>
                      </dt>
                      <dd>
                        <Version version={before} />
                      </dd>
                    </>
                  )}
                  {after && (
                    <>
                      <dt className="text-muted-foreground">
                        <Trans>After</Trans>
                      </dt>
                      <dd>
                        <Version version={after} />
                      </dd>
                    </>
                  )}
                </dl>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
