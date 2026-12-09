"""Compare reviewed, single-bot GW05 timing cohorts. Never enables or installs a route."""

import argparse
import json
from pathlib import Path
import re
import sys


AZURE = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"
sys.path.insert(0, str(AZURE))
try:
    from configure_models import MAX_OUTPUT, guarded_candidate, prepare
    from gateway.activation import PROXY_CHECKS
    from gateway.metrics import MAX_SAMPLES, MODES, OUTCOMES
    from gateway.qualification import assess, is_digest, read_evidence
finally:
    sys.path.pop(0)


SCHEMA = "rost/gateway-pilot-input/v1"
SAFETY = ("oneOptInBot", "sameSyntheticWorkload", "sameProxyAndUpstream", "noShadowing",
          "noDuplicateEffects", "noFalseSuccess", "legacySessionsPreserved", "tenantIsolation")


def exact(value, fields, message):
    if not isinstance(value, dict) or set(value) != set(fields):
        raise ValueError(message)


def integer(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def cohort(summary, scope, *, modes):
    exact(scope, ("summary", "route", "mode", "attempts"), "invalid pilot cohort subject")
    if not is_digest(scope["summary"]) or not is_digest(scope["route"]) or scope["mode"] not in modes:
        raise ValueError("unexpected cohort route or protocol")
    if not integer(scope["attempts"], 1, MAX_SAMPLES):
        raise ValueError("cohort attempts exceed timing retention")
    exact(summary, ("schema", "available", "groups"), "invalid private timing summary")
    if (summary["schema"] != "rost/gateway-timing-summary/v1" or summary["available"] is not True
            or not isinstance(summary["groups"], list) or len(summary["groups"]) != 1):
        raise ValueError("each cohort needs a fresh timing summary for exactly one route and protocol")
    row = summary["groups"][0]
    if (not isinstance(row, dict) or row.get("mode") != scope["mode"] or row.get("route") != scope["route"]
            or type(row.get("samples")) is not int or row["samples"] != scope["attempts"]):
        raise ValueError("cohort identity drift, dropped samples, or truncated retention")
    n = scope["attempts"]
    outcomes = row.get("outcomes")
    exact(outcomes, OUTCOMES, "incomplete cohort outcome counts")
    if not all(integer(count, 0, n) for count in outcomes.values()) or sum(outcomes.values()) != n:
        raise ValueError("invalid cohort outcome counts")
    timings = row.get("timings")
    total = timings.get("totalMs") if isinstance(timings, dict) else None
    exact(total, ("n", "p50", "p95", "p99"), "cohort needs comparable end-to-end latency")
    p50, p95, p99 = (total[key] for key in ("p50", "p95", "p99"))
    if (type(total["n"]) is not int or total["n"] != n
            or not all(integer(ms, 0, 86_400_000) for ms in (p50, p95, p99)) or not p50 <= p95 <= p99):
        raise ValueError("missing or invalid end-to-end latency measurements")
    accepted = row.get("terminalAccepted")
    if not integer(accepted, 0, n):
        raise ValueError("missing cohort terminal count")
    return {"attempts": n, "outcomes": outcomes, "nonCompletions": n - outcomes["completed"],
            "validatedTerminals": accepted, "totalMs": total}


def compare(baseline_summary, pilot_summary, manifest):
    legacy_scope, pilot_scope = manifest["baseline"], manifest["pilot"]
    legacy = cohort(baseline_summary, legacy_scope, modes=tuple(mode for mode in MODES if mode.startswith("legacy_")))
    pilot = cohort(pilot_summary, pilot_scope, modes=("guarded_responses",))
    if legacy_scope["summary"] == pilot_scope["summary"] or legacy_scope["route"] == pilot_scope["route"]:
        raise ValueError("baseline and candidate must be separate observations")
    limits, safety = manifest["limits"], manifest["safety"]
    exact(limits, ("minAttempts", "maxP95IncreaseBps", "maxNonCompletionIncreaseBps"),
          "missing reviewed pilot limits")
    if (not integer(limits["minAttempts"], 20, MAX_SAMPLES)
            or not integer(limits["maxP95IncreaseBps"], 0, 10_000)
            or not integer(limits["maxNonCompletionIncreaseBps"], 0, 10_000)):
        raise ValueError("invalid reviewed pilot limits")
    exact(safety, SAFETY, "missing independent pilot safety observations")
    if any(type(value) is not bool for value in safety.values()):
        raise ValueError("pilot safety observations must be explicit")
    blockers = [name for name in SAFETY if safety[name] is not True]
    b_n, p_n = legacy["attempts"], pilot["attempts"]
    if min(b_n, p_n) < limits["minAttempts"]:
        blockers.append("insufficientSamples")
    b_p95, p_p95 = legacy["totalMs"]["p95"], pilot["totalMs"]["p95"]
    if b_p95 == 0:
        blockers.append("unusableBaselineLatency")
    elif p_p95 * 10_000 > b_p95 * (10_000 + limits["maxP95IncreaseBps"]):
        blockers.append("p95Regression")
    difference = (pilot["nonCompletions"] * b_n - legacy["nonCompletions"] * p_n) * 10_000
    if difference > b_n * p_n * limits["maxNonCompletionIncreaseBps"]:
        blockers.append("nonCompletionRegression")
    if pilot["outcomes"]["outcome_unknown"]:
        blockers.append("unknownPilotOutcome")
    if pilot["validatedTerminals"] < pilot["outcomes"]["completed"]:
        blockers.append("missingValidatedTerminal")
    for result in (legacy, pilot):
        result["nonCompletionRateBps"] = round(result["nonCompletions"] * 10_000 / result["attempts"], 2)
    return {"baseline": legacy, "pilot": pilot, "comparisonPassed": not blockers, "blockers": blockers}


def review(path, digest):
    path = Path(path)
    manifest = read_evidence(path, digest)
    exact(manifest, ("schema", "target", "bot", "workload", "config", "build", "qualification", "proxy",
                     "candidate", "legacy", "baseline", "pilot", "limits", "safety"),
          "invalid reviewed pilot manifest")
    if (manifest["schema"] != SCHEMA
            or not isinstance(manifest["target"], str)
            or not re.fullmatch(r"gw0[35]-[a-z0-9][a-z0-9-]{0,50}", manifest["target"])
            or not all(is_digest(manifest[key]) for key in ("bot", "workload"))):
        raise ValueError("pilot requires one private staging target and opaque bot and workload identifiers")

    def blob_path(expected):
        if not is_digest(expected):
            raise ValueError("invalid pilot evidence digest")
        return path.parent / (expected + ".json")

    def blob(expected):
        return read_evidence(blob_path(expected), expected)

    config = blob(manifest["config"])
    row, label, build, pair, profile = guarded_candidate(
        config, manifest["candidate"], blob_path(manifest["build"]), manifest["build"])
    registry, _, _ = prepare(config)
    legacy = next((entry for entry in registry["routes"] if entry["model"] == manifest["legacy"]), None)
    if (not legacy or not legacy["enabled"] or legacy.get("guarded_responses")
            or any(legacy.get(key) != row.get(key) for key in
                   ("base_url", "provider", "upstream_model", "reasoning_effort"))):
        raise ValueError("baseline does not use the same upstream and default effort")
    legacy_mode = ("legacy_chat" if legacy.get("upstream_api") == "chat_completions"
                   else "legacy_buffered_responses")
    if not isinstance(manifest["baseline"], dict) or manifest["baseline"].get("mode") != legacy_mode:
        raise ValueError("legacy mode does not match the reviewed route")
    qualification = blob(manifest["qualification"])
    view = assess(row, label, qualification, build, profile, output_cap=row.get("max_output_tokens", MAX_OUTPUT),
                  structured_output=profile["structuredOutputRequested"])
    if not view["evidenceReady"]:
        raise ValueError("pilot cannot proceed without complete exact-route GW04 qualification")
    if qualification["results"]["same_proxy"]["evidenceSha256"] != manifest["proxy"]:
        raise ValueError("pilot proxy does not match the route qualification")
    proxy = blob(manifest["proxy"])
    if (not isinstance(proxy, dict) or proxy.get("pairRevision") != pair or proxy.get("target") != manifest["target"]
            or proxy.get("schema") != "rost/gateway-proxy-smoke/v1" or proxy.get("synthetic") is not True
            or not is_digest(proxy.get("proxyRevision")) or not isinstance(proxy.get("checks"), dict)
            or set(proxy["checks"]) != set(PROXY_CHECKS) or any(v is not True for v in proxy["checks"].values())):
        raise ValueError("pilot requires the reviewed private proxy evidence for this target")

    def summary(name):
        scope = manifest[name]
        if not isinstance(scope, dict) or "summary" not in scope:
            raise ValueError("missing pilot timing summary")
        return blob(scope["summary"])

    result = compare(summary("baseline"), summary("pilot"), manifest)
    return {"schema": "rost/gateway-pilot-review/v1", "target": manifest["target"], "pairRevision": pair,
            "manifestSha256": digest, **result, "rolloutAuthorized": False,
            "legacyRoutesChanged": False, "tenantChanged": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--manifest-sha256", required=True)
    args = parser.parse_args()
    try:
        report = review(args.manifest, args.manifest_sha256)
    except (ValueError, OSError, TypeError, KeyError) as error:
        parser.exit(2, f"Pilot evidence rejected: {error}\n")
    print(json.dumps(report, indent=2))
    sys.exit(0 if report["comparisonPassed"] else 1)
