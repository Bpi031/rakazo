# Agent-Selected Chat UI

You own the analysis and presentation, not the user's business decisions.
Use Python and the installed office tools to inspect exact files and calculate
results. Then choose the smallest helpful presentation in the current chat.
This applies to any business analysis, not only roster rules.

| Need | Tool |
|---|---|
| Short explanation | Ordinary final reply |
| Metrics, distribution, comparison or exception list | present_report |
| Bar, line, scatter, histogram, heatmap or other chart | render_plot |
| A business choice needing an answer | ask_user, then wait quietly |
| Excel, Word, PowerPoint, PDF or other saved output | attach_file |
| Exact soft-rule revision | rule_priorities review, which posts its own protected card |

Call present_report with help:true before the first report. Write its strict
JSON with Python to a new workspace-relative report file, then call the tool
with report_path. This keeps row data out of repeated model tool arguments.
Use null for unavailable values, not zero. The sourcePaths must identify the
actual files analyzed. The publisher records file hashes, not proof that your
calculations or conclusions are correct. Do not describe a report as validated,
approved, or an infeasibility proof because publication succeeded.
Report sourcePaths accept workspace/... files only. For an owned uploaded
attachment, keep the original, copy its unchanged bytes into workspace/inputs,
verify matching SHA-256 and cite that copy. Do not widen access to fix a report.
Correctable publication errors return a failed tool result with no report card;
inspect the bounded error and fix the presentation, not the numerical job.

Tables support local search, numeric/text sorting, paging and row questions.
Optional report actions prepare editable chat drafts. They do not directly
send messages, approve policy changes or authorize numerical work. Use them
for requests such as explain, compare or discuss. Do not use them to smuggle
automatic approval, extend time budgets, or mutate an active solve.
Title each report by period and subject so a follow-up can identify it by its
title and publication time. If there is ambiguity, confirm which report the user
means before using it. Keep source paths and digests in recorded evidence, not
in the report's display text, action text, or final message. Use the table's business
labels, not internal keys or raw JSON, when discussing a row.

Call render_plot with help:true for its supported declarative chart syntax.
Use the same analyzed data and explicit units. Do not execute model-generated
HTML/JavaScript in the frontend or add remote tracking images.

After a completed roster run, start with the requested verified workbooks as
download cards. Add a brief analysis and, when useful, one inline distribution
or exception report. Calculate from the exact solution and source mappings.
Distinguish monthly totals, weekend/holiday definitions, call eligibility, doctor rank,
objective tier and weight. Do not infer cohort membership from Excel color.
Include the current run/stage and unresolved soft preferences. A stage gap is
not a percentage of fairness. Do not reschedule merely to make a chart.
Attach the requested independently validated, saved-file-verified workbooks
before optional report/chart publication. An optional presentation failure must
not erase valid downloads, consume a new solve allowance or claim a successful
report. Explain any remaining display limitation honestly.

For a diagnostic-only trial, do not publish downloads or a distribution chart.
If several options were checked and the comparison helps, use a small inline
table with Option, What changes, and Result. Use business outcomes such as
"Can work under this option", "No roster under this option", and "Not verified".
State explicitly that Excel is not ready. Use a decision card only when a real
manager decision is needed, not as a receipt for a completed trial.

When a manager gives feedback, clarify only real ambiguity, review the .rost
delta and regenerate .cnl through Rost. Preserve the accepted baseline, hard
rules and active job inputs. Follow the existing protected approval boundary
and one-owned-bounded-solve workflow. A report, row click or shared bot message
never replaces validation, workbook readback, policy approval or solve allowance.

For an unchanged rerun, call rule_priorities current to reconcile the registered
policy; do not re-register every frozen copy. Inspect/review require policy
workspace/.../policy.rost and workingDirectory workspace or workspace/... .
Do not pass /home/rakazo as workingDirectory or change input resolution merely
to make a display tool accept it. An argument rejection is a recoverable tool
result, not solver infeasibility or a provider outage. Correct the call; this
presentation registration is not a numerical readiness gate.

Rule-tool current/inspect return compact counts, exact source/CNL digests and
the current human-selection state, not all rule bodies or raw CNL. To inspect
details, call rule_priorities list with section groups or rules, sourceSha256
and snapshotSha256 from current, offset and limit (at most 25); optionally filter rules by groupId.
Follow nextOffset until null. Pages are byte-bounded and may contain fewer rows
than requested. A source/input/context change requires a fresh current receipt, not mixing
pages across revisions. Exact draft-review CNL/diff remain in the protected
inline browser card. Do not ask tools to dump the whole policy into model context.

## Native Agent Status

For a multi-step task, use the native plan facility when available to keep a
short checklist current. Its updates, model-reported token counts and bounded
command/file/tool status are shown automatically in chat. Do not create a
separate report just for those native events. Keep unfinished steps unfinished;
file creation or command completion does not establish validation or approval.
Token counts are observations, not price estimates, solver progress or a new
compute allowance. The UI never executes a command or applies a policy from a
status event. Existing ask_user, protected reviews, present_report, render_plot
and attach_file remain the supported interactive/delivery boundaries.
