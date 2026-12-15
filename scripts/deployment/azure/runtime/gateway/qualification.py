"""Review exact-route capability evidence without authorizing activation."""

from dataclasses import dataclass
import hashlib
import hmac
import json
from pathlib import Path
import re


SCHEMA = "rost/gateway-route-qualification/v1"
REQUIRED = ("stream_text", "tool_round_trip", "private_replay", "stateless", "same_proxy", "output_limit")
OPTIONAL = ("user_images", "tool_images", "parallel_tools", "structured_output",
            "compaction", "context_limit", "cache_read", "cache_write")
BUILD_STAGES = ("gateway-pair-worker-source", "gateway-pair-worker-timeout",
                "gateway-pair-provider-timeout", "gateway-pair-codex-version",
                "gateway-pair-worker-status-source", "gateway-loopback-proxy-smoke", "codex-guarded-responses-smoke",
                "checkpoint-postgres-smoke", "gateway-recovery-database", "gateway-recovery-migration",
                "gateway-owned-recovery-workbook", "gateway-owned-delivery-postgres")
PAIR_HASHES = ("overlay_sha256", "worker_source_sha256", "worker_status_sha256",
               "gateway_source_sha256", "gateway_worker_overlay_sha256", "loopback_proxy_sha256",
               "codex_proxied_smoke_sha256", "owned_delivery_smoke_sha256")
MAX_EVIDENCE_RECORD = 2 * 1024**2


def is_digest(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def fingerprint(document):
    raw = json.dumps(document, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")
    return hashlib.sha256(raw).hexdigest()


def read_evidence(path, expected):
    if not is_digest(expected):
        raise ValueError("invalid approved evidence digest")
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise ValueError("evidence must be a regular file")
    with path.open("rb") as stream:
        data = stream.read(MAX_EVIDENCE_RECORD + 1)
    if len(data) > MAX_EVIDENCE_RECORD or not hmac.compare_digest(hashlib.sha256(data).hexdigest(), expected):
        raise ValueError("gateway evidence is oversized or differs from the approved digest")

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate gateway evidence field")
            result[key] = value
        return result

    def invalid_constant(_):
        raise ValueError("invalid gateway evidence number")

    try:
        return json.loads(data, object_pairs_hook=unique, parse_constant=invalid_constant)
    except (ValueError, RecursionError) as exc:
        raise ValueError("invalid gateway evidence JSON") from exc


def pair_revision(build):
    if (not isinstance(build, dict) or build.get("schema") != "rost/azure-image-build/v1"
            or build.get("status") != "built_unlicensed_smoke_passed" or build.get("license_used") is not False
            or not is_digest(build.get("context_manifest_sha256"))):
        raise ValueError("a completed packaged gateway build is required")
    stages = build.get("commands")
    if not isinstance(stages, list) or any(not isinstance(stage, dict) for stage in stages):
        raise ValueError("invalid packaged smoke evidence")
    for name in BUILD_STAGES:
        matches = [stage.get("returncode") for stage in stages if stage.get("stage") == name]
        if len(matches) != 1 or type(matches[0]) is not int or matches[0] != 0:
            raise ValueError("missing or failed packaged gateway smoke stage")
    pair = build.get("gateway_pair")
    if (not isinstance(pair, dict) or pair.get("schema") != "rost/gateway-pair-build/v1"
            or pair.get("signed_status") != "passed" or type(pair.get("worker_status_version")) is not int
            or pair["worker_status_version"] != 2
            or pair.get("codex_proxied_smoke_schema") != "rost/gateway-codex-loopback-smoke/v2"
            or not isinstance(pair.get("rakazo_commit"), str)
            or not re.fullmatch(r"[a-f0-9]{40}", pair["rakazo_commit"])
            or not isinstance(pair.get("codex_version"), str)
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", pair["codex_version"])
            or any(not is_digest(pair.get(key)) for key in PAIR_HASHES)):
        raise ValueError("invalid packaged gateway pair")
    modules = pair.get("gateway_module_sha256")
    if (not isinstance(modules, dict) or not modules
            or any(not re.fullmatch(r"gateway/[A-Za-z0-9_]+\.py", path) or not is_digest(sha)
                   for path, sha in modules.items())):
        raise ValueError("invalid packaged gateway module inventory")
    images = build.get("images")
    if not isinstance(images, dict):
        raise ValueError("missing packaged image identities")
    for image, field in (("app", "worker_image_id"), ("gateway", "gateway_image_id"),
                         ("computer", "computer_image_id")):
        record = images.get(image)
        identity = pair.get(field)
        if (not isinstance(identity, str) or not identity.startswith("sha256:") or not is_digest(identity[7:])
                or not isinstance(record, dict) or record.get("id") != identity):
            raise ValueError("gateway pair image differs from its build")
    return fingerprint({"input": build["context_manifest_sha256"], "pair": pair})


def verify_gateway_sources(build, runtime):
    pair = build["gateway_pair"]
    runtime = Path(runtime)

    def sha(path):
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()

    modules = {f"gateway/{path.name}": sha(path) for path in (runtime / "gateway").glob("*.py")}
    if (modules != pair["gateway_module_sha256"]
            or sha(runtime / "inference_gateway.py") != pair["gateway_source_sha256"]):
        raise ValueError("gateway source differs from the qualified package")


def route_settings(row):
    if row.get("guarded_responses") is not True or row.get("upstream_api") != "responses":
        raise ValueError("qualification requires a guarded Responses route")
    # The row has already passed the private route registry validator.
    return {key: value for key, value in row.items() if key != "enabled"}


def route_profile(row, runtime_profile):
    return fingerprint({"route": route_settings(row), "runtime": runtime_profile})


def session_model(model, profile, capabilities):
    # Pin executable semantics, not the receipt date or a refreshed evidence digest.
    revision = fingerprint({"profile": profile, "capabilities": capabilities, "wire": "guarded-responses-v1"})
    return model[:62] + ".g" + revision


@dataclass(frozen=True)
class GuardedContract:
    model: str
    session_model: str
    settings_sha: str
    runtime_sha: str
    output_tokens: int
    effort_levels: tuple
    user_images: bool
    tool_images: bool
    parallel_tools: bool
    structured_output_requested: bool
    structured_output: bool
    compaction: bool
    cache_reads: bool
    cache_writes: bool
    probe_only: bool = False

    def check_binding(self, row, runtime_profile):
        if (self.model != row["model"] or self.settings_sha != fingerprint(route_settings(row))
                or self.runtime_sha != fingerprint(runtime_profile)):
            raise ValueError("guarded contract differs from its route or effective runtime")


def compile_contract(row, label, receipt, build, runtime, *, output_cap, structured_output=False):
    profile = runtime_profile_for_review(runtime, structured_output=structured_output)
    view = assess(row, label, receipt, build, profile, output_cap=output_cap, structured_output=structured_output)
    verify_gateway_sources(build, Path(__file__).resolve().parents[1])
    caps = view["capabilities"]
    if caps is None:
        raise ValueError("missing required guarded route evidence")
    return GuardedContract(
        row["model"], view["sessionModel"], fingerprint(route_settings(row)), fingerprint(runtime),
        caps["outputTokens"], tuple(caps["reasoningEfforts"]), "image" in caps["inputModalities"],
        caps["toolImages"], caps["parallelTools"], structured_output, caps["structuredOutput"], caps["compaction"],
        caps["cacheRead"], caps["cacheWrite"],
    )


def compile_offline_probe(row, runtime, *, output_cap):
    """Exercise the core wire contract without creating qualification evidence."""
    if row.get("enabled") is not False or type(output_cap) is not int or output_cap < 1:
        raise ValueError("offline probe requires a disabled route and a positive output limit")
    settings_sha = fingerprint(route_settings(row))
    runtime_sha = fingerprint(runtime)
    revision = fingerprint({"route": settings_sha, "runtime": runtime_sha, "outputTokens": output_cap})
    default_effort = row.get("reasoning_effort")
    return GuardedContract(
        row["model"], row["model"][:62] + ".p" + revision, settings_sha, runtime_sha,
        output_cap, (default_effort,) if default_effort else (), user_images=False,
        tool_images=False, parallel_tools=False, structured_output_requested=False,
        structured_output=False, compaction=False, cache_reads=False, cache_writes=False,
        probe_only=True,
    )


def runtime_profile_for_review(runtime, *, structured_output):
    # Structured output is an operator offer, even if the eventual evidence disallows it.
    return {**runtime, "structuredOutputRequested": structured_output}


def passed(result, *, numeric=False):
    if not isinstance(result, dict):
        raise ValueError("invalid route capability result")
    status = result.get("status")
    fields = {"status"}
    if status in ("passed", "failed"):
        fields.add("evidenceSha256")
        if not is_digest(result.get("evidenceSha256")):
            raise ValueError("capability result lacks reviewed evidence identity")
        if status == "passed" and numeric:
            fields.add("tokens")
            if type(result.get("tokens")) is not int or not 1 <= result["tokens"] <= 2**31 - 1:
                raise ValueError("invalid measured token boundary")
    elif status != "unverified":
        raise ValueError("invalid route capability status")
    if set(result) != fields:
        raise ValueError("unexpected data in capability evidence")
    return status == "passed"


def assess(row, label, receipt, build, runtime_profile, *, output_cap, structured_output=False):
    revision = pair_revision(build)
    profile = route_profile(row, runtime_profile)
    if (not isinstance(receipt, dict)
            or set(receipt) != {"schema", "probe", "pairRevision", "routeProfile", "results", "efforts"}
            or receipt["schema"] != SCHEMA or receipt["probe"] != "approved-synthetic-live-upstream"
            or receipt["pairRevision"] != revision or receipt["routeProfile"] != profile):
        raise ValueError("route evidence does not match the packaged client and route")
    results = receipt["results"]
    if not isinstance(results, dict) or set(results) - set(REQUIRED + OPTIONAL):
        raise ValueError("unknown route capability")
    supported = {name for name, value in results.items()
                 if passed(value, numeric=name in ("output_limit", "context_limit"))}
    if "output_limit" in supported and results["output_limit"]["tokens"] != output_cap:
        supported.remove("output_limit")
    levels = row.get("reasoning_efforts", [row["reasoning_effort"]] if row["reasoning_effort"] else [])
    efforts = receipt["efforts"]
    if not isinstance(efforts, dict) or set(efforts) - set(levels):
        raise ValueError("unexpected reasoning effort evidence")
    supported_efforts = {level for level, value in efforts.items() if passed(value)}
    missing = [name for name in REQUIRED if name not in supported]
    default = row["reasoning_effort"]
    if default and default not in supported_efforts:
        missing.append("default_effort")
    caps = None if missing else {
        "inputModalities": ["text", "image"] if "user_images" in supported
            and "image" in row.get("input_modalities", []) else ["text"],
        "toolImages": "tool_images" in supported,
        "parallelTools": row.get("parallel_tool_calls") is True and "parallel_tools" in supported,
        "structuredOutput": structured_output and "structured_output" in supported,
        "compaction": "compaction" in supported,
        "outputTokens": output_cap,
        "contextTokens": results["context_limit"]["tokens"] if "context_limit" in supported else None,
        "cacheRead": "cache_read" in supported,
        "cacheWrite": "cache_write" in supported,
        "reasoningEfforts": [level for level in levels if level in supported_efforts],
        "defaultReasoningEffort": default,
    }
    return {
        "schema": "rost/gateway-candidate-capabilities/v1",
        "route": row["model"],
        "label": label,
        "sessionModel": session_model(row["model"], profile, caps) if caps is not None else None,
        "qualificationRevision": fingerprint(receipt),
        "evidenceReady": not missing,
        "missing": missing,
        "capabilities": caps,
    }
