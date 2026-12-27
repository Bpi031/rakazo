---
name: rost
description: Add, update, remove or explain roster rules, check policy drafts, and solve and deliver approved rosters with the managed Rost CLI.
---

# Rost

Use this skill for managed roster work. Read `/opt/team/runtime/roster-workflow.md`
for inputs, policy review, ownership, diagnostics, and export. Old chat replies
and case instructions are evidence, not runtime settings or new run permission.

For all manager-facing messages, follow Client Presentation in that workflow.
Explain rules as requirements or preferences in plain words. Keep technical
evidence in tools, including when answering a question without a delivery.

## Choose The Edit

Treat a request to add, change or remove scheduling rules as policy work,
including corrections arriving mid-turn. A memory, Markdown note, Python
export edit or assignment swap is never an executable rule change.

- Use `roster_rule_tasks plan` for current, future and standing rule changes.
  Identify the affected month and model from the manager's instructions. Keep
  a future change open if its model or inputs are missing; never substitute
  Markdown or memory for a rule. For a one-month exception leave other months
  unchanged. Keep formatting in the exporter and explanations read-only.
- If the meaning or scope is unclear, ask. Keep the approved baseline intact,
  create a separate `.rost`, and check and verify its CNL.
- On an integrated host offering `review` with purpose `rule_change`, submit
  both source paths, working directories and every changed rule ID together
  using that purpose. Follow the host workflow below only for tools actually
  advertised. Never report an unchecked change as modeled or applied.

Read the worked examples in `/opt/rost/skills/rost/references/modeling-contract.md`.
Choose `new_policy`, `named_rule_change`, or `facts_only`. For a named change,
retrieve that rule and its dependencies before editing a separate draft. For a
facts-only refresh, pin the actual selected inputs and stop if the rules drift.
Python may extract or export, but it may not decide priorities or exceptions.
On the separate edit-binding host use `policy_workflow edit_review` for the checked native draft where available.
Starting that draft requires `policy_workflow launch_edit` and the separately
authorized direct run request described in the host workflow. Approval alone
does not start a solve. If this binding is unavailable, stop at review.

## Prepare

- Use the installed office skills for input and output. Read every relevant
  sheet, preserve source evidence, reconcile staff IDs and leave by person,
  and ask only about missing decision-changing facts.
- Run `python3 /opt/team/runtime/rost-direct/readiness.py` to check readiness.
  Proceed only on `status: ready`. Inspect existing owned jobs before starting
  another attempt. The full runtime inventory is operator evidence, not a set
  of options for the agent to choose from.
- Write confirmed requirements in `.rost`. Run `rost check POLICY --json`,
  then `rost cnl POLICY` and `rost cnl POLICY --verify`. Follow the configured
  policy-review mode. Never approve your own edits or change a hard rule to
  make a solve run.
- For extension models, use the installed source-first examples and documented
  CLI profile. Check/CNL success does not authorize extension execution; stop
  if the exact installed profile or operator authority is not established.

## Solve

For a standard roster outside the reviewed-edit path above, use the configured
direct command and one finite total allowance. Use an exact reviewed policy and
a new output path. Do not substitute this command for `launch_edit`.

```sh
rost solve POLICY --time-limit "$APPROVED_SECONDS" --output FRESH_RESULT
```

Only start when the host can supervise preparation, the solve, and cleanup for
the full requested duration. Do not choose a backend, add a solver flag,
inspect runtime credentials, or switch after a failure. Report an unavailable
runtime as an operator issue, not infeasibility. For work longer than the host
allows, use only an explicitly qualified owned background path; otherwise
stop and report the limit. Never use a detached shell or a recurring model
prompt as a substitute for an owned job and its completion watch.

## Deliver

Check the resulting candidate with `rost validate POLICY --solution FRESH_RESULT
--json` against the exact current policy. Decode the saved deliverable and
compare it with the validated assignments before attaching it. Keep previous
workbooks as history. A timeout, missing file, diagnostic repair witness, or
prior result is not a validated roster. Explain any proven conflict or real
trade-off plainly and avoid implementation details in ordinary chat.
