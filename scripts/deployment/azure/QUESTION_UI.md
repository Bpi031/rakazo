# Question And Wait Contract

## Interaction

Use the existing `ask_user` tool for one question at a time with two to four
options. The chat renders a numbered radio list, optional explicitly supplied
`(Recommended)` badge, custom-answer field and Continue button. No option is
preselected, including a recommendation. Selecting a radio or typing does not
send an answer. Continue sends the selected stable action ID, or trimmed custom
text, through the existing authenticated, run/message-bound answer operation.
Only a successful explicit submission resumes the run. Success disables the
card while its authoritative answered snapshot arrives. Failure retains the
answer for an explicit retry; concurrent submissions are fenced locally and
the server's existing waiting-state transaction remains authoritative.

Answer later and the close icon only collapse the local panel. Answer question
reopens it. Neither control submits, skips, cancels or approves anything. An
unanswered question remains in the durable conversation across reconnects;
unsubmitted text is a local draft, not a persisted answer.

Questions are sequential, not a batched questionnaire. The next question is
generated only after the current answer. There is no fabricated page count or
navigation to questions the agent has not asked yet. Secret-input, external
effect approval and instruction-update cards retain their separate controls.

## Quiet Waiting

The Codex runtime yields the ask, closes its inference session and does not
dispatch later queued tools from that turn. The run remains `waiting_input`.
This is a durable pause, not a sleeping LLM process or a polling reminder loop.

Upstream's four-hour reminder and 24-hour expiry previously included
`waiting_input`. The fork excludes it from the reconciler query and checks
again when classifying scanned rows; the UI does not mark old answers overdue.
Queued work and screen-takeover expiry retain their original policies.
Historical cancellation messages remain parseable. Users can still explicitly
answer or stop a task; account/workspace deletion is not disabled.

An independent running numerical job is still bounded by its existing compute
allowance. Pausing the conversation never extends or renews a solver budget.

## Approval Boundary

A modeling preference in chat is not an identity-backed policy-owner approval
receipt. A pending question cannot silently choose a relaxation, approve its
own contract, or invoke protected Rost apply. Actual infeasibility must come
from the current bounded diagnostic evidence. Synthetic UI fixtures must be
labelled as tests, not TKO findings or newly approved operational policy.

## Tests

`build.py` includes the offline `question-wait-regression` image gate. It covers
the rendered choice/custom-answer interaction, long quiet waits, local collapse,
submission errors/duplicates, protected cards, durable answer transactions,
thread ownership and reconciler behavior. The Codex protocol suite separately
checks that a tool following an ask is never executed before user input.

Live acceptance uses a separate fictional infeasible policy: at least two
people and at most one per day. Run doctor/check/CNL and one bounded diagnosis,
then show its verified conflict as choices and retain `waiting_input`. Do not
click Continue on the user's behalf or modify TKO. Read-only reload/selection
checks must leave the durable answer unset. A complete approved repair/solve
is a separate gate requiring the exact decision and relevant permissions.

These finite tests are scoped assurance, not a zero-bug or release claim.
