import { Trans, useLingui } from "@lingui/react/macro";
import type { CallRequestRow } from "@rakazo/contracts";
import type { ReactNode } from "react";
import type { groupCallRequests } from "../../lib/call-requests";
import { callRequestGroup } from "../../lib/call-requests";
import { submissionTime } from "./submission-time";
export type ExclusionNotice = { row: CallRequestRow; remaining: number };
function Notice({
  notice,
  renderKind,
}: {
  notice: ExclusionNotice;
  renderKind?: (kind: CallRequestRow["kind"]) => ReactNode;
}) {
  return (
    <p role="status" className="mt-2 text-sm text-muted-foreground">
      {renderKind && (
        <span className="block">
          <time className="me-2 tabular-nums">{notice.row.date}</time>
          {renderKind(notice.row.kind)}
        </span>
      )}
      {notice.remaining === 1 ? (
        <Trans>1 submission remains.</Trans>
      ) : notice.remaining === 0 ? (
        <Trans>No submissions remain.</Trans>
      ) : (
        <Trans>{notice.remaining} submissions remain.</Trans>
      )}{" "}
      <Trans>Your change was not applied.</Trans>
      {notice.remaining > 1 && (
        <>
          {" "}
          <Trans>Review the remaining submissions.</Trans>
        </>
      )}
    </p>
  );
}
export function MonthRequests({
  groups,
  removeButton,
  renderKind,
  notice,
}: {
  groups: ReturnType<typeof groupCallRequests>;
  removeButton: (row: CallRequestRow, text?: boolean) => ReactNode;
  renderKind: (kind: CallRequestRow["kind"]) => ReactNode;
  notice: ExclusionNotice | null;
}) {
  const { i18n } = useLingui();
  if (!groups.length)
    return notice ? (
      <div>
        <p className="text-sm font-medium">
          {notice.row.name}
          {notice.row.corpId && <> ({notice.row.corpId})</>}
        </p>
        <Notice notice={notice} renderKind={renderKind} />
      </div>
    ) : null;
  const sets = groups.map((group) => ({
    ...group,
    sets: group.requests
      .filter(
        (row, index, rows) =>
          rows.findIndex((other) => other.date === row.date && other.kind === row.kind) === index,
      )
      .map((row) => ({ row, requests: callRequestGroup(row, group.requests) })),
  }));
  const shown =
    notice &&
    sets.some((group) =>
      group.sets.some((set) => callRequestGroup(notice.row, set.requests).length > 0),
    );
  return (
    <div className="overflow-x-auto">
      {notice && !shown && (
        <div>
          <p className="text-sm font-medium">
            {notice.row.name}
            {notice.row.corpId && <> ({notice.row.corpId})</>}
          </p>
          <Notice notice={notice} renderKind={renderKind} />
        </div>
      )}
      <table className="w-full text-start text-sm">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th className="py-3 pe-3 text-start font-medium" scope="col">
              <Trans context="doctor name">Name</Trans>
            </th>
            <th className="py-3 pe-3 text-start font-medium" scope="col">
              <Trans>Target date</Trans>
            </th>
            <th className="py-3 pe-3 text-start font-medium" scope="col">
              <Trans>Request category</Trans>
            </th>
            <th scope="col">
              <span className="sr-only">
                <Trans>Actions</Trans>
              </span>
            </th>
          </tr>
        </thead>
        {sets.map(({ key, sets }) => (
          <tbody key={key} className="border-t border-border">
            {sets.map(({ row, requests }, index) => {
              const same = notice && callRequestGroup(notice.row, requests).length > 0;
              const time = submissionTime(requests, i18n.locale);
              return (
                <tr key={row.date + row.kind}>
                  {index === 0 && (
                    <th
                      scope="rowgroup"
                      rowSpan={sets.length}
                      className="break-words py-3 pe-3 text-start align-top font-medium"
                    >
                      {row.name}
                      <span className="block text-xs font-normal text-muted-foreground">
                        {row.corpId}
                      </span>
                    </th>
                  )}
                  <td className="whitespace-nowrap py-3 pe-3 align-top tabular-nums">{row.date}</td>
                  <td className="py-3 pe-3 align-top">
                    {requests.length > 1 ? (
                      <details className="duty-duplicate" id={`duty-group-${requests[0]!.id}`}>
                        <summary className="cursor-pointer font-medium">
                          {renderKind(row.kind)}
                          <span className="ms-2 text-sm font-normal text-muted-foreground">
                            <Trans>{requests.length} submissions</Trans>
                          </span>
                        </summary>
                        <ol className="mt-3 space-y-2">
                          {requests.map((item, i) => (
                            <li
                              key={item.id}
                              className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3"
                            >
                              <span className="text-muted-foreground">{i + 1}.</span>
                              <time dateTime={item.submittedAt} title={item.submittedAt}>
                                {time.format(new Date(item.submittedAt))}
                              </time>
                              {removeButton(item, true)}
                            </li>
                          ))}
                        </ol>
                      </details>
                    ) : (
                      renderKind(row.kind)
                    )}
                    {row.submittedName && (
                      <p className="text-xs text-muted-foreground">
                        <Trans>Submitted as {row.submittedName}</Trans>
                      </p>
                    )}
                    {row.legacy?.shift && (
                      <p className="text-muted-foreground">{row.legacy.shift}</p>
                    )}
                    {row.legacy?.text && <p className="text-muted-foreground">{row.legacy.text}</p>}
                    {same && <Notice notice={notice!} />}
                  </td>
                  <td className="py-1.5 align-top">{requests.length === 1 && removeButton(row)}</td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}
