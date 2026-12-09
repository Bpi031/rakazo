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

The relocation does not authorize live route qualification, a rollout, a
provider change, a solve or a key rotation. Keep the same private signing
key, continuation state, usage database, legacy route pins, and owned jobs
when an operator later performs a separately reviewed rollout.
