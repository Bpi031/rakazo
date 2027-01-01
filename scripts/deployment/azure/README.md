# Azure Staging: Rakazo, Codex CLI And Rost–Gurobi

This is a **private staging deployment**, not an enterprise multi-tenant release.
Team administration and role-separated images are now implemented; the actual
VM, provider, license and adversarial isolation gates remain separate.
See [team deployment](../../../dev_docs/rost_azure_deployment_20261017/09_TEAM_DEPLOYMENT.md).
Codex CLI is the agent process, not Pi with a Codex model.
The container starts with tools and an empty home, without TKO/client files,
reverse-analysis documents, provider master keys or a Gurobi license.

## Implemented Boundary

### Private Agent Workbench

The private chat header opens Goals, Scenarios, Changes, Skills, Helpers and
Checks. `ROST_CODEX_WORKBENCH=1` enables the protected server-side tools. Goals
persist in Rakazo, not hidden native checkpoints. A scenario is a separate,
bounded text-analysis discussion, without copied files, tools, approvals or
solver allowance. Helpers make actual same-model gateway calls with a maximum
of three reservations per agent turn, two concurrent analyses and twenty per
bot per day. Unknown token counts stay unknown; gateway user/model budgets apply.

Changes require source SHA-256, exact digest, explicit browser confirmation and
current password. Saving creates a new sibling draft, never overwrites a source
or changes an active solve. Typed question forms remain paused until the owner
answers; silence and Answer later grant no permission. Text steering targets the
current agent turn. Late/unacknowledged input returns to the normal next-turn
queue instead of being discarded. It does not restart or retune a solver.

Only root-owned installed skills are selectable. A selection is consumed once
at the next agent turn and its content hash is rechecked. Lifecycle checks are
fixed host policy guards and bounded receipts, not user-editable shell hooks.

Infeasibility strategy belongs in a selected skill or explicit case request.
Keep client rules and approvals in the private workspace, not in shared skills.
Rakazo reports terminal status and reads owned conflict evidence, but its job
watch does not initiate diagnosis or post repair choices. Existing review and
receipt checks remain in force.

For `roster-infeasibility-strategy`, add the reviewed instruction-only
[shared skill](../../../skills/roster-infeasibility-strategy/SKILL.md) using
the existing [Skills library](https://rakazo.com/docs/skills/) where available,
or have the bot read the approved skill from its private workspace. Select
it for the relevant case. No custom image build flag or Codex launcher change
is required. Adding a skill grants no policy or compute authority.

Vision is opt-in per operator-qualified route, not inferred from a model name.
Set that route's `input_modalities` to `["text", "image"]` only after qualifying
the upstream endpoint; `configure_models.py` emits `CODEX_MODEL_MODALITIES` for
the application. Default text-only routes fail clearly before starting a Codex
session with images. No fallback provider is used. The native adapter accepts
PNG/JPEG/WebP/GIF without a separate decoded-byte limit. This capability requires
matching provider vision support; existing Flash settings are not changed.

The gateway checks inline PNG, JPEG and WebP for both Responses and Chat
Completions, never remote URLs or provider file IDs. There is no separate
four-image or 1 MB allowance. User uploads, replayed pictures and tool images
share the session's finite transport envelope. Normal upload settings, model
image preparation and upstream provider limits still apply. Responses
forwards validated image blocks unchanged. Chat translates them to
`image_url` blocks. Chat tool-result messages stay text-only;
images from a tool follow the full result batch as labeled untrusted data
and do not count as tool text. Verify both a synthetic upload and a
tool result containing an image on the exact upstream route before enabling vision.
The checked-in Requesty profile keeps its routes text-only by default.
These Chat routes continue to use host-validated completion JSON, not
provider-enforced output schemas, even when images are enabled.

See [workbench implementation and evidence](../../../dev_docs/rost_azure_deployment_20261017/29_CODEX_WORKBENCH_IMPLEMENTATION_20261021.md).

### Workspace Views

The chat header contains a searchable operator-approved model picker; changes
apply to the next turn without restarting a numerical job. The agent chooses
inline reports, charts, questions and file attachments for the task. Python
owns analysis; strict native widgets render its bounded data, not arbitrary
HTML or JavaScript. There is no separate Rule Priorities page. Exact soft-rule
draft reviews appear in chat and retain the protected authenticated boundary.
See [agent-selected UI](../../../dev_docs/rost_azure_deployment_20261017/14_AGENT_SELECTED_CHAT_UI_20261019.md)
and the installed `runtime/agent-ui.md` tool guide.

Usage has member/model/agent/period filters and daily breakdowns. Organization
managers may select another current member; ordinary members are self-only.
Unknown provider cost/cache accounting is displayed as unknown, not priced by
guessing. Storage measures bounded workspace/download metadata, deduplicates
shared computer homes, and separately reports published artifact bytes and quota
status. Partial or unavailable observations are not complete disk measurements.

`TEAM_MESSAGING_ENABLED=1` enables same-organization permissioned bot requests
without enabling account/quota administration. An exact addressed recipient bot
cannot be silently redirected; its owner must accept before it wakes. A message
grants no file access, policy approval, management authority or solve allowance.
`TEAM_MANAGEMENT_ENABLED=1` remains the separate quota-backed deployment mode.
The ext4 manager staging deployment does not claim enforced 50 GB quotas.

Compatible motion/detail-panel patterns are adapted from MIT-licensed
[CopilotKit/OpenBot](https://github.com/CopilotKit/OpenBot), pinned at
`12c3a69406b2ca32bcb117c0329c9c6d9359565d`; its notice is included in the image
source. The screenshot app at [openbot.run](https://openbot.run) is a different,
noncommercial-licensed product; its restricted code and branding are not included.
See the [implementation and evidence log](../../../dev_docs/rost_azure_deployment_20261017/12_OPENBOT_WORKSPACE_20261019.md).

### Office Attachments

The fork permits file upload, agent attachment and authenticated download for
Word (`doc`, `docx`, `docm`, `dot`, `dotx`, `dotm`), Excel (`xls`, `xlsx`,
`xlsm`, `xlsb`, `xlt`, `xltx`, `xltm`), PowerPoint (`ppt`, `pptx`, `pptm`,
`pot`, `potx`, `potm`, `pps`, `ppsx`, `ppsm`), PDF, RTF, CSV/TSV, and
OpenDocument text/spreadsheet/presentation files and templates
(`odt`, `ott`, `ods`, `ots`, `odp`, `otp`). Existing text, image and ZIP
attachments remain supported. This is a finite document-format allowlist,
not permission for executable add-ins or arbitrary binary uploads.

Office files are opaque downloads, not executable or inline HTML previews.
Macro-enabled formats retain their bytes without executing VBA. Allowlisting
does not certify document safety or provide a full document parser. Existing
size limits and user/space authorization still apply. Legacy template aliases
share their original registered MIME type; workspace materialization uses its
canonical extension. Build-time office-delivery regressions cover MIME mapping,
generic ZIP/binary picker reports, exact stored bytes and file message blocks.

Format references: [Microsoft Office file formats](https://learn.microsoft.com/en-us/office/compatibility/office-file-format-reference)
and the [IANA media-type registry](https://www.iana.org/assignments/media-types).

## Service Layout

One Azure VM runs one Docker Engine. The control-plane services and private
computers are sibling containers, not nested Docker engines:

```text
Azure Ubuntu AMD64 VM
  Docker Engine
    Rakazo web / API / worker
    PostgreSQL
    trusted supervisor
    protected inference relay
    manager private bot computer: Codex + Rost + Gurobi + office/browser
    member private bot computer: Codex + Python/office/browser (NO solver/license)
  root-owned host quota broker -> dedicated XFS prjquota data filesystem
```

Users sign in to Rakazo; a user is not a container. Dedicated bots each have a
private computer. In this managed deployment, Team bots of the same user in the
same space can use one Team computer. Their checkpoint histories and restores
still apply only to the selected bot's directory, not to its peers or shared
files. The storage quota is separate and defaults to 50,000,000,000 bytes across
a member's homes and artifacts in the organization.

Use the upstream settings in the private Compose environment:

| Setting | Default | Effect |
| --- | --- | --- |
| `COMPUTER_DEFAULT_MODE` | `team` | Applies to newly created bots unless the user explicitly selects a mode. |
| `SANDBOX_MAX_COMPUTERS_PER_USER` | `0` (no cap) | Caps computer records that back live bots for each user. |
| `SANDBOX_MAX_COMPUTERS_PER_SPACE` | `0` (no cap) | Caps provisioned Docker computers per space. |
| `SANDBOX_COMMAND_TIMEOUT_MS` | `0` | Managed Docker shells have no fixed duration. Set a positive limit in milliseconds (up to 3600000) to restore a deadline. Upgrade the supervisor before API and worker. |

The supervisor keeps quiet command streams open with a blank line every 15 seconds.
These lines are not command output or evidence of progress. Connected shells need
`/usr/bin/python3` in the computer. Stop or a lost connection terminates the
foreground process group. Independent job budgets and internal probe deadlines still apply.

`configure.py` exposes the first three settings as `--computer-default-mode`,
`--max-computers-per-user`, and `--max-computers-per-space`. Count computers,
not bots: several Team bots can use one Team computer. Default and quota
changes do not migrate existing bots. Leave pinned solver computers Dedicated,
and keep Compose projects, storage and provider configuration separate between
organizations.

Hospital Workflows is opt-in per deployment. For a new deployment use
`configure.py --hospital-workflows`. For an existing one, set
`HOSPITAL_WORKFLOWS_ENABLED=true` in that project's Compose `.env` and use
the updated shared API/worker environment. Remove any API-only override.
After draining existing work, roll out both services together and verify
the flag in both containers. Leave it off in other projects. A space admin
must still install the app; only authorized private chats get contact tools.
On a synthetic stack, pass `--hospital-workflows` to `smoke_control_plane.py`
for the enabled profile. Without it, the smoke expects the app to be off.
Both profiles check each running API and worker replica, not just the Compose file.

The Gurobi license stays on the VM and is mounted read-only into manager
computers only. Members cannot request a solver role, image or license mount.
Adding a slot does not authorize an additional solver computer. Verify the
license for each exact runtime identity with the operator before enabling it.

```text
Browser (SSH tunnel) -> Rakazo web/API -> durable run/ask events
                                      -> worker
                                         -> authenticated supervisor
                                            -> private computer
                                               Codex app-server (stdio)
                                               Rost CLI -> local Gurobi
                                               Python/LibreOffice/browser
Codex inference -> short-lived scoped capability -> protected relay -> Foundry
```

Only the supervisor mounts the Docker socket. Model master keys remain in the
relay. The protected stdio bridge checks the computer, bot, space, user and run;
there is no public Codex websocket. Tool calls use Rakazo's dispatcher and durable
`ask_user` events. A user answer is **not** policy-owner approval. Rost's separate
approval receipt boundary, exact source checks and independent validation remain
mandatory. No automatic relaxation, tolerance changes or provider fallback.

### Explicit OpenRouter Route

The protected relay also accepts operator-owned `rost/inference-routes/v2`
registries. This is an explicit provider/privacy-boundary change, not an Azure
fallback. Keep Codex on Responses; do not replace its protocol with a Chat
Completions example. Authorize client-data processing by the new provider before
enabling a route. A fresh disabled configuration can be prepared with:

```sh
python3 scripts/deployment/azure/configure.py \
  --out /srv/rost-new-deployment \
  --provider openrouter --inference-base-url https://openrouter.ai/api/v1 \
  --deployment DeepSeek-V4.1-Flash \
  --upstream-model deepseek/deepseek-v4.1-flash-1017 \
  --reasoning-effort medium \
  --credential-file /private/operator/openrouter-key \
  --license /srv/licenses/gurobi.lic --admin-email manager@example.com \
  --postgres-image 'postgres@sha256:REPLACE_WITH_ACTUAL_64_HEX_DIGEST'
```

Use a real reviewed digest. `--deployment` is the safe local capability alias;
only the relay maps it to the exact upstream slug. For compatibility, this
configuration helper uses the existing gateway-only `foundry_key` secret filename
even for OpenRouter; it is not an Azure fallback. An existing deployment may
instead mount a separately named `openrouter_key` in the relay. Neither key is
passed to Codex, the bot computer, API or worker.

The relay permits only `https://openrouter.ai/api/v1` with Bearer authentication,
pins the model and reasoning effort and denies model-supplied routing overrides.
Endpoint failover is off by default. `--endpoint-fallbacks` explicitly permits
OpenRouter to try another endpoint for that same exact model; it never enables
a different model or an Azure/direct-provider API fallback. It forwards Responses history and streamed output
items unchanged, including opaque reasoning items when returned. Azure's legacy
65-second quota pacing must not be carried over without a measured need; existing
finite body, output, concurrency, run and daily request caps apply by default. Test a
tool round trip and an actual read-only Codex/Rakazo turn before client solves.
Do not recreate a machine-licensed computer just to switch inference routes.

### Metering without local usage limits

The inference service defaults to `ROST_INFERENCE_USAGE_MODE=enforced`.
For an installation that should record usage without enforcing local quotas,
set `ROST_INFERENCE_USAGE_MODE: meter_only` in **only** the inference service
environment. Deploy the updated usage panel first. This is an operator setting,
not a model, client or user preference. Invalid modes fail startup. Do not use
it with guarded sessions, which require their qualified limits.

This mode removes the gateway's per-run calls, daily Space calls, and daily
per-user/model calls and output quotas. It omits the per-response token cap
unless the client requested one. Provider limits, timeouts, transport size and
concurrency bounds, authentication and roster approvals still apply. This
can increase provider charges. No retry or model change is implied.

The existing ledger still records requests and reported usage. The usage API
returns zero for both limit fields in this mode (a configured quota must be
positive). Unresolved requests retain a reservation for rollback, not an
estimate of actual usage. Restore `enforced` on the same state volume to
reinstate the configured limits, including usage accrued while metering.

### Resource-aware gateway buffers

Set `ROST_INFERENCE_RESOURCE_MODE: adaptive` on the inference service only.
This is independent of usage metering. The default `fixed` profile retains
the previous settings. Adaptive mode requires Linux cgroup v2 with a finite
memory maximum or high watermark. Do not enable it for guarded routes, which
must run with their qualified settings.

Adaptive mode replaces fixed message, image transport, reply, replay, route
and tool count limits with memory-based admission. It uses the smaller finite
cgroup bound, reserves a quarter for overhead, and budgets 16 working bytes
per payload byte. For example, a 512 MiB container can buffer at most 24 MiB
in one document. Concurrent requests, dense JSON, replay, reply growth and
live memory pressure reduce the available space. An oversized document can
return 413; temporary capacity pressure can return 503. Never automatically
repeat a tool action after either response.

Continuation storage reserves 10% free space plus journal headroom. One bot
can use up to 1% of the filesystem and all bots together up to 5%. Records
are never evicted automatically. Keep the same state volume and signing key.
Before reducing memory or rolling back, check that all existing records and
histories fit the target profile; an older binary may reject larger records.
Timeouts, connection and concurrency controls, signed capability checks,
permitted tools and provider-specific limits still apply.

### Endpoint behavior

The 2026-10-18 staging route explicitly enables same-model endpoint failover
after capturing an upstream 503 capacity rejection. Required parameter support
is still enforced; unsupported flags are not silently dropped. The relay
preserves upstream 5xx unavailability as 503 with bounded `Retry-After`, keeps
the charged reservation, and never replays tool or numerical effects itself.
The gateway distinguishes upstream billing, authorization, model availability,
request validation, context limits, timeouts, and transient rate limits.
A documented billing code on HTTP 429 is treated as billing, not a cooldown.
A bounded `Retry-After` on a transient response does not cause an automatic retry.
The managed worker polls `GET /v1/status` with the same signed capability as
the active model request. It sees only the queue, provider-wait, or reply-check
phase and the remaining time on the original deadline. Polling consumes no
model allowance and cannot renew a deadline, retry a model call, or expose
another session's status.
`ROST_INFERENCE_MAX_BODY_BYTES` defaults to 1 MiB of non-media content and can
be set per gateway between 64 KiB and 2 MiB. Only validated inline image data
on vision-enabled routes is excluded. The complete session frame and the
gateway HTTP request must each fit within 32 MiB including base64. Over-limit
wire requests are rejected before reading the body; non-media limits are
checked before provider dispatch. No image data is written to the audit log.

Optional `ROST_INFERENCE_ERROR_DIAGNOSTICS=1` writes capped shape-only
diagnostics to `/state/inference-errors-private.jsonl` (0600). It is off by
default. The gateway never writes raw provider error bodies to that file.
Older deployments may have logged provider text there; keep any existing file
operator-only until it is reviewed under the deployment retention policy.
Local rejections record only the exception type and an allowlisted static reason;
unknown exception details, request bodies and capability tokens are omitted.

References: [Responses reasoning](https://openrouter.ai/docs/api_reference/responses/reasoning),
[Responses tools](https://openrouter.ai/docs/api_reference/responses/tool-calling),
[provider routing](https://openrouter.ai/docs/guides/routing/provider-selection).

### Explicit Requesty Route

Requesty is a separate processor change, not OpenRouter failover. Obtain
authorization for client conversation and workbook data to reach Requesty and
the selected downstream provider before enabling the route. For a fresh,
disabled configuration, use the command above with:

```sh
  --provider requesty --inference-base-url https://router.requesty.ai/v1 \
  --deployment DeepSeek-V4.1-Flash \
  --upstream-model deepinfra/deepseek-v4.1-flash-1017 \
  --reasoning-effort medium \
  --buffered-responses \
  --credential-file /private/operator/requesty-key
```

Keep the other required deployment arguments. The helper retains the historical
gateway-only `foundry_key` filename; an existing installation can instead mount
`requesty_key` only in the relay and set that exact credential path in its route.
Never put a provider key in Codex configuration, bot instructions or Git.

The relay accepts only the exact HTTPS Requesty host/path, Bearer authentication,
and an operator-pinned upstream slug. OpenRouter-specific routing fields and
endpoint failover are not sent to Requesty. An explicitly configured `:flex`
suffix is preserved in the pinned upstream model name; no other suffix is
accepted by this deployment boundary. No other provider/model fallback,
automatic suffix stripping or tool-effect replay is added. Keep the existing local alias, protected
capabilities, finite request limits, private diagnostics and machine-licensed
computer identity. Test synthetic streaming and a complete tool-result round
trip, then an authorized read-only native Codex turn before a numerical job.

Requesty documents Responses-format streaming, flat function tools and
`function_call_output` continuation, with request conversion handled at its
service for non-OpenAI providers. This is not a custom Chat-to-Responses bridge
inside Rost. Provider support still requires live verification for the exact
model. [Requesty Responses API](https://docs.requesty.ai/api-reference/endpoint/responses-create),
[official Requesty CLI/Codex integration](https://github.com/requestyai/cli).

The 2026-10-18 exact-model synthetic checks found native tool streaming ended
with Requesty's in-stream interruption error; text streaming and non-streaming
Responses tools worked. The explicit `--buffered-responses` workaround requests
one non-streaming Responses object, validates its completed status, function
arguments and distinct call identities, then frames that result as SSE for
Codex. It does not convert Chat Completions or retry the model. Missing provider
item IDs receive distinct transport IDs; arguments, call IDs, opaque reasoning
and reported usage remain unchanged. An empty reasoning-item status from a
completed Requesty reply is retained; an unfinished tool item is rejected.
No tool is released from an incomplete
reply. Buffered input is capped at 1 MiB and emitted frames at 8 MiB. This costs
token-by-token streaming latency, not solver allowance. The default remains
unmodified provider streaming unless the operator enables this Requesty-only
option. A provider fix must be requalified before disabling the workaround.

An operator may additionally set `parallel_tool_calls: false` on an explicit
buffered Requesty route, including its managed-model registry entry. The relay
then requests at most one function per response and rejects a batch before
dispatching any tool. This is a strict qualification mode, not a universal
workaround: the current DeepSeek route ignores the upstream parallel-call setting.
It is not enabled on that route. It does not rewrite function history or opaque reasoning,
change models, retry a request, or renew a numerical allowance. Other models keep
their reviewed configuration. This uses the documented
[parallel function-calling control](https://developers.openai.com/api/docs/guides/function-calling).

For a buffered Requesty route whose reasoning exists only in vendor summary
fields, `opaque_reasoning_replay: true` preserves the complete original reasoning
item through Codex's stateless input round trip. The relay puts it in a bounded,
HMAC-authenticated transport envelope carried by `encrypted_content`, then
restores the exact item before forwarding. This envelope is **not encryption**
or approval. It is bound to the private space, user, bot, model alias and exact
upstream route; tampering and cross-owner replay fail closed. A later authorized
turn in that same scope can replay its history, but must still present a fresh
capability and spend its own current inference budget. Item IDs may be omitted
by native stateless replay. No solver or policy authority comes from history.

The 2026-10-21 probes qualified two sequential native tool round trips with this
reasoning envelope, but found a separate upstream parallel-history failure.
Replaying Requesty's own unmodified two-call Responses output with both matching
tool results directly to Requesty returned HTTP 400. The same failure reproduced
through the native CLI. Do not claim general tool-chain qualification from a
single-call smoke test, silently substitute a provider/model, drop tool results,
fabricate reasoning or auto-retry a numerical job to work around this rejection.

The separate, operator-selected `upstream_api: "chat_completions"` option avoids
that Responses conversion on a qualified Requesty route. It requires
`buffered_responses: true`, `opaque_reasoning_replay: true` and text-only input.
The exact model, endpoint authority, private credential, signed capability and
per-user/model budget are unchanged. GPT and other routes remain Responses by
default; there is no automatic protocol/provider fallback. The adapter retains
the complete original assistant message, including reasoning fields and all
parallel tool calls, inside signed replay. Replayed call IDs, names, arguments
and text must match before that original batch and its exact tool results are
forwarded. Missing/duplicate results, unsupported images, structured-output
requests, truncated replies and undeclared functions fail closed before tool
dispatch. Old Responses reasoning is not a compatible Chat session: start a
fresh native session with canonical visible conversation history, not copied
opaque checkpoints. Qualify the installed native wrapper, not only direct API
requests, before enabling this option. See [Requesty Chat Completions](https://docs.requesty.ai/)
and [DeepSeek tool history](https://api-docs.deepseek.com/guides/tool_calls/).

Native tool results over 512 KiB are replaced by a small, explicit
`ROST_TOOL_OUTPUT_TOO_LARGE` notice before the transport's 1 MiB input frame
limit. No partial JSON is presented as a valid structured result. The tool has
already been attempted; the agent must read bounded existing evidence rather
than replaying a write, external effect or numerical job. Full private effect
receipts remain subject to the existing retention and ownership boundaries.

Long numerical jobs use `rost job start`, not a foreground command owned by the
agent turn. Staging disables computer idle suspension. A conservative process
guard is also included; it is liveness evidence, never feasibility evidence.
`GUROBI_THREADS=0` permits Gurobi's automatic selection within actual container
and license resources. The computer defaults to 8 CPU quota / 32 GB RAM; these
are operator ceilings, not claims of maximum scheduling performance.

## Pins And Build Inputs

- Rakazo commit `6191ad23ac2760687bb74ba23da9af9b276fc20e` plus reviewed patch.
- Codex CLI `0.177.3`; selected experimental app-server schemas are retained in
  `protocol/`. Update the computer build, wrapper, and native session protocol
  together. A gateway-only refresh keeps the prior computer and protocol pin.
- The separate, single-user Claude Code adapter was checked locally with
  `2.1.346`. It still uses the operator's `PATH`; it is not installed in the
  shared images. To rerun the offline wire test, set `RAKAZO_TEST_CLAUDE` to the
  exact local executable and run `pnpm exec vitest run provider.native.test.ts`.
- Gurobi `13.0.3`; the wheel's native core must hash-match the provided AMD64
  installer. The bundled wheel demo license is removed, not used as a fallback.
- Exact Rust lockfiles and Linux AMD64 Python wheel hashes are retained.
- Build records resolve base image tags to repository digests before use. A new
  build can resolve newer system packages; this is not a bit-reproducibility claim.
- `prepare.py` admits committed Rost sources and pinned public Rakazo sources
  only. It excludes `client/`, `outputs/`, reverse dossiers and arbitrary `.env`
  files. Build contexts contain proprietary Gurobi binaries: keep them private.

## Local Regression

From the Rakazo repository root:

```sh
python3 -m unittest tools.test_azure_deployment tools.test_team_deployment tools.test_rakazo_fleet -v
python3 -m unittest discover -s tools -p 'test_gateway*.py' -v
node --test scripts/deployment/azure/test_codex.mjs
node --test scripts/deployment/azure/test_shell_output.mjs
python3 tools/run_azure_local_checks.py --out target/azure-checks \
  --codex "$(command -v codex)" --rost-source /operator/rost
```

Python regression prerequisites are the repository's test dependencies, including
`jsonschema` and `psutil`. These tests are offline. They do not provision Azure,
invoke an LLM, consume a solver license or qualify the actual Linux images.

Shell stdout/stderr are a text preview surface. After secret redaction and
partial-secret withholding, NUL-containing or non-scalar UTF-16 output is shown
as an explicitly labelled JSON-escaped preview. Normal Unicode text is unchanged.
This prevents PostgreSQL JSONB rejection without silently deleting bytes or
altering exit status. It does not make shell output a binary file decoder;
workbook files still use byte-safe reads and the independent saved-file checks.
The consolidated runner can additionally use `--licensed-rost /absolute/path/rost`
for the explicit tiny existing host-license smoke. Its Codex turn tests contact a
deterministic loopback-only Responses stub, not OpenAI/Foundry. Both text and actual
namespaced `ask_user` dispatch are exercised. Host success is not container success.

For the installed local Colima builder, use its isolated profile, not an unrelated
Docker daemon. It has no host-directory mounts or SSH-agent forwarding:

```sh
export DOCKER_HOST="unix://$HOME/.colima/rost-azure/docker.sock"
export DOCKER_CONFIG="$PWD/target/azure-docker-config"
python3 scripts/deployment/azure/build.py --context target/YOUR_FROZEN_CONTEXT \
  --out target/YOUR_NEW_IMAGE_EVIDENCE --jobs 2
```

The AMD64 build on Apple ARM is emulated and cannot qualify solver performance.
The helper stops before starting another stage when host free space is below
5 GiB; it never prunes unrelated caches, images or user files. Rust build caches
are keyed to source/native revisions, Rust base and exact lockfile digests, and
only final binaries are copied out of the build cache into an image layer.

For a **private gateway rebuild rehearsal**, a retained composition-preview
context can supply the originally verified Rost package, office sources,
installer files and locks. Review the prior successful unlicensed report and
its digest first. Supply the exact integrated Rakazo checkout and commit:

```sh
python3 -IB scripts/deployment/azure/prepare.py \
  --out /private/build/new-gateway-context \
  --refresh-gateway-from /private/build/retained-preview-context \
  --prior-build-report /private/build/retained-evidence/report.json \
  --prior-build-sha256 REVIEWED_REPORT_SHA256 \
  --rakazo-source /private/build/rakazo --rakazo-commit REVIEWED_RAKAZO_COMMIT
```

The refresh rehashes every retained file, exports tracked Rakazo source from
the reviewed commit, and changes only the gateway-related files outside that
source tree. The refreshed build keeps the retained base digests except for
the supervisor's Node image, which follows the new Rakazo Dockerfile pin.
It assigns new image tags. It never reuses the old image report as a pass,
accepts no license, and does not run Docker or deploy. Keep this context
private and run `build.py` on it to generate new build evidence.

## 1. Freeze The Private Context On This Mac

Use the already inspected checkout or clone the pinned public Rakazo revision:

```sh
git clone https://github.com/elie222/rakazo.git target/rakazo-azure
git -C target/rakazo-azure checkout --detach 6191ad23ac2760687bb74ba23da9af9b276fc20e
python3 scripts/deployment/azure/prepare.py \
  --rakazo-source target/rakazo-azure \
  --rost-source /operator/rost \
  --gurobi-archive /Volumes/Untitled/gurobi/gurobi13.0.3_linux64.tar \
  --out target/azure-context
```

Skip clone/checkout if the checkout already exists at that revision. Preparation
exports its pinned commit, not experimental work from its working tree. Use a new
output name each attempt. Admitted Rost source changes must be committed first.
The context manifest detects file additions, removals, links and content drift.
No license is read. Transfer **only** this private context and deployment helpers:

```sh
rsync -a target/azure-context/ azureuser@YOUR_VM:~/rost-context/
rsync -a scripts/deployment/azure/ azureuser@YOUR_VM:~/rost-deploy-tools/
```

Do not transfer the complete development checkout or publish the context/images
to a public registry. Retain the upstream Apache license and Gurobi notices.

## 2. Azure Ubuntu AMD64 VM

If a VM already exists, skip creation. The following commands create **paid**
resources when the operator runs them; none are run by this implementation.
Check the subscription, region, AMD SKU availability, disk cost and license
entitlement first. Select Ubuntu 24.04 x64 and an AMD-based Das-series SKU from
the live catalog; do not use an ARM image.

```sh
az account show
az vm list-skus --location YOUR_REGION --size Standard_D8as_v6 --all --output table
az vm image list --publisher Canonical --offer ubuntu-24_04-lts --all --output table
az group create --name rost-staging --location YOUR_REGION
az vm create --resource-group rost-staging --name rost-staging \
  --image YOUR_VERIFIED_UBUNTU_2404_X64_URN --size YOUR_VERIFIED_AMD_SKU \
  --admin-username azureuser --ssh-key-values ~/.ssh/id_ed25519.pub \
  --os-disk-size-gb 128 --public-ip-sku Standard --nsg rost-staging-nsg --nsg-rule NONE
az network nsg rule create --resource-group rost-staging --nsg-name rost-staging-nsg \
  --name OperatorSSH --priority 1000 --direction Inbound --access Allow --protocol Tcp \
  --source-address-prefixes YOUR_OPERATOR_IP/32 --destination-port-ranges 22
```

Restrict SSH to the operator's IP in the Azure NSG. Do not open 5173, 3100, 7091,
5432, inference or VNC publicly. Use SSH tunneling for initial staging. A public
service needs separately qualified HTTPS, authenticated routing and backups.
Budget memory for the control plane as well as the computer. A 32 GB computer
ceiling is not suitable unchanged for a 32 GB VM; reduce it or select a larger
VM (for example, at least 64 GB for the initial single-computer setup).

## 3. Build On The VM

```sh
sudo bash ~/rost-deploy-tools/install_docker_ubuntu.sh
sudo python3 ~/rost-deploy-tools/build.py \
  --context ~/rost-context --out ~/rost-image-build --jobs 4
sudo cat ~/rost-image-build/report.json
```

This builds Rost–Gurobi, the desktop/Codex computer, Rakazo API/worker/web,
supervisor and inference relay images. It also runs an unlicensed immutable
bundle/version/doctor smoke test. No image is pushed. Build failures remain
failures. Native AMD64 Linux is the intended builder; emulation is not runtime
qualification. Allow space for Rust, pnpm, browser, LibreOffice and image layers.

New build reports record both the Docker launch ID (`id`) and the selected
Linux AMD64 manifest (`platform_id`). The builder checks both when reusing
images. If the release app lacks development tooling, the builder creates a
private test-only derivative and verifies the worker sources against the
release app. This derivative is not exported. Passing an individual smoke
stage does not make a failed or unfinished report eligible for transfer.

### Alternative: Transfer Images Already Built Locally

After the local report actually says `built_unlicensed_smoke_passed`, keep the
Colima Docker environment selected and create a private compressed bundle:

```sh
python3 scripts/deployment/azure/export_images.py \
  --build-report target/YOUR_SUCCESSFUL_IMAGE_EVIDENCE/report.json \
  --out target/azure-image-transfer
rsync -a target/azure-image-transfer/ azureuser@YOUR_VM:~/rost-images/
rsync -a target/YOUR_SUCCESSFUL_IMAGE_EVIDENCE/report.json azureuser@YOUR_VM:~/rost-image-build-report.json
```

On the VM, after installing Docker:

```sh
sha256sum ~/rost-images/images.tar.gz
python3 -c 'import json; from pathlib import Path; print(json.loads((Path.home()/"rost-images/transfer.json").read_text())["sha256"])'
sudo docker load --input ~/rost-images/images.tar.gz
```

Compare the two SHA-256 values before loading. This transfers images, not the VM
license or model secrets. Keep the bundle and registry private and retain its
notices. The existing native license, provider and production gates still apply.

## 4. Provide The License And Run Licensed Smoke

Install your authorized license on the VM, for example
`/srv/rost-license/gurobi.lic`. Do not paste its contents in chat or commit it.
Make it readable to container UID/GID 1000, not other users:

```sh
sudo chown root:1000 /srv/rost-license/gurobi.lic
sudo chmod 0640 /srv/rost-license/gurobi.lic
sudo python3 ~/rost-deploy-tools/vm_smoke.py \
  --license /srv/rost-license/gurobi.lic --out ~/rost-licensed-smoke
sudo cat ~/rost-licensed-smoke/report.json
```

A VM-bound license is not automatically authorized for or compatible with
containers. This script checks **inside both actual images** using tiny bounded
synthetic solves, CNL and independent validation. If it fails, obtain the correct
container entitlement/activation from Gurobi; do not spoof a host ID, change MAC
addresses, mount host machine identity, relax checks or fall back to another solver.

## 5. Configure Foundry And Private UI

Use actual deployment names, not assumed catalog IDs. Confirm the exact model
supports Responses, streaming, custom/function tools and the pinned Codex wire
format. In particular, a model being listed in Foundry does not qualify it for
Codex. DeepSeek is not a fallback for an unsupported Responses route.

```sh
sudo docker pull postgres:16
PG_IMAGE=$(sudo docker image inspect postgres:16 --format '{{index .RepoDigests 0}}')
python3 ~/rost-deploy-tools/configure.py --out ~/rost-staging \
  --foundry-base-url https://YOUR_RESOURCE.openai.azure.com/openai/v1 \
  --deployment YOUR_ACTUAL_OPENAI_DEPLOYMENT \
  --license /srv/rost-license/gurobi.lic --admin-email YOU@example.com \
  --postgres-image "$PG_IMAGE" --credential-file /PRIVATE/FOUNDry-key-file
sudo chown -R 1000:1000 ~/rost-staging/data
sudo chgrp -R 1000 ~/rost-staging/config ~/rost-staging/secrets
sudo chmod 0640 ~/rost-staging/secrets/* ~/rost-staging/config/*
cd ~/rost-staging
sudo docker compose config --quiet
sudo docker compose up -d
sudo docker compose logs --tail=50 api worker supervisor inference
sudo python3 ~/rost-deploy-tools/smoke_control_plane.py \
  --compose compose.yaml --routes config/routes.json \
  --build-report ~/rost-image-build/report.json --out ~/rost-startup-smoke
```

For transferred images, use `~/rost-image-build-report.json` instead. The startup
smoke checks immutable running AMD64 image identities, all six service states,
worker readiness, and web/API/relay HTTP endpoints. It requires inference routes
to remain disabled; it starts neither an agent nor a numerical job.

**Before creating any private computer**, review and apply the pinned Rakazo
host firewall script from the frozen context:

```sh
bash ~/rost-context/rakazo/infra/compose/restrict-computer-egress.sh --print
sudo bash ~/rost-context/rakazo/infra/compose/restrict-computer-egress.sh
```

For an images-only transfer, also transfer this exact public script from the
frozen context and retain its upstream license. `SANDBOX_COMPUTER_EGRESS=restricted`
alone does **not** enforce host/LAN/metadata isolation. The upstream script needs
Linux Docker's iptables backend; nftables-only, rootless and Docker Desktop are
not qualified by it. Confirm actual host, cloud-metadata, IPv4/IPv6 and cross-home
denials while the scoped inference relay remains reachable. No firewall rules
were applied to this Mac by the local image/startup smoke.

`configure.py` never overwrites an existing directory and never enables inference
implicitly. It generates unique auth/encryption/supervisor secrets, administrator
signup allowlisting, no provider transcript logging and disabled inference routes.
The provider key is a file read by the relay only. The computer receives a scoped
30-minute capability, not the key. Request caps are 128/run and 1000/space/day;
these are finite request allowances, **not** precise dollar budgets or billing.
Ambiguous requests keep their reservation; the relay does not retry effects.

After licensed smoke succeeds, explicitly set `enabled: true` for just the model
route you are authorizing in `config/routes.json`, then restart `inference`. This
permits paid model calls when the operator starts the first synthetic chat.
Do not enable both providers before independently checking each one.

For already approved Requesty Gemini 4 Neon and GPT-6.2 Sol routes,
`python3 qualify_model_output.py config/routes.json` prints a
candidate registry for private review. It changes only those two enabled
routes' per-request output limits to 32,768 tokens. Review against the live
registry, validate with the installed gateway, and restart only `inference`
while idle. Do not commit the generated registry. Unrelated routes keep the
8,192-token default; the helper lane stays capped at 1,024 tokens. Per-model
daily budgets and no automatic retry are unchanged, but a larger reservation
can cost more or use up the daily allowance in fewer calls.

The local limit is deliberately below the provider ceilings: [Google's Neon
guide](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-neon)
describes a 65,536-token foreground segment, and the [OpenAI Sol model
card](https://developers.openai.com/api/docs/models/gpt-6.2-sol) lists 128,000
output tokens. These figures include reasoning where applicable; they are not
defaults for the Rakazo gateway.

This output update preserves existing wire formats and signed conversation
history. For a new GPT-6.2 Sol integration, use the [Responses API for native
function calling](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning).
An endpoint migration requires its own tool and continuation tests.

For a dedicated roster bot on a small inference allocation, apply the workspace
profile in `roster-workspace-tools.json` through Rakazo's existing per-bot
`disabledBuiltinTools` settings. Retain files/shell/skills, human questions,
history, attachments and bounded follow-up tools. Do not disable tools globally
or copy this restricted profile onto unrelated bots. No history or policy text
is truncated. Use operator-only `CODEX_REQUEST_METRICS=1` on API/worker for private
request-size/count telemetry, without prompt or secret logging. A service-side
peak-capacity rejection can still occur: Rost now reports a redacted actionable
capacity error rather than blaming numerical solving or hiding the cause.
See [runtime section 7.2](../../../dev_docs/rost_azure_deployment_20261017/01_FOUNDRY_AND_CODEX_RUNTIME.md#72-peak-load-rejection-and-workspace-tool-scope).

On your own machine:

```sh
ssh -N -L 5173:127.0.0.1:5173 azureuser@YOUR_VM
```

Open `http://127.0.0.1:5173`. Register only the allowlisted administrator. The
deployment default uses the protected Foundry route: no model key belongs in
Rakazo's agent home or a user-created model connection. Use a private bot computer,
not a shared team computer, for this stage.

## 6. Required End-To-End Acceptance

The fork's [question and wait contract](QUESTION_UI.md) uses explicit choice
confirmation or custom text. Pending user answers have no reminder/expiry
deadline; hiding a question does not answer it or unblock dependent work.

Use synthetic staff only until all applicable checks pass:

1. Ask the bot to create a two-person one-day `.rost`, run doctor/check/CNL,
   solve, validate, export Excel and independently read the saved workbook back.
2. Insert a deliberate conflicting rule. Confirm a durable choice is shown,
   survives browser reconnect and does not itself authorize a relaxation. No
   production apply is permitted without the external approval receipt service.
3. Start one finite `rost job start` solve. End the agent turn and reconnect;
   verify the same job remains owned, no duplicate solve starts and the bot reads
   compact status rather than dumping logs. Never stop merely because a gap stalls.
4. Confirm the API/worker do not contain model master keys, the agent cannot read
   Docker's socket or another home, and unsupported model/session/tool inputs fail.
5. Record actual image digests, license result, provider/deployment IDs, tool and
   artifact receipts. Do not store secrets or use chat observations as solver proof.

## Outstanding Production Gates

Managed organization owners/managers use **Settings > Admin** for reviewed
member roles, account states and invitations. The deployment owner alone sees
public-registration and email-admission settings. Confirming changes requires
a current password; owner/self lockout is blocked. Registration remains at its
existing value when installing an update. Invitation acceptance still requires
verified email, so configure authorized email delivery for new unverified
members. Account controls do not certify disk quotas or expose private chats.
See `dev_docs/rost_azure_deployment_20261017/27_ACCOUNT_ADMIN_AND_REGISTRATION_20261020.md`.

The following are **not implemented/qualified by these image helpers**:

- Quota enforcement on the actual Azure/Ubuntu filesystem and adversarial
  tenant-isolation acceptance. The host broker and native loopback oracle are
  implemented; unsupported/missing enforcement blocks provisioning.
- Complete multi-user messaging/file-sharing product acceptance. Existing Rakazo
  capabilities are not proof of the requested privacy/approval semantics.
- An authenticated deployed policy-owner approval issuer. Existing Rost protected
  apply remains closed without valid external receipts.
- Protected global/case compute admission for arbitrary local shell commands.
  Container CPU/RAM ceilings and CLI workflow instructions are not an adversarial
  compute-authorization sandbox. Do not expose this stage to untrusted tenants.
- Direct user image-input transport, native Codex checkpoint recovery/compaction,
  multi-agent delegation and automatic model switching. Tool screenshot results
  are supported; oversized frames fail rather than being silently truncated.
- Paid Foundry/Codex end-to-end qualification, licensed Linux/Azure execution,
  long-job crash recovery, restore drills, production TLS/NSG review and load tests.

Do not onboard unrelated clients to this staging stack. A 50 GB upload limit or a
Docker memory cap is not a disk quota. Do not describe the Azure plan A00–A16 as
complete based on unit tests or a successful Docker build.

## Primary References

- [Codex app-server protocol](https://developers.openai.com/codex/app-server/)
- [Rakazo source and operator documentation](https://github.com/elie222/rakazo)
- [Azure Linux VM CLI quickstart](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/quick-create-cli)
- [Azure OpenAI Responses](https://learn.microsoft.com/azure/foundry/openai/how-to/responses)
- [Foundry model Responses compatibility](https://learn.microsoft.com/azure/ai-foundry/foundry-models/how-to/generate-responses?view=foundry-classic)
- [Docker Ubuntu installation](https://docs.docker.com/engine/install/ubuntu/)
- [Gurobi host-ID failures in containers](https://support.gurobi.com/hc/en-us/articles/19259579917969-How-do-I-resolve-the-error-Problem-generating-unique-host-ID-for-this-machine)

No paid Azure commands, live model calls or license activation are performed by
preparation, offline tests or image building. Operator-run smoke commands consume
only the explicit finite local solver allowance.
# Managed Models And Rebuild (2026-10-18)

See [the rebuild inventory and plan](../../../dev_docs/rost_azure_deployment_20261017/08_REPRODUCIBLE_MANAGED_REBUILD_20261018.md)
for the LAN fixes included in the maintained patch/overlay. End users select
only operator-provided models; Models/Memory contain no API-key entry forms,
Voice settings are disabled, and credential API calls are rejected server-side.
Model choices apply to new agent runs, never to an already running solver job.

On the deployment host, keep these files outside images and bot workspaces:

| Location, relative to the deployment directory | Purpose |
| --- | --- |
| `config/managed-models.json` | Reviewed operator labels, exact endpoints/models, enabled flags and secret-file references |
| `config/routes.json` | Validated inference route registry; only the gateway reads provider routing |
| `secrets/requesty_key`, `secrets/openai_key` | Provider keys; never put actual values in CLI arguments, source or images |
| `config/app.env` | Default alias, public labels and truthful processor disclosures, not provider keys |
| `.env` | Enabled aliases and service configuration |
| `compose.models.yaml` | Provider-secret mounts for inference only |

For a **new** deployment, first follow initial configuration below. Then copy
`managed-models.example.json` to `config/managed-models.json`. Both example routes
are disabled: enable only a reviewed route whose authorized secret file exists.
`credential_source` may point to an absolute operator-only file to install a new
key. Existing different keys are never overwritten. GPT 6.1 Sol remains disabled
until its exact route, authorization, key and synthetic Responses/tool smoke pass.
Sending client data to a new processor requires the applicable authorization.

For the reviewed two-model Requesty setup, use
`managed-models.requesty.example.json` instead. It defaults to **GPT 6.1 Sol**
and Medium on both models, using the exact `gpt-6.1-sol` Chat Completions alias,
not Flex. DeepSeek maps requested Medium to High internally. Enable the reviewed
routes and keep their `native_output_schemas: false` settings: this Chat adapter
uses exact-JSON instructions plus host validation, not native structured output.
Qualify full tool-call continuation before production work. Details and provider
references: [effort and resume qualification](../../../dev_docs/rost_azure_deployment_20261017/33_PROVIDER_EFFORT_AND_NATIVE_RESUME_20261021.md).

```sh
python3 deploy-tools/configure_models.py \
  --deployment /srv/rost-rakazo \
  --config /srv/rost-rakazo/config/managed-models.json
python3 deploy-tools/configure_models.py \
  --deployment /srv/rost-rakazo \
  --config /srv/rost-rakazo/config/managed-models.json --apply
```

The helper validates exact HTTPS hosts, default/enabled alias consistency and
keys before writing. It saves private rollback configuration and restarts no
containers. After checking that agent runs are idle, include
`-f compose.models.yaml` along with the base and any existing operator override
when recreating **inference/api/worker**. Never run `down -v` or recreate a
licensed manager computer as a model-setting update. Reconcile old runtime/dist
hotfix mounts with the rebuilt image before removing them. Team-disabled hosts
show a structured unavailable state; this does not enable or qualify quotas.

Rebuild all Linux AMD64 images (no Mac image; no keys/licenses/client data):

```sh
python3 scripts/deployment/azure/build_all.py \
  --gurobi-archive /operator/gurobi13.0.3_linux64.tar \
  --rakazo-source /operator/pinned-rakazo \
  --rost-source /operator/rost \
  --out /operator/builds/rost-managed-new --jobs 4
```

The upstream checkout must be the documented pin. The frozen context and build
report identify the exact current patch, overlay and image IDs. Build/test
failure is not completion; transfer only a `built_unlicensed_smoke_passed`
report. Licensing and provider compatibility on the destination remain separate.

Managed Models also shows the authenticated user's per-model daily calls,
output counted against the cap (settled usage plus outstanding holds), and
reported token usage. Optional `budgets` in
`config/managed-models.json` maps each exact alias to positive finite `calls` and
`output_tokens` caps. These are not dollar, input-token or numerical-solve caps.
The gateway reserves before calling upstream, settles confirmed usage, and
retains holds when usage is unknown. See [inference budget accounting](INFERENCE_BUDGET.md). Changing
bots/models or restarting containers never erases spent allowance. Days reset at
00:00 UTC. Provider usage can remain unavailable and is never displayed as zero.

Saving a bot model applies to its next ordinary agent turn. Its workspace, tools,
history and running numerical jobs are not recreated. An already-started turn
retains its model snapshot; explicitly pinned routines retain their own choice.
There is no automatic provider/model fallback after an error or budget denial.

For selectable reasoning, add a reviewed `reasoning_efforts` list and a
`reasoning_effort` default to each route in `config/managed-models.json`.
`configure_models.py` derives `CODEX_MODEL_REASONING` for API/worker; the chat
header shows only those model-specific levels. Flash's documented levels are
low/high/max (default high), not medium/xhigh/ultra. Sol's example levels require
actual operator/account availability; a disabled route stays hidden. Both the
saved selection and signed gateway scope must match, without silent clamping.
For a custom alias, the pinned session wrapper also sets Codex's reasoning
metadata override and effort from the capability's claimed effort. Decoding that
claim is only a client configuration hint, not authentication: the gateway still
verifies the signature, scope, model, expiry and exact wire effort. This prevents
an unrecognized alias from silently omitting the requested reasoning metadata.

For output size, add `"max_output_tokens": 16384` (example) to a model entry
in `config/managed-models.json` after qualifying that budget on the exact
provider route. This is both the default for that model and the highest value
the gateway accepts from Codex. The gateway accepts a smaller explicit request
and rejects larger requests before contacting the provider. Explicit route
values must be integers from 16 to 32,768. Routes without the setting keep the
legacy `ROST_INFERENCE_MAX_OUTPUT_TOKENS` default (8,192 unless lowered).
Protected helper requests still cap at 1,024. Per-user daily call and token
budgets are unchanged; the ledger reserves the actual requested limit.
Validate and install the registry with the existing `configure_models.py`
workflow. Reasoning effort and context-window settings do not raise this cap.

If an exact provider route rejects JSON-schema response formats, the operator
registry can set `native_output_schemas` to a per-alias boolean map. An explicit
`false` omits only the provider response-format parameter and supplies the exact
receipt schema as instructions. The host still parses and validates completion
receipts, file hashes and evidence; malformed output never records completion.
This changes neither tools nor policy approval and never switches providers.
Read `dev_docs/rost_azure_deployment_20261017/26_RESPONSIVE_REPORTS_AND_MODEL_EFFORT_20261020.md`
for protocol, offline browser coverage and live-provider qualification limits.

### Review a Guarded Responses Candidate

The guarded route remains disabled. Use the existing model operator tool to
print the exact qualification subject and review a receipt without installing
configuration or reading provider keys:

```sh
python3 deploy-tools/configure_models.py --config managed-models.json \
  --guarded-subject MODEL --build-report report.json --build-sha256 APPROVED_BUILD_SHA256
python3 deploy-tools/configure_models.py --config managed-models.json \
  --review-guarded MODEL --build-report report.json --build-sha256 APPROVED_BUILD_SHA256 \
  --route-receipt route-evidence.json --receipt-sha256 APPROVED_RECEIPT_SHA256
```

Review the original evidence through the operator channel before accepting its
digests. Use the same reviewed gateway limit settings used in staging. The
subject binds the complete private route configuration and packaged pair,
including the Codex version and actual worker and gateway source identities.
The tool rejects stale source, unreviewed bytes, missing packaged smoke stages,
and results for another route or capability. Its JSON is a candidate capability
view only; it is not written into Rakazo. Exit status 2 means incomplete
evidence, and no capability view is projected in that case.

The route receipt has schema `rost/gateway-route-qualification/v1`, the
`pairRevision` and `routeProfile` printed above, probe class
`approved-synthetic-live-upstream`, a `results` map, and a per-level `efforts`
map. Only an authorized staging run with synthetic inputs may produce live
evidence. Each capability result is `unverified`, `passed`, or `failed`;
the latter two require an `evidenceSha256` pointing to operator-reviewed
sanitized evidence. Passed `output_limit` and `context_limit` entries also
carry the tested `tokens`. A picked capability requires a passing result for
that specific feature. No prompts, provider bodies, credentials, or client
data belong in these receipts. See
[`qualification.py`](runtime/gateway/qualification.py) for the exact capability
keys; a local fixture or an upstream model catalog is not a live receipt.

Before using the staged worker, the operator can run the
[direct Requesty preflight](../../../tools/gateway_live_route_preflight.py)
from a source checkout. Run GPT 6.2 Sol first with
`--alias azure/gpt-6.2-sol@eastus`, then run Gemini 4 Neon separately with
`--alias vertex/gemini-4-neon`:

```sh
python3 tools/gateway_live_route_preflight.py \
  --config PRIVATE_CANDIDATE_REGISTRY --config-sha256 REVIEWED_CONFIG_SHA256 \
  --build report.json --build-sha256 REVIEWED_BUILD_SHA256 \
  --candidate DISABLED_CANDIDATE_ID --alias azure/gpt-6.2-sol@eastus \
  --approved-staging-key-file /absolute/path/to/operator-approved-test-key
```

For a smoke test without a key, run
`python3 -m unittest discover -s tools -p test_gateway_live_route_preflight.py`.
It simulates both aliases without calling Requesty. The packaged
[proxy smoke](../../../tools/gateway_staging_proxy_smoke.py) checks real
Codex and worker traffic using an isolated Docker network and fake upstream.
Neither test grants live qualification.

For a separate approved live preflight, use a staging-only key in a private
regular file. The default sends at most three synthetic requests for the
selected alias without retry. It checks the tool result, private replay in a
fresh process, `store: false` on the request, and a small output cap.
`--exercise-configured-cap` permits one additional request that can consume
the exact configured output allowance. These are direct upstream checks, not
proof of provider retention or a Codex restart through the staged proxy. The
tool prints sanitized observations and cannot qualify or enable a route.
Leave optional capabilities unverified until their own route-specific tests
pass.

The candidate view's `sessionModel` is an internal route ID, not a display
label. It changes with the effective route contract, not with a refreshed
evidence file. Keep the existing ID available for existing sessions until
they drain or are explicitly migrated; do not rebind it to another upstream or
offer an old session a silent fallback.

For an **isolated synthetic stack**, the operator may preview a separate
approved activation, which leaves the legacy default in place:

```sh
python3 deploy-tools/configure_models.py --config managed-models.json \
  --preview-guarded-activation /private/staging/guarded/activation.json \
  --activation-sha256 APPROVED_ACTIVATION_SHA256 --target REVIEWED_ISOLATED_TARGET
```

- An activation uses `rost/gateway-guarded-activation/v1`, mode
  `isolated-synthetic`, the exact target and fingerprint of the private route
  registry, the approved build/proxy digests, and selected disabled routes
  with their receipt digests and configured structured-output offers. The
  build report, synthetic packaged proxy report, and upstream qualification
  receipts are sibling files named by their approved SHA-256 plus `.json`.
- The reviewed proxy evidence must identify the same target and packaged pair
  and cover the worker, early text, validated terminal, disconnect/drain, and
  no replay. Each route's `same_proxy` result must reference that artifact.
  Reuse neither a receipt from another target nor a compatible-looking image.
- The image builder's `gateway-loopback-proxy-smoke.json` and
  `codex-loopback-proxy-smoke.json` test offline buffering, termination, and
  pinned-client behavior. The Codex receipt now requires the real guarded
  gateway with the same source and module digests as the gateway image. It
  covers early text, one tool round-trip, private replay after restarting
  Codex, and failure without retries. Older stub-only receipts do not qualify
  guarded routes. These checks do not qualify the
  deployed proxy. Verify both early delivery and closure on client disconnect
  against its actual staged configuration. In particular,
  [Caddy's low-latency override](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)
  is documented to affect cancellation in some cases; measure the tested
  version and path rather than assuming the effect.
- The preview prints the exact approved image IDs plus separate Rakazo and
  gateway settings. It does not apply them, open keys, or start services.
  Before an independently authorized synthetic staging run, compare the
  actual installed images to those IDs and mount the approved directory
  read-only **only** in the isolated gateway at `/etc/rost/guarded`.
  Gateway startup checks the approved digest, target, registry, source and
  effective runtime/budgets again. Omitting all activation
  environment variables preserves the legacy path; a partial or invalid
  activation prevents startup. This protocol does not authorize production.

A separate smoke uses an explicitly pinned Caddy executable on HTTP loopback:

```sh
python3 -IB deploy-tools/runtime/gateway_caddy_smoke.py \
  --caddy /path/to/verified/caddy --caddy-sha256 APPROVED_BINARY_SHA256 \
  --codex /path/to/pinned/codex --probe-low-latency
```

The process uses a generated loopback-only Caddy config, with automatic HTTPS
and the admin API disabled. It measures early SSE, cancellation before the
first event and during streaming, and rejection of an invalid terminal.
`--probe-low-latency` reports the observed cancellation behavior separately.
The receipt never qualifies the deployed proxy, its TLS configuration, or its
CDN path.

### Private GW03 Proxy Rehearsal

From the repository checkout, run the reviewed worker, gateway and Codex
images through a separate pinned Linux Caddy process. Preload the Caddy image
identified in the runner on the explicit disposable Docker daemon:

```sh
python3 -IB tools/gateway_staging_proxy_smoke.py \
  --target gw03-local-caddy --docker-socket /absolute/path/to/isolated-docker.sock \
  --build-report /private/build/report.json --build-sha256 REVIEWED_BUILD_SHA256 \
  --out /private/staging/new-gw03-evidence
```

The runner verifies the launch and platform digests, runs synthetic traffic
without publishing a port or enabling external networking, and removes the
test containers. It writes `proxy.json`, `observations.json`, and the
target-bound `proxy-smoke.json` only after the checks pass (the configuration
alone may be present after a failure). This verifies the private HTTP path:
it does not qualify public TLS/CDN ingress, a different target or proxy config,
or an upstream model route. Do not use it as approval to turn on a model.

For the isolated rollout review, run the read-only operator preflight:

```sh
python3 deploy-tools/configure_models.py --config managed-models.json \
  --preflight-guarded-stack /private/staging/guarded/activation.json \
  --activation-sha256 APPROVED_ACTIVATION_SHA256 --target REVIEWED_ISOLATED_TARGET \
  --docker-socket /absolute/path/to/isolated-docker.sock \
  --staging-containers /private/staging/containers.json \
  --staging-containers-sha256 APPROVED_CONTAINERS_SHA256 \
  --staging-proxy-config /private/staging/rendered-proxy.conf \
  --staging-gates /private/staging/gates.json --staging-gates-sha256 APPROVED_GATES_SHA256
```

The container document maps `api`, `worker`, `inference`, and `computer` to
full container IDs. Each disposable fixture container must already carry
`rost.gateway.isolated-target` and `rost.gateway.fixture-role` labels; never
label production computers to make them pass. The Compose services must also
belong to that target project. The operator tool reads only selected identity
fields and compares the running Linux AMD64 images and process starts with
the reviewed pair. It neither reads container environment variables nor runs
anything inside a container.

Use `--observe-guarded-stack` instead of `--preflight-guarded-stack`, without
the two `--staging-gates*` options, to get the evidence subject. Bind an
independently reviewed `rost/gateway-staging-gates/v1` file to that exact
subject (target, packaged pair, rendered proxy, container instances and
projected catalog). It must include the drain counts observed within five
minutes and content-addressed checkpoint, owned-recovery and rollback proofs.
See [the exact proof fields](runtime/gateway/preflight.py). The tool verifies
the supplied rendered bytes and proof; the operator must independently confirm
the proxy loaded them and obtain the drain observation from the actual worker
and gateway. Any change requires a fresh observation. A match is review
evidence only; it cannot authorize or apply a rollout.

For the opt-in pilot comparison, use the repository's read-only
[pilot reviewer](../../../tools/gateway_pilot_review.py):

```sh
python3 -IB tools/gateway_pilot_review.py \
  --manifest /private/staging/pilot.json --manifest-sha256 REVIEWED_MANIFEST_SHA256
```

The `rost/gateway-pilot-input/v1` manifest binds the private target, opaque
bot and workload digests, disabled candidate ID, enabled legacy route ID,
and reviewed digests of the model config, build, GW04 qualification and proxy
receipt. Each cohort names its private timing-summary digest, keyed route
bucket, mode and independently counted attempts. Store the referenced JSON
files beside the manifest, named by digest. Use separate, fresh ledgers for
the same synthetic workload and agree on limits before measurement. The
reviewer compares complete gateway request duration, not browser latency or
legacy headers against the new stream's first model event.

A report with `comparisonPassed: true` is a measurement result, not permission
to deploy. The existing guarded activation is isolated-only. A tenant rollout
requires separate authorization, server-side new-session enrollment and
verified continued replay for already-pinned sessions. Do not retire either
reader while any sessions still depend on it.

To rehearse the checkpoint layer locally, use a disposable Rakazo checkout
with its locked dependencies and Prisma client already installed, and an
explicit native PostgreSQL binary directory:

```sh
python3 -IB tools/gateway_checkpoint_postgres_smoke.py \
  --rakazo /path/to/disposable/rakazo --postgres-bin /path/to/postgresql/bin
```

This repository-only helper creates and migrates a fresh database using a
private Unix socket, rejects checkouts with `.env` files, and checks that
the named restore and isolation cases actually ran. Its report is local
regression evidence, not a packaged staging proof or rollout approval.

To rehearse authenticated delivery after the synthetic gateway timeout,
add `--rost-delivery /path/to/installed/rost/binary` to the command. It runs
the delivery case instead of the checkpoint suite. Rost only checks the
synthetic model and independently validates its existing candidate. Rakazo
uses a restricted database login and verifies that only the owning session
can download the exact workbook after saved-file readback. No solver, model
provider, or external network service is needed.

The AMD64 builder also runs this fixture against the packaged computer and
app, using its own disposable PostgreSQL container. It streams fixtures
over stdin instead of mounting host directories and retains only the
digest-bound delivery receipt for the guarded route gate. A successful local
database smoke does not substitute for that build receipt.

For an approved isolated measurement window, the gateway can be started
with `ROST_INFERENCE_TIMING_DIAGNOSTICS=1`. It is off by default. The private
ledger retains at most 4,096 admitted-request samples with keyed route
buckets, protocol, terminal category, observed stage timings, and whether
usage and cache fields were reported. It does not store prompts, model text,
provider error bodies, endpoints, or request IDs in these samples.

```sh
python3 deploy-tools/configure_models.py \
  --summarize-gateway-timing /private/backup/inference.sqlite3
```

Use a consistent, mode-0600 private ledger backup. The report provides
counts and p50/p95/p99 for observed durations only. Buffered legacy routes
do not invent connect or semantic-event timings. A zero reported cache count
is evidence that the provider supplied the field; a missing field is not a
zero. Samples are best effort and may be dropped on a locked or full ledger.
Compare the same approved workload and window before using the summaries to
set thresholds. A terminal observation is not proof of successful delivery or
of a roster outcome.

### Dynamic Rule Priorities

Each managed bot chat includes a Rule Priorities side panel for supported native policies. The
agent registers its actual current `.rost` path and working directory through
`rule_priorities inspect`; the UI is generated from compiler IR, not a fixed
case catalogue. Hard rules are read-only. Soft integer weights and lexicographic
tiers require an exact source/CNL review and fresh browser confirmation before
creating a separate sibling draft and generated CNL/manifest. Original policies,
active solves and their frozen inputs are never edited. Source/input drift
invalidates review; a receipt grants neither contract approval nor compute.
The agent reads `rule_priorities current` before adopting a selected draft for
a newly authorized attempt. Expert/composed policies and relaxation ledgers use
their separate existing review workflow. See
`dev_docs/rost_azure_deployment_20261017/11_RULE_PRIORITIES_IMPLEMENTATION_20261018.md`
for limits, tests and actual deployment evidence.

The main rule text comes from deterministic compiler CNL, with technical IDs in
source details. An agent may supply source-hash-pinned `.rules.json` business
groups covering every rule exactly once. Grouping is display-only: it does not
merge mathematical rules, weights or proof evidence. Stale group labels are
discarded, and changing a catalogue invalidates an outstanding review.

### Team Workflows And Leadership

With `TEAM_MESSAGING_ENABLED=1`, a manager can ask their own Codex bot to
coordinate a team workflow. The `team_workflows` tool discovers same-team bot
identities and drafts an immutable, bounded message-only flow. It returns a
chat link to review the definition, model, recipients, sharing directions,
limits, expiry and digest. The manager enables it with a fresh password; each
recipient must separately consent in their own authenticated session. The agent
cannot enable a flow, consent for another user, or approve a sensitive action.

Example: "Propose a workflow that asks the department assistants to summarize
only the information explicitly submitted to this flow, then consolidate the
responses here. No files, policy edits or solves." Once the exact grant and all
consents exist, the manager may start it or consenting participants may submit
explicit text if the definition allows that. Results and review requests appear
in the relevant private chats. Automatic workers have no OS tools, personal
history, workspace, memory, connectors or credentials. Sensitive results stop at
`needs_approval`; Rost policy-owner approval and numerical allowance remain
separate requirements. Scheduled and arbitrary-code workflows are not enabled.

The `team_leadership` tool proposes a two-person handover to a successor's own
bot. The current manager confirms the offer and the successor confirms acceptance
in their own browser. Active or unknown agent/solver work blocks application.
Private files, conversations, licenses and computer ownership never move. Selected
workflow definitions become new drafts without old consents or execution history.
An organization owner remains owner; deployment ownership cannot be transferred.

Team-manager status alone does not authorize a solver image. The deployment
owner retains that entitlement. An operator may separately set a reviewed,
comma-separated `ROST_SOLVER_USER_IDS` in the Compose `.env` for additional
licensed users. Existing computer role mismatches require operator reconciliation,
not automatic container recreation. Do not use this setting to bypass licensing.

The image build runs workflow regressions and a guarded, disposable PostgreSQL
smoke with synthetic users. Qualification and limits are recorded in
`dev_docs/rost_azure_deployment_20261017/28_TEAM_WORKFLOWS_AND_LEADERSHIP_20261021.md`.

### Multiple Operator-Managed Web Addresses

Keep one canonical `WEB_ORIGIN` / `BETTER_AUTH_URL`. Set
`WEB_ADDITIONAL_ORIGINS` on both API and worker to a comma-separated list of at
most eight additional exact HTTP(S) origins, for example
`http://192.0.2.11:5173`. Wildcards, userinfo, paths, queries, fragments and empty
entries are rejected at startup. No additional origins are trusted by default.
The list applies consistently to CORS, authentication callbacks, team operations
and rule-priority confirmation. Sessions, ownership, fresh password checks and
action confirmation remain required.

Publish the web port separately on each intended interface address in the
operator's Compose override. Do not replace this with a `0.0.0.0` publish or
wildcard CORS. If named hosts are used, add only their exact hostnames to
`RAKAZO_ALLOWED_HOSTS`. Inspect `docker compose config` before activation because
port lists merge across Compose files. An additional origin does not publish a
port or reserve an IP address.

Build and test the app image, back up private configuration and activate only
API/worker/web with `--no-deps` after checking for active work. Do not recreate a
licensed manager computer, change provider routes or copy browser session cookies
between hostnames. Users sign in separately at a new address; the same database
account, bot and workspace remain available. Authentication replies and RPC data
remain `no-store`. Keep HTTP origins on a trusted staging LAN; production still
requires the documented TLS boundary. Verify both allowed origins, an unrelated
origin's rejection and unauthenticated access denial before calling deployment
successful.

### Token-Free Rost Completion

Use `schedule_create` with `rostJobOut: "case/owned-job"`, `every: 1`,
`unit: "minutes"` and the exact completion handoff in `prompt`. The path is
relative to the bot's private workspace. The worker checks that existing job
without starting an agent turn while it runs. It wakes once on completion,
failure or required attention; it never restarts or extends numerical work.
Do not use an ordinary repeating model routine for solver polling.

The private bot chat shows a green clock beside the bot name while its watched
Rost job is active, even between agent turns. It reads only the worker's stored
job status, not solver output, and disappears on completion, failure, or stale
evidence. The browser refreshes the badge every 30 seconds when visible; this
does not run a model, control a job, or poll the solver directly.

Migrate the `20261021000003_rost_job_watch` database change before activating
the new API/worker image. Existing timers are not automatically reinterpreted:
an authenticated owner must explicitly attach `rostJobOut`. The routines API
accepts this field on create/update. Preserve the existing completion prompt
and use API/worker/web-only replacement after an idle-agent check. Do not
recreate licensed manager containers or alter running solves.

New token status records show per-turn native-session deltas. Older unscoped
records are labelled session totals, and the last-request context meter remains
separate. Billing records and native resume baselines are unchanged. See
`dev_docs/rost_azure_deployment_20261017/34_TOKEN_FREE_COMPLETION_AND_TURN_USAGE_20261021.md`
for boundaries and regression/smoke coverage.

### Uploaded Workbooks And Runtime Repairs

Keep mutable operational guides at `/opt/team/runtime/`. Native-runtime update
images install `roster-workflow.md` and `agent-ui.md` there. Do not overwrite
files under the existing `/opt/rost` bundle during a hot update: its manifest
pins documentation as well as executable tools. Restore original bytes after
accidental drift; never regenerate its manifest to bless a live edit. Rebuild
and qualify a complete bundle when an immutable component genuinely changes.

`ROST_INFERENCE_UPSTREAM_TIMEOUT_SECONDS` bounds upstream I/O waits to 5-300
seconds (default 300), separate from any numerical job allowance. Transport
failures return service-unavailable, without retrying a model request or
refunding an ambiguous reservation. `/state/inference-failures.jsonl` retains
bounded private metadata (timestamp, phase, category, reservation ID), not
workbook contents, credentials or exception bodies. Raw diagnostics remain
separately opt-in. Recheck owned jobs before resuming interrupted work.

Only the `inference` service uses `ROST_GATEWAY_DNS_PRIMARY` and
`ROST_GATEWAY_DNS_SECONDARY` (defaults `1.1.1.1` and `8.8.4.4`). Deployments
that require organization-approved DNS can set both addresses in their
deployment environment. Verify that the chosen servers answer over UDP and
TCP from the gateway network before applying. This does not change the host,
bot or solver resolver settings. On adoption, omit any earlier standalone
gateway DNS overlay and check the effective Compose configuration to avoid
appending duplicate resolvers. Replace only the gateway while agent turns are
idle, preserving its state mount and existing verified private bot network
attachments; verify gateway health and provider DNS/TLS before resuming.

For an explicitly requested chat reset, retain the uploaded artifact and
reattach its exact ID in the fresh `threads/send` call after `threads/clear`.
Clearing conversation is not permission to delete workspace files, restart a
solve, change policy approval, or renew a consumed numerical allowance.

### Existing Manager Identity

Use the existing private operator runbook for any licensed manager identity.
Do not import node identity, license files, or manager configuration into this
repository or recreate a licensed computer during a gateway-only upgrade.

### Rost 0.1.8-dev.3 Preview With Gurobi 14

Use a Linux AMD64 Docker builder, or a macOS builder with Linux AMD64 emulation
and the Docker Buildx plugin. Pass the Linux GNU AMD64 preview archive and its
published SHA-256, the matching private Rost source bundle (for `rost-io` only),
the vendor Linux AMD64 Gurobi 14.0.0 archive, and a reviewed checkout of the new
integrated Rakazo fork at its exact commit:

```sh
python3 scripts/deployment/azure/build_all.py \
  --out "$OUT" --jobs 2 \
  --gurobi-archive "$GUROBI_LINUX_AMD64_TAR" \
  --rost-source "$ROST_CHECKOUT" \
  --rakazo-source "$RAKAZO_CHECKOUT" --rakazo-commit "$RAKAZO_COMMIT" \
  --rost-preview "$ROST_PREVIEW_TAR" --rost-preview-sha256 "$ROST_PREVIEW_SHA256" \
  --rost-source-bundle "$ROST_SOURCE_BUNDLE"
```

The builder installs the supplied Rost executables without recompiling them.
It applies only the recorded dev.3 rule-review compatibility patch to the
integrated fork, not the legacy Rakazo overlay. It removes the Python
wheel's bundled trial license before the layer is committed. The licensed
tools and native library stay in the manager and standalone images. The
preview archive does not include `rost-mcp`.

Use the private transfer's `DEPLOY_ON_VM.md`. Verify `SHA256SUMS`, load the
images, and supply both configuration files on subsequent Compose commands:
`docker compose --env-file .env --env-file images.env config --quiet`.
Do not publish the archive or use it for an in-place production upgrade. The
operator must separately verify the target runtime with a read-only authorized
v14 license. An unlicensed smoke cannot qualify a production solve or enable
the preview execution profile.

### Multiple Organizations

Use the [Rakazo fleet operator CLI](RAKAZO_FLEET.md) to monitor and manage
separate Compose installations over SSH. It keeps an inventory of hosts,
not a shared store of client data or credentials.
