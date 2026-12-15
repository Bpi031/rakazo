"""Reopen operator-approved evidence at startup; staged only, no implicit route switch."""

from dataclasses import dataclass
from pathlib import Path
import re

from .qualification import (assess, compile_contract, fingerprint, is_digest, pair_revision, read_evidence,
                            runtime_profile_for_review)


SCHEMA = "rost/gateway-guarded-activation/v1"
MODE = "isolated-synthetic"
PROXY_CHECKS = ("packaged_worker", "early_text", "validated_terminal", "disconnect_drains", "no_replay")
FILE_ENV = "ROST_GUARDED_ACTIVATION_FILE"
DIGEST_ENV = "ROST_GUARDED_ACTIVATION_SHA256"
TARGET_ENV = "ROST_GUARDED_TARGET"
MOUNTED_FILE = "/etc/rost/guarded/activation.json"


@dataclass(frozen=True)
class Activation:
    target: str
    digest: str
    contracts: tuple
    views: tuple
    images: dict
    pair_revision: str
    proxy_revision: str


def load_activation(path, digest, target, routes, budgets, runtime, *, default_output):
    if not isinstance(target, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,62}", target):
        raise ValueError("invalid guarded deployment target")
    path = Path(path)
    if not path.is_absolute() or path.parent.is_symlink():
        raise ValueError("guarded evidence requires a private absolute directory")
    approved = read_evidence(path, digest)
    if (not isinstance(approved, dict) or set(approved) != {
            "schema", "mode", "target", "registry", "build", "proxy", "routes"
            } or approved["schema"] != SCHEMA or approved["mode"] != MODE or approved["target"] != target
            or approved["registry"] != fingerprint(routes)):
        raise ValueError("guarded activation does not match this isolated target and registry")
    selected = approved["routes"]
    if not isinstance(selected, dict) or not 1 <= len(selected) <= 4 or set(selected) - routes.keys():
        raise ValueError("unapproved guarded candidate selection")

    def blob(sha):
        if not is_digest(sha):
            raise ValueError("invalid guarded evidence reference")
        return read_evidence(path.parent / (sha + ".json"), sha)

    build = blob(approved["build"])
    revision = pair_revision(build)
    proxy = blob(approved["proxy"])
    if (not isinstance(proxy, dict)
            or set(proxy) != {"schema", "target", "pairRevision", "proxyRevision", "synthetic", "checks"}
            or proxy["schema"] != "rost/gateway-proxy-smoke/v1" or proxy["target"] != target
            or proxy["pairRevision"] != revision or not is_digest(proxy["proxyRevision"])
            or proxy["synthetic"] is not True or not isinstance(proxy["checks"], dict)
            or set(proxy["checks"]) != set(PROXY_CHECKS)
            or any(value is not True for value in proxy["checks"].values())):
        raise ValueError("missing packaged proxy and disconnect proof for this target")
    views, contracts = [], []
    used = set(routes)
    for name, selection in selected.items():
        row = routes[name]
        if (not isinstance(selection, dict) or set(selection) != {"receipt", "structuredOutput"}
                or type(selection["structuredOutput"]) is not bool
                or row.get("guarded_responses") is not True or row.get("enabled") is not False):
            raise ValueError("guarded activation requires a disabled reviewed route")
        receipt = blob(selection["receipt"])
        results = receipt.get("results") if isinstance(receipt, dict) else None
        result = results.get("same_proxy") if isinstance(results, dict) else None
        if not isinstance(result, dict) or result.get("evidenceSha256") != approved["proxy"]:
            raise ValueError("route proof does not use the approved proxy evidence")
        profile = {**runtime, "budget": budgets.get(name, {})}
        structured = selection["structuredOutput"]
        output_cap = row.get("max_output_tokens", default_output)
        contract = compile_contract(row, name, receipt, build, profile,
                                    output_cap=output_cap, structured_output=structured)
        if contract.session_model in used:
            raise ValueError("conflicting guarded session identity")
        used.add(contract.session_model)
        contracts.append(contract)
        views.append(assess(row, name, receipt, build,
                            runtime_profile_for_review(profile, structured_output=structured),
                            output_cap=output_cap, structured_output=structured))
    images = {name: build["images"][name]["id"] for name in ("app", "gateway", "computer")}
    return Activation(target, digest, tuple(contracts), tuple(views), images, revision, proxy["proxyRevision"])


def configured_activation(env, routes, budgets, runtime, *, default_output):
    fields = (FILE_ENV, DIGEST_ENV, TARGET_ENV)
    if not any(name in env for name in fields):
        return None
    if not all(env.get(name) for name in fields):
        raise ValueError("partial guarded activation configuration")
    return load_activation(*(env[name] for name in fields), routes, budgets, runtime, default_output=default_output)
