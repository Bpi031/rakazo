# Rakazo IT operations with Arcane

Use [Arcane](https://github.com/getarcaneapp/arcane) as the infrastructure dashboard for internal IT operators. Keep it upstream and upgrade it like any other component. It is not the tenant admin, the rollout controller, the workstation for examining a roster, or a training-data store. There is no new custom site.

## Operator responsibilities

| Area | What IT needs to see or do | Where the authority stays |
| --- | --- | --- |
| Department inventory | Department, owner, escalation contact, site URL, host, Docker engine, release and runtime versions, maintenance status, backup age | Inventory and `rakazo-fleet`; one named and scoped environment per department in Arcane. Keep credentials out of descriptions and labels. |
| Onboarding and offboarding | Provision a distinct engine/account, database, volumes, model budget and secrets; verify HTTPS and tenant identity; suspend access; export and dispose only with explicit authorization | Deployment runbook, DNS/reverse proxy and secret store, then Rakazo for invitations and roles. Do not delete data by deleting a container. |
| Infrastructure and incidents | Agent reachability, service health, restarts/OOMs, CPU, RAM, storage usage, container/image/network inventory, audit trail | Arcane dashboard and [Events](https://getarcane.app/docs/docker/activity). Send private alerts with a department code, symptom and runbook link. Keep container logs restricted to incident responders where authorized. |
| App and job health | HTTPS and session readiness, queue lag, provider errors, job started/idle/completed/failed, last heartbeat, delivery/validation status | Rakazo/Rost and HTTPS probes. Alert on stale or unknown status; Docker `running` does not prove the app works or that a solve has stopped. Expose only low-cardinality metrics, not job paths, user text or client details. |
| Capacity, storage and cost | Host and tenant headroom, workspace/published files, backup growth, tokens and cached input by model, estimated cost and spending limits | Arcane for infrastructure utilization; Rakazo for organization/model usage and limits; retain billing details in the relevant tenant. Workspace accounting and quota enforcement are separate from a Docker volume size. |
| Gateway releases and emergency operations | Compare the running and candidate gateway releases, check rollout readiness, identify the last verified release, and follow the relevant incident or deployment runbook. | Arcane reads infrastructure state; [Rakazo CI/CD](../RAKAZO_CICD.md) builds and publishes releases; authorized operators perform promotion or rollback through reviewed CI/CD and [fleet controls](../RAKAZO_FLEET.md). Do not expose generic restart, redeploy, terminal, volume editing, prune, auto-heal or Git Sync for production. |
| Backups and recovery | Last good backup, last successful isolated restore, retention, recovery-time and recovery-point objectives, incident owner | Per-tenant encrypted PostgreSQL, workspace, attachments and checkpoint recovery, tested as a matched set. Arcane volume backups alone are not a Rakazo recovery plan. Keep signing keys, licenses and stable runtime identity in operator-controlled recovery procedures. |
| Security and access | IT identity/MFA, least privilege, account removal, vulnerability ownership, credential rotation, access/change audits | Arcane for infrastructure operations and Rakazo for tenant roles. Separate operations and reviewer roles. Audit actor, scope, action, time and outcome without confidential payloads. |
| Quality and training data | Failure categories, validated examples, human feedback, eligibility, dataset lineage, approval, retention and deletion | Separate review and dataset process in Rakazo, not Docker logs or Arcane. See below. |

## Gateway release view

**Decision:** Show gateway build and rollout status in the IT operations view, but do not build images or trigger production deployments from the manager page. Keep Arcane upstream. Start with its existing container inventory and activity log plus a link to a private, read-only release report. Do not fork Arcane or build another dashboard to get the first version working. Arcane's [image builds](https://getarcane.app/docs/docker/image-builds) can be useful for disposable experiments; they are not the production Rakazo release path.

Show one row per approved department, initially TKO and HOHCS. Department managers still use Rakazo for their own model budgets and roster operations; this view is for IT operators with explicit department access.

| Field | Evidence and display rule |
| --- | --- |
| Running release | Gateway version, abbreviated image digest, compatible worker/Codex revision, last verified deployment and observation time. Read the actual running image; do not infer it from a tag or green container badge. Link to the reviewed deployment record. |
| Candidate build | Rakazo commit, immutable image digest, CI run, build and smoke results, and signature/provenance verification. Distinguish **Build passed** from **Ready to promote**. A synthetic smoke is not live route qualification. |
| Route rollout | Legacy route available; guarded route disabled, isolated pilot, or enabled for new sessions in this department only. Show live route qualification and pilot comparison separately from deployment state. Never infer that old sessions moved or that a second department is approved. |
| Gateway health | Last verified health check, non-completion and timeout counts, and p95 gateway request duration with its time window and sample count. Show **Not measured** for disabled or insufficient telemetry and **Stale** when an observation expires. Missing data is not zero errors or a passing check. |
| Last verified release | Prior image digest, last successful rollback rehearsal, and a link to the runbook. Show **Rollback not verified** when current session pins or state compatibility are unknown. The presence of a prior image does not make rollback safe. |

**Data path:** Rakazo CI/CD produces reviewed release evidence; a scoped operator probe reports the running image; the gateway's private timing tools produce bounded, content-free aggregates. Join them by department, exact image or route revision, and observation window. Publish only those allowlisted fields to the internal report. Do not give the report or Arcane registry write access, deployment credentials, a Docker write socket, signing keys, inference database access, raw logs, prompts, tool payloads, or client files. Use a narrowly scoped read credential only where required; operators can follow links to separately authorized evidence.

**Rollout authority:** Build and test in the Rakazo pipeline using a versioned Rost package as input. Promote the same verified image digest through a protected, department-specific [GitHub Actions environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) or an equivalent audited operator approval. The release must recheck the target, active or unknown work, route and image compatibility, and rollback evidence. Keep legacy readers and session pins intact; do not restart solver computers or touch owned job directories during a gateway-only change. A failed or stale check blocks promotion even if the dashboard still shows a previous green result.

### Delivery order and acceptance

1. **Review the transferred release pipeline.** Rakazo owns the build recipes, signed release checks and rollout CLI. Verify the review branch without deploying. Keep the former Rost branch until the transferred work is reviewed and merged.
2. **Verify the read-only pilot.** Exercise two synthetic departments, stale and mismatched observations, candidate signatures, unverified live gates and rollback evidence. Verify that the report denies anonymous or cross-department reads and has no deploy or restart action.
3. **Observe one approved department.** Match the displayed image to a read-only probe, verify no live workload or credential is touched, and check that disconnecting the monitor degrades to **Unavailable** without affecting Rakazo. Review visibility and freshness before adding a second department. This is dashboard onboarding, not gateway route enablement.
4. **Keep production promotion separate.** Live GW04 qualification and the GW05 opt-in comparison are still separate from the completed offline smoke and rollback rehearsal. Enable a guarded route only for new sessions in one approved department after those gates pass. Review that department before considering another; leave existing sessions on their pinned routes.

## Training and service logs

Keep these streams separate. None of the training workflow is enabled by the pilot.

1. **Operations telemetry:** collect allowlisted fields only, such as a short time bucket, tenant scope, runtime and model version, step category, outcome, latency, token counts and bounded error code. Do not ingest prompts, response text, file names, shell arguments/output, provider payloads or environment variables. Apply explicit retention and access policy; central views should be aggregated.
2. **Training/evaluation examples:** start with synthetic cases. For any real example, use a deliberate submission rather than scraping chats, stdout or native session logs. Default off per department. Document authorized purpose, allowed recipients and required permission/consent before intake. Manager approval alone does not authorize reuse of personal data about staff, patients or clients. See the Hong Kong PCPD's [AI personal data protection framework](https://www.pcpd.org.hk/english/resources_centre/publications/files/ai_protection_framework.pdf#page=35).
3. **Minimize before review:** retain only a rewritten task, the reviewed correction or final answer, bounded tool/status labels, and verification outcomes. Do not export uploads, real rosters, addresses, leave details, account identifiers, secrets, raw tool I/O or hidden reasoning. Check for indirect identifiers and confidential combinations. Substitution of names alone is not anonymization. Reject ambiguous cases.
4. **Release only a reviewed dataset:** isolated tenant-owned staging, encryption, reviewer access with audit, expiry and deletion, then an explicit dataset owner and an approved destination. Keep linkage for withdrawal/deletion under restricted access when applicable; confirm removal propagation or the limits after training before release. No automatic vendor upload or pooling across organizations. Keep an evaluation set separate from training and check meaningful outcomes, such as a validated schedule and workbook readback, not just polished assistant text.

## Local pilot

The supplied [Compose file](compose.yaml) is a manager-only pilot on `localhost:3552` with a private data volume and no Docker socket or host bind mounts. It registers no agents, enables no training collection, and is not part of the Rakazo application Compose stack. Use a local Docker context. The manager image is pinned to the published v3.2.1 multi-platform digest; verify its [upstream signature](https://getarcane.app/docs/security/verify-artifacts) before use on a shared host. Use a new key kept outside Git, and reuse that key with the same data volume.

From this directory, with `ARCANE_ENCRYPTION_KEY` supplied by your local secret store (at least 32 characters):

```sh
docker compose config --quiet
docker compose up -d --wait
curl --fail --silent --show-error http://localhost:3552/api/health
```

For first sign-in, use `arcane`. Arcane writes a random bootstrap password to `/app/data/initial-admin-password` in the container and requires a new one at sign-in. Retrieve it directly in a private terminal with `docker compose cp arcane:/app/data/initial-admin-password - | tar -xOf -`; don't paste it into chat or a ticket. `docker compose down` stops the pilot and keeps its data.

For the Mac pilot using the `colima-arcane-pilot` context, run this from the same directory to retrieve the first-sign-in password privately:

```sh
docker-compose --context colima-arcane-pilot \
  --env-file "$HOME/.config/rakazo-arcane-pilot/environment" \
  cp arcane:/app/data/initial-admin-password - | tar -xOf -
```

In that command, replace `cp arcane:/app/data/initial-admin-password - | tar -xOf -` with `down` to stop only Arcane, or with `up -d --wait --pull never` to start the already-downloaded image again. The private environment file is outside Git. `colima stop arcane-pilot` stops the pilot VM without removing its data.

### Read-only gateway reports

The pilot serves reports **alongside Arcane**, not through its API. Keep the
Arcane engines unenrolled. [Caddyfile.pilot](Caddyfile.pilot) is loopback only
and defines separate synthetic `oak` and `pine` accounts. It serves exactly one
report per account, via GET or HEAD, with no directory listing, admin endpoint,
or write API. It does not serve the observations or signed manifests. This
local HTTP fixture is not suitable for a shared host or employee access.

The renderer accepts only `rakazo/arcane-gateway-observation/v1`. See the
[synthetic fixture](../../../../tools/test_arcane_gateway_report.py) for the
complete schema. Supply `running: null` when the image/health probe is unavailable,
`metrics: null` when aggregates are unavailable, and `rollback: null` when no
rehearsal was verified. Use exact digests (including the `sha256:` prefix), UTC
timestamps, and observations written by a trusted operator under a private
directory. Do not store input, keys or manifests under the report root.

```sh
mkdir -p -m 700 "$ARCANE_REPORT_ROOT/oak" "$ARCANE_REPORT_ROOT/pine"
python3 -IB release_status.py --department oak --observation /private/oak.json \
  --output "$ARCANE_REPORT_ROOT/oak/index.html"
```

Use a canonical absolute report root (no symlinks) and owner-only files. Pass
`--candidate /private/release.json --public-key /private/release-ed25519.pub.pem`
to show verified build evidence; the detached signature must be beside the
manifest. Supply two different Caddy password hashes as
`ARCANE_REPORT_OAK_HASH` and `ARCANE_REPORT_PINE_HASH` in a private environment,
then run `caddy run --config Caddyfile.pilot --adapter caddyfile`. Visit
`http://127.0.0.1:3553/oak` or `/pine` using that synthetic account. From the repo
root, `python3 -B -m unittest tools.test_arcane_gateway_report` tests this
contract; set `ROST_TEST_CADDY` and `ROST_TEST_CADDY_SHA256` to a locally verified
Caddy binary to include the HTTP smoke.

Health and rollout observations expire after 15 minutes, even on an open page.
The report distinguishes missing or insufficient metrics from a healthy zero
and signed build evidence from rollout readiness. Historical digests and
observation times are retained as context. There is no rollout authorization,
automatic collector, production identity integration, or training intake in
this pilot.

## Before connecting a production department

1. Run a two-environment test with disposable rootless Docker engines and synthetic workloads. Verify that jobs, metrics and event lists identify the correct environment and that dropping an agent marks its status unavailable. Do not import or enroll either live department as a test.
2. Put the shared manager on a private network behind TLS, with IT SSO/MFA. Use separately enrolled [remote agents](https://getarcane.app/docs/remote/agents) with [mTLS](https://getarcane.app/docs/security/edge-mtls) and individual revocation. Test a server-side allowlist for the minimum Docker reads on each engine. Block write APIs, shell, raw inspect/config carrying secrets, files and logs for the monitoring path. A socket bind mounted read-only is not an API read-only boundary; Arcane's example [socket proxy](https://getarcane.app/docs/security/socket-proxy) also permits writes. If required visibility needs broader access, leave the engine unconnected and export metrics instead.
3. Scope custom [roles](https://getarcane.app/docs/access/roles), verify no additional inherited permissions, and test denial through the API as well as the UI. A proposed monitor role starts with agent-scoped environment status, container list, and system metrics; add endpoints only after verifying returned fields. Tests must show no other tenant's data, no logs/exec or secret inspection for monitoring roles, and no direct production write even from a compromised dashboard credential. Keep audit/log and notification destinations internal.
4. Prove backup/restore and controlled upgrade separately. For onboarding, verify exact site/tenant and health without touching an active solve. Connect one department at a time, observe only, and prove turning off its agent leaves application traffic untouched. Training stays off until separately authorized and tested.
