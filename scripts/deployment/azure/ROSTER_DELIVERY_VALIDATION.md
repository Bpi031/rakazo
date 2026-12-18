# Roster revision and delivery

A roster revision edited an earlier solution directly. Excel/Word readback passed,
but independent validation found seven violations of the unchanged weekend
duty rule. Calling that validation with `|| true` did not make the roster
valid. A model-reported result or a file hash cannot replace the host check.

## Controlled delivery

- Generated files from roster workspaces must use the managed roster delivery
  path. Ordinary workspace attachments and file handoffs (including group
  posts) are blocked in those workspaces, regardless of filename, format,
  runtime or user-intent classification. Normal bots retain ordinary
  attachments. A bot sharing a qualified roster computer remains restricted.
- A pre-existing owned job follows its existing review, lease, validation,
  readback, branch and transaction checks. Lack of evidence never falls back
  to an ordinary attachment. The gate does not revoke old attachments or
  claim to control all paths outside these Rakazo tools.
- A prospective rerun, header-only change, and availability adjustment are
  separate operations. Reuse approved policy only when it applies to the
  request. A branch-scoped earlier manager message can provide context, not
  approval. Report uncertainty and an unavailable delivery path accurately.

## Private manual candidate and repair

`runtime/roster_adjustment.py` is an offline authoring helper. It accepts a
previous native assignment list and a JSON change with exact `month`, `add`
and `remove` keys. Each entry has `person`, `date`, and `shift`. It refuses
duplicates, stale changes, noncanonical identifiers, other months and output
overwrites. It does not accept natural language or infer authorization.

- `candidate --previous ... --changes ... --output ...` produces only
  assignment tuples. It is not a solver result. Independently validate it
  against the exact applicable policy before doing any export work.
- `repair-source --policy ... --previous ... --changes ... --output ...`
  pins the requested additions/removals and minimizes symmetric assignment
  difference to the original **after** existing soft tiers. The fixed
  reference size is omitted as a constant. It refuses existing explicit
  objectives and non-Base source, rather than blending business objectives.
  Review the new source, run check and CNL verification, and use a separately
  authorized finite solve. Accept no waived hard rule, inferred permission,
  or minimum claim without the corresponding evidence.
- Availability, exceptions and leave still must be reflected in the
  authoritative policy or its inputs. This helper never changes them.
  Candidate and repair results stay private unless the independent verifier
  and saved-artifact checks succeed.

## Effective release gate

Before deploying the block to a tenant, exercise a positive delivery of each
required format via the installed, qualified path for that tenant. **Direct
manual and formatting-only delivery still need a host-owned interactive
receipt path.** Do not deploy a configuration that would remove the tenant's
only working download path. The follow-up should bind the exact manager
request and permitted delta to the current policy and input snapshot, validate
a frozen candidate and independently decode the final Office bytes. Verify
again at commit against the live branch, review and file bytes. This work does
not grant a new solve or publish permission.

Local regression:

```sh
python3 -B -m unittest discover -s scripts/deployment/azure/runtime -p test_roster_adjustment.py
ROST_TEST_REPAIR_SOLVE=1 python3 -B -m unittest discover -s scripts/deployment/azure/runtime -p test_roster_adjustment.py
pnpm exec vitest run packages/adapters/src/runs/tools/run-tools-files.test.ts packages/adapters/src/runs/tools/run-tools-messaging.test.ts packages/adapters/src/policy
```

The optional Python solve is a tiny synthetic case, using the configured
Rost backend without fallback. No customer data, API key, or live agent
session is needed.
