# Gateway Ownership

Rakazo owns the inference service, model and usage configuration, managed
agent transport, image assembly, and gateway qualification, pilot and
rollback checks in this directory and `tools/gateway_*.py`.

Rost supplies its separately versioned compiler, CLI, solver runtime, skill,
and office tooling. Fresh builds require an explicit `--rost-source` checkout
and the existing archive or source bundle pins; the gateway-only refresh
uses an approved, frozen context without a fresh compiler build. The
`--rakazo-source` argument still identifies the reviewed app checkout being
packaged. It is intentionally independent from the checkout running these
deployment tools.

From the Rakazo root, run the [offline deployment gates](../../../tools/run_azure_local_checks.py).
Pass `--rost-source` for the optional host and skill discovery checks. The
[compatibility fixture](../../../tools/gateway_legacy_fixture.py) is a pinned
copy of the pre-rewrite gateway for offline replay; it is not installed or
used as an automatic fallback.

## Updating Rakazo or Codex

The [compatibility workflow](../../../.github/workflows/rakazo-compatibility.yml)
runs the offline checks on pull requests and pushes to main. It installs the
CLI from the managed runtime pin, never from a moving latest tag. No provider
credential, tenant, solver or deployment is needed. To reproduce from a
full-history Rakazo checkout with dependencies and Prisma client installed,
no `.env`, Python 3.13 with jsonschema, and the pinned Codex binary:

```sh
ROST_TEST_LOOPBACK_TLS=1 ROST_TEST_LOOPBACK_PROXY=1 \
  python3.13 tools/run_azure_local_checks.py --worker-checkout . \
  --codex /path/to/codex --out /tmp/rakazo-compatibility-new
```

Use a new output directory. Start with `report.json`, then the named local
log. The worker fixtures cover the 180/300-second stall, follow-up ordering,
ambiguous acknowledgements, image handling, tool completion and errors.
The CLI fixtures use synthetic data and loopback endpoints, including a
real app-server turn that checks a PNG larger than 1 MB byte-for-byte. These checks
do not qualify an installed image or a live provider.

1. Edit the worker in the root Rakazo packages, not a second adapter patch.
   For integrated previews, `PREVIEW_GATEWAY_RUNTIME_SOURCES` in
   [prepare.py](prepare.py) lists the files to copy and their **destination**
   digests after the CNL patch. Do not refresh those hashes for normal edits.
   When changing the pinned integration, review upstream changes first, then
   update the reviewed preimages. The packaging fixture reconstructs the
   destination from Git and verifies both fresh and frozen builds. Gateway-only
   refreshes retain the installed computer's protocol pin.
2. For a proposed CLI upgrade, run
   `python3.13 tools/check_codex_protocol.py --codex /path/to/new/codex --candidate-dir /tmp/codex-proposal`.
   A different version or schema exits nonzero by design. Compare the new
   directory with `protocol/`, review the changed fields and update the
   adapter, fixtures, version pins and reviewed schemas together. Never use
   the proposed output as an automatic replacement for the baseline.
3. Rerun the offline checks. A protocol mismatch blocks dependent CLI tests;
   independent worker and gateway regressions still run. Preserve a synthetic
   replay for each new incident; do not include tenant transcripts or files.

## Protocol regression boundaries

- The normal Rakazo Codex worker and the pinned preview build share one
  gateway status reader. A v2 gateway is tracked by exact request ID; a v1
  gateway remains compatible. A receipt can explain a failure but cannot make
  an app-server turn complete. See [Codex app-server](https://learn.chatgpt.com/docs/app-server)
  and [gateway compatibility](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility).
  A `turn/steer` acknowledgement can arrive before the transport send returns.
  Rakazo registers the message ID with the JSON-RPC request before sending:
  an accepted message is not queued again, and a rejected one remains pending.
  The source and frozen preview workers record the dispatch before posting. A lost
  HTTP acknowledgement does not override an exact Codex reply. If the turn
  ends first, the worker waits briefly for that reply without processing new
  tools or input. If no reply is verified, recovery leaves the original message
  in chat without scheduling another turn for it; a verified rejection can
  still become a continuation.
  The hashed preview overlay includes the worker and the owned database
  operation together. A gateway-only refresh keeps its original CLI pin.
  If the supervisor closes without a final frame, the worker may make one
  bounded read of the exact v2 receipt it already tracked. It does not discover
  a different request or treat a successful gateway receipt as a completed turn.
  An exact unknown receipt is unverified delivery, not a provider timeout. It
  neither renews the deadline nor switches to another request. After manual
  compaction, the matching app-server acknowledgement and successful terminal
  event retire the observed request before the next turn starts. Retired IDs
  and ambiguous discovery cannot extend the new turn's wait.
  When the supervisor has stopped accepting input, the worker drains buffered
  notifications before that last read. A real Codex terminal event still wins;
  a queued tool or question cannot start new work, and no new input is posted.
  The supervisor sends `inputClosed` on every buffered batch after EOF or
  socket close, not just the last batch. Older readers keep their existing
  `closed`/`error` behavior; the full early input fence requires both sides.
  The supervisor validates complete Codex JSONL objects as UTF-8 and bounds
  the raw frame bytes before parsing. Corruption closes the input queue
  without publishing the bad record or any later output.
  A rejected start cannot release the lock held by a different request to
  create a session on the same computer.
  An attached exec whose open reply was lost expires after 30 seconds unless
  its owning worker sends Codex `initialize`. Polling does not claim or renew
  it; the normal absolute session lifetime does not move after initialization.
  Expiration only tears down that session, with no automatic replacement.
  A helper stays bound to the exact main session that admitted it. The
  supervisor checks that parent before creating and starting the Docker exec,
  and before returning the session ID. If attachment raced with parent closure,
  the supervisor closes it without publishing the helper. A late close or error
  from the original main session cannot reap a successor's helpers.
  After an ambiguous dynamic tool-result POST, the current worker can continue
  only on a matching `item/completed` from the same thread, turn and tool call,
  with the same result. `serverRequest/resolved` alone can mean cleanup, not
  delivery. The wait is bounded. The worker does not resend the result, repeat
  the tool or dispatch another tool while delivery is unconfirmed.
  The supervisor differentiates a rejected frame from a write that already
  queued bytes but lost its drain acknowledgement. In the latter case, the
  worker waits for the matching Codex event, without claiming new steering
  while the tool POST is pending or its delivery is unconfirmed.
  The older archive-build adapter stops on an unconfirmed tool-result POST
  without attempting reconciliation, and does not post after cancellation.
  Codex 0.177.3 can advertise its own `message_user` namespace in a managed
  lane. The gateway removes that catalog entry before forwarding a request;
  Rakazo's host tools still carry questions. Other namespaces remain
  unsupported, and a provider cannot substitute a namespaced reply for an
  allowed flat tool.
- A documented [Responses `error` event](https://developers.openai.com/api/reference/resources/responses/streaming-events#responses-streaming-events-error)
  gives the legacy passthrough a failed request outcome, not confirmed billed
  usage. A malformed or truncated stream stays unknown, including an unfinished
  SSE `event` or `data` field after an apparent terminal. Complete SSE comments
  do not affect the receipt. Both transports require the final blank line of a
  [chunked HTTP response](https://www.rfc-editor.org/rfc/rfc9112.html#section-7.1);
  an SSE terminal cannot make a truncated HTTP body complete. For close-delimited
  HTTPS replies, a TCP drop without a [TLS closure alert](https://www.rfc-editor.org/rfc/rfc9112.html#section-9.8)
  also leaves the outcome unknown. Verified HTTP framing does not need to wait
  for that alert. The status API never
  returns the upstream error body. Both legacy and guarded routes check the
  downstream connection during the pacing wait. A disconnect observed before
  dispatch releases the token hold without opening a provider request.
- A legacy Responses passthrough receipt reports a confirmed assistant refusal
  as filtered, even if the provider labels its envelope `completed`. A refusal
  mixed with tool output or contradicting a finalized refusal event remains
  unknown. This only changes the receipt and usage classification: the legacy
  route cannot retract bytes already forwarded to the client.
  After TLS is established, the legacy watchdog interrupts blocked provider
  headers and body reads when the downstream closes or the total deadline
  expires. The legacy DNS, proxy connection and TLS handshake still use
  urllib's connection behavior. No automatic reconnect or retry follows;
  after dispatch, the unconfirmed hold is retained. If a terminal provider
  reply and its usage have already been verified, the gateway settles that
  usage once even when downstream publication fails. The delivery receipt
  remains unknown, without authorizing another model or tool call. Missing,
  invalid or unsaved usage still retains the hold.
  Guarded streams normalize valid top-level `error` events to a sanitized HTTP
  failure before a response ID exists, or to `response.failed` for the existing
  ID after streaming starts. The pinned CLI can read both forms, and neither
  publishes pending tools. Use `native_protocol_smoke.py --guarded-fixture
  --loopback-proxy --wire-error-checks` with the pinned `--codex` executable to
  verify both paths offline.
  The guarded SSE parser decodes JSON payloads as UTF-8 without auto-detecting
  another encoding. It rejects unpaired Unicode surrogates in events and in
  embedded JSON tool arguments before reporting terminal usage or releasing
  buffered calls; valid Unicode escape pairs are preserved.
  Legacy buffered replies also validate the provider JSON and every tool's
  arguments before publishing any call in the batch.
  Legacy passthrough does not change forwarded bytes, but malformed UTF-8,
  duplicate JSON keys, unpaired surrogates, or nonfinite numbers cannot count
  as completion or settle usage.
  A `completed` reply with non-null `error` or `incomplete_details` is
  contradictory, including an empty error object. It cannot publish a held
  tool or settle usage. A consistent `response.incomplete` remains a distinct
  terminal outcome; no provider retry is started by the gateway.
  Codex can treat a structurally complete Responses refusal as a successful
  turn. The guarded route validates but does not forward the refusal text or
  later output. For a verified refusal without tools, it emits a sanitized
  `response.failed` with the same response ID and records incomplete delivery
  with known usage when available. A mixed tool/refusal reply remains invalid.
- Rakazo's [Claude Code integration](https://rakazo.com/docs/self-host-models/#claude-code-cli)
  is a separate single-user CLI provider, not an Anthropic endpoint on the
  managed gateway. The adapter checks [Messages event boundaries](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types)
  before accepting a reply, while ignoring unknown non-lifecycle events.
  Deltas for closed or missing blocks, mismatched delta types on known blocks,
  and repeated stops invalidate pending tools. Opaque blocks still require
  matching starts and stops.
  Before handoff, each streamed tool must agree with a finalized root
  assistant block on response ID, tool ID, wire name and arguments. Missing,
  extra or contradictory tool confirmations reject the entire batch. The
  pinned CLI fixture verifies single and parallel tool round trips.
  The stdout reader bounds each stream-json record at 4 MiB before decoding.
  Invalid UTF-8 and a missing final newline cannot change a tool argument or
  confirm handoff; valid multibyte arguments and CRLF are preserved.
  Check JSON keys in the raw records and accumulated tool arguments before
  decoding with `JSON.parse`. Identical escaped keys within one object,
  nonfinite numbers, or unpaired surrogates in completed arguments cannot be
  reconciled away by an SDK's last-key-wins parser. Malformed records are not
  echoed to the client.
  Final assistant text must also match the ordered streamed text blocks and the
  response ID before a successful reply or its continuation is accepted. Text
  already streamed remains partial if that confirmation is missing or mismatched.
  An abort during local resume-point lookup prevents tool handoff even after
  a CLI terminal frame was received. See [Claude Code cancellation](https://code.claude.com/docs/en/headless#stop-a-run-with-sigterm).
  Before caching a fork point, verify that the complete saved reply links back
  through ordered records in the same session to the actual live prompt. The
  CLI's prompt-snapshot attachment may be the immediate parent. An ambiguous,
  corrupt or oversized transcript is not cached; the next turn uses Rakazo's
  stored history, without retrying the completed turn.
  Recheck the anchor before starting the fork: the transcript can move, be
  copied, or lose records between turns. Resolve only a unique regular file
  for the known session ID. Cleanup retires that exact transcript and its own
  session directory; file age does not authorize pruning a shared CLI project.
  The bridge sets the [CLI API retry budget](https://code.claude.com/docs/en/env-vars)
  to zero and disables non-streaming fallback. An unexpected retry event before
  or during a reply prevents tool handoff; it does not trigger a Rakazo retry.
  A missing saved session may still reload the host transcript once. The
  error must match the fork and saved target, with explicit zero API duration,
  zero usage and zero cost, no earlier model activity, and no policy denial.
  The pinned CLI's `resume_target_not_found` result can prove that condition
  when a transcript disappears after preflight. A missing fork anchor can
  also be recovered after the CLI names the exact anchor in a local result.
  Each history frame needs a successful local-only acknowledgement before the
  live prompt can be sent. Validate the CLI's `result_index` in delivery order
  when supplied: missed or repeated results never confirm a tool batch.
  Live prompts, history and tool results use the CLI's documented
  [`client_composed` flag](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage).
  File mentions remain text; the CLI must not attach files that Rakazo did not
  provide. The pinned loopback test covers fresh turns, forks and history replay
  after a saved session disappears, using only a synthetic temporary file.
  The pinned offline CLI checks count HTTP requests after an upstream
  rejection or a broken stream following a host
  tool result. The bridge also disables [pre-release capabilities](https://code.claude.com/docs/en/llm-gateway-protocol#disable-pre-release-capabilities):
  the pinned client could otherwise resend that result with different beta
  headers after an unfamiliar 400, even with the ordinary retry budget at zero.
  Standard tool round trips, adaptive thinking and selected effort remain enabled.
  Zero ordinary retries is not a one-POST contract for the native CLI. In the
  pinned 2.1.346 loopback fixture, a 400 that explicitly rejected adaptive
  thinking triggered one resend with `thinking.type: enabled` even with
  `x-should-retry: false`. This [documented compatibility retry](https://code.claude.com/docs/en/llm-gateway-protocol#automatic-retry-and-error-forwarding)
  stayed on the same model and did not repeat a host tool or relaunch the CLI.
  Do not qualify that path for strict no-resend use. A separate fixture found
  no retry after an unrecognized 400 with an injected synthetic thinking block:
  the CLI omitted that block from the HTTP request, so this does not qualify
  genuine signed-thinking replay or its rejection handling.
  Offline CLI fixtures do not qualify live Anthropic or multi-account usage.

The relocation does not authorize live route qualification, a rollout, a
provider change, a solve or a key rotation. Keep the same private signing
key, continuation state, usage database, legacy route pins, and owned jobs
when an operator later performs a separately reviewed rollout.
