"""Validate an operator-only model registry; install keys outside images and user spaces."""
from __future__ import annotations
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

RUNTIME = Path(__file__).resolve().parent / "runtime"
sys.path.insert(0, str(RUNTIME))
from inference_gateway import MAX_OUTPUT, guarded_runtime_profile, load_routes
from gateway.activation import DIGEST_ENV, FILE_ENV, MOUNTED_FILE, TARGET_ENV, load_activation
from gateway.metrics import summarize_backup
from gateway.preflight import inspect_isolated, staging_subject, verify_gates
from gateway.qualification import (assess, pair_revision, read_evidence, route_profile,
                                   runtime_profile_for_review, verify_gateway_sources)
from gateway.rollback import review_backup


def valid_key(key):
    return bool(key) and len(key) <= 16384 and all(33 <= ord(char) <= 126 for char in key)


def prepare(document):
    if (not isinstance(document, dict) or not {"schema", "default_model", "models"} <= set(document)
            or set(document) - {"schema", "default_model", "models", "budgets", "native_output_schemas"}
            or document["schema"] != "rost/managed-models/v1" or not isinstance(document["models"], list)
            or not 1 <= len(document["models"]) <= 4):
        raise ValueError("invalid managed model registry")
    routes = []; labels = {}; sources = {}
    for original in document["models"]:
        if not isinstance(original, dict): raise ValueError("invalid model")
        row = dict(original)
        label = row.pop("label", None); source = row.pop("credential_source", None); secret = row.pop("secret_name", None)
        if (not isinstance(label, str) or not label.strip() or not re.fullmatch(r"[A-Za-z0-9 ._()+/-]{1,100}", label)
                or not isinstance(secret, str) or not re.fullmatch(r"[a-z0-9_-]{1,64}", secret)):
            raise ValueError("invalid public label or secret name")
        if source is not None and (not isinstance(source, str) or not Path(source).is_absolute()):
            raise ValueError("credential_source must be an absolute operator file path")
        if secret in sources and sources[secret] != source: raise ValueError("conflicting secret sources")
        sources[secret] = source
        if "auth_header" in row or "credential_file" in row: raise ValueError("use secret_name, not raw route credentials")
        row.update(credential_file="/run/secrets/" + secret,
                   auth_header="api-key" if row.get("provider") == "azure" else "Authorization")
        routes.append(row)
        if row.get("enabled") is True: labels[row.get("model")] = label
    registry = {"schema": "rost/inference-routes/v2", "routes": routes}
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "routes.json"; path.write_text(json.dumps(registry)); load_routes(path)
    if document["default_model"] not in labels: raise ValueError("default must be an enabled route")
    structured = document.get('native_output_schemas', {})
    schema_candidates = set(labels) | {row["model"] for row in routes if row.get("guarded_responses")}
    if (not isinstance(structured, dict) or set(structured) - schema_candidates
            or any(type(value) is not bool for value in structured.values())):
        raise ValueError('invalid native output-schema capabilities')
    if any(row.get('upstream_api') == 'chat_completions' and structured.get(row['model']) is True for row in routes):
        raise ValueError('Chat compatibility does not support native output schemas')
    budgets = document.get("budgets", {})
    if not isinstance(budgets, dict) or set(budgets) - {row["model"] for row in routes}: raise ValueError("unknown model budget")
    from inference_gateway import Ledger
    with tempfile.TemporaryDirectory() as directory: Ledger(Path(directory) / "check.sqlite", model_limits=budgets)
    return registry, labels, sources


def guarded_candidate(document, candidate, build_path, build_digest):
    registry, _, _ = prepare(document)
    row = next((row for row in registry["routes"] if row["model"] == candidate), None)
    if row is None or row.get("guarded_responses") is not True or row["enabled"]:
        raise ValueError("select one disabled guarded Responses candidate")
    build = read_evidence(build_path, build_digest)
    revision = pair_revision(build)
    verify_gateway_sources(build, RUNTIME)
    original = next(row for row in document["models"] if row["model"] == candidate)
    structured = document.get("native_output_schemas", {}).get(candidate) is True
    profile = runtime_profile_for_review(
        {**guarded_runtime_profile(), "budget": document.get("budgets", {}).get(candidate, {})},
        structured_output=structured)
    return row, original["label"], build, revision, profile


def review_guarded_candidate(document, candidate, build_path, build_digest, receipt_path, receipt_digest):
    row, label, build, _, profile = guarded_candidate(document, candidate, build_path, build_digest)
    receipt = read_evidence(receipt_path, receipt_digest)
    return assess(row, label, receipt, build, profile, output_cap=row.get("max_output_tokens", MAX_OUTPUT),
                  structured_output=profile["structuredOutputRequested"])


def catalog_env(registry, document, labels, guarded_views=()):
    labels = dict(labels)
    active = [row for row in registry["routes"] if row["enabled"]]
    by_name = {row["model"]: row for row in registry["routes"]}
    offers = {row["model"]: row["label"] for row in document["models"]}
    processor_names = {"requesty": "Requesty", "openrouter": "OpenRouter", "azure": "Microsoft Azure Foundry", "openai": "OpenAI"}

    def processor(row):
        name = processor_names[row["provider"]]
        return name + (" / " + row["upstream_model"].split("/")[0]
                       if row["provider"] in ("requesty", "openrouter") else "")

    processors = {row["model"]: processor(row) for row in active}
    reasoning = {row["model"]: {"levels": row["reasoning_efforts"], "default": row["reasoning_effort"]}
                 for row in active if "reasoning_efforts" in row}
    structured = {**{model: value for model, value in document.get("native_output_schemas", {}).items() if model in labels},
                  **{row["model"]: False for row in active if row.get("upstream_api") == "chat_completions"}}
    modalities = {row["model"]: row.get("input_modalities", ["text"]) for row in active}
    caps = {}
    for view in guarded_views:
        name, alias, qualified = view["route"], view["sessionModel"], view["capabilities"]
        if qualified is None or alias in labels:
            raise ValueError("invalid guarded catalog projection")
        labels[alias] = offers[name]
        processors[alias] = processor_names[by_name[name]["provider"]]
        modalities[alias] = qualified["inputModalities"]
        structured[alias] = qualified["structuredOutput"]
        if qualified["reasoningEfforts"]:
            reasoning[alias] = {"levels": qualified["reasoningEfforts"], "default": qualified["defaultReasoningEffort"]}
        caps[alias] = qualified
    encoded = {"CODEX_MODEL_LABELS": labels, "CODEX_MODEL_REASONING": reasoning,
               "CODEX_MODEL_STRUCTURED_OUTPUTS": structured, "CODEX_MODEL_MODALITIES": modalities,
               "CODEX_MODEL_PROCESSORS": processors}
    return {"CODEX_DEPLOYMENTS": ",".join(labels)}, {
        "CODEX_DEFAULT_MODEL": document["default_model"],
        **{key: json.dumps(value, separators=(",", ":")) for key, value in encoded.items()},
    }, caps


def preview_guarded_activation(document, path, digest, target):
    registry, labels, _ = prepare(document)
    routes = {row["model"]: row for row in registry["routes"]}
    budgets = document.get("budgets", {})
    activation = load_activation(path, digest, target, routes, budgets, guarded_runtime_profile(),
                                 default_output=MAX_OUTPUT)
    for view, contract in zip(activation.views, activation.contracts):
        # A capability may be unverified, but the underlying operator offer must not drift.
        structured = document.get("native_output_schemas", {}).get(view["route"]) is True
        if contract.structured_output_requested is not structured:
            raise ValueError("approved structured-output offer differs from the model configuration")
    compose_env, app_env, caps = catalog_env(registry, document, labels, activation.views)
    return {"schema": "rost/guarded-staging-preview/v1", "target": activation.target,
            "approvedImages": activation.images, "pairRevision": activation.pair_revision,
            "proxyRevision": activation.proxy_revision, "composeEnv": compose_env, "appEnv": app_env,
            "inferenceEnv": {FILE_ENV: MOUNTED_FILE, DIGEST_ENV: activation.digest, TARGET_ENV: activation.target,
                             "ROST_MODEL_BUDGETS": json.dumps(budgets, separators=(",", ":"))},
            "guardedCapabilities": caps}


def install(deployment, document):
    deployment = Path(deployment).resolve(strict=True)
    registry, labels, sources = prepare(document)
    targets = [deployment / name for name in (".env", "config/app.env", "config/routes.json")]
    if any(not path.is_file() or path.is_symlink() for path in targets): raise ValueError("existing regular deployment configuration required")
    secret_dir = deployment / "secrets"
    if secret_dir.is_symlink() or not secret_dir.is_dir(): raise ValueError("regular operator secret directory required")
    pending = {}
    for row in registry["routes"]:
        name = Path(row["credential_file"]).name; target = secret_dir / name; source = sources[name]
        if target.is_symlink(): raise ValueError("secret links are not permitted")
        if source is not None:
            src = Path(source)
            if src.is_symlink() or not src.is_file() or src.stat().st_size > 16384: raise ValueError("invalid credential file")
            key = src.read_text().strip()
            if not valid_key(key): raise ValueError("invalid credential bytes")
            if target.exists() and target.read_text().strip() != key: raise ValueError("refusing to overwrite an existing provider key")
            pending[name] = key + "\n"
        elif row["enabled"]:
            if not target.is_file() or target.stat().st_size > 16384: raise ValueError("enabled route needs its operator secret file")
            key = target.read_text().strip()
            if not valid_key(key): raise ValueError("invalid operator secret")
        elif not target.exists(): pending[name] = ""
    extra = deployment / "compose.models.yaml"
    if extra.is_symlink(): raise ValueError("configuration links are not permitted")
    # Validate all inputs before writing; preserve a private rollback copy, never print secrets.
    backup = deployment / "evidence" / ("model-config-" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S-%f"))
    backup.mkdir(parents=True, mode=0o700)
    for path in [*targets, *([extra] if extra.exists() else [])]: shutil.copyfile(path, backup / path.name)
    def update_env(path, updates):
        lines = [line for line in path.read_text().splitlines() if line.split("=", 1)[0] not in updates]
        path.write_text("\n".join([*lines, *(key + "=" + value for key, value in updates.items())]) + "\n")
    compose_env, app_env, _ = catalog_env(registry, document, labels)
    update_env(targets[0], compose_env)
    update_env(targets[1], app_env)
    targets[2].write_text(json.dumps(registry, indent=2) + "\n")
    for name, key in pending.items():
        path = secret_dir / name
        if not path.exists():
            with path.open("x") as stream: stream.write(key)
            path.chmod(0o640)
    extra.write_text(json.dumps({"services": {"inference": {"secrets": sorted(sources),
                                "environment": {"ROST_MODEL_BUDGETS": json.dumps(document.get("budgets", {}), separators=(",", ":"))}}},
                                "secrets": {name: {"file": "./secrets/" + name} for name in sources}}, indent=2) + "\n")
    extra.chmod(0o640)
    return backup


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--deployment", type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--apply", action="store_true", help="Install reviewed files; does not restart any container")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--guarded-subject", metavar="MODEL", help="Print the exact subject for a future qualification")
    mode.add_argument("--review-guarded", metavar="MODEL", help="Review exact-route evidence without enabling a route")
    mode.add_argument("--preview-guarded-activation", type=Path, metavar="APPROVAL_FILE",
                      help="Print the checked gateway and Rakazo settings for an isolated synthetic stack")
    mode.add_argument("--review-rollback-ledger", type=Path, metavar="PRIVATE_LEDGER_BACKUP",
                      help="Check for guarded admissions without granting rollback authority")
    mode.add_argument("--summarize-gateway-timing", type=Path, metavar="PRIVATE_LEDGER_BACKUP",
                      help="Read a timing summary from a consistent private backup, without exposing requests")
    mode.add_argument("--observe-guarded-stack", type=Path, metavar="APPROVAL_FILE",
                      help="Inspect an isolated Docker stack and print its staging evidence subject")
    mode.add_argument("--preflight-guarded-stack", type=Path, metavar="APPROVAL_FILE",
                      help="Compare an isolated Docker stack with fresh operator-approved staging evidence")
    parser.add_argument("--activation-sha256")
    parser.add_argument("--target")
    parser.add_argument("--docker-socket", type=Path)
    parser.add_argument("--staging-containers", type=Path)
    parser.add_argument("--staging-containers-sha256")
    parser.add_argument("--staging-proxy-config", type=Path)
    parser.add_argument("--staging-gates", type=Path)
    parser.add_argument("--staging-gates-sha256")
    parser.add_argument("--build-report", type=Path)
    parser.add_argument("--build-sha256")
    parser.add_argument("--route-receipt", type=Path)
    parser.add_argument("--receipt-sha256")
    args = parser.parse_args(); os.umask(0o027)
    evidence = (args.build_report, args.build_sha256, args.route_receipt, args.receipt_sha256)
    inspection = (args.docker_socket, args.staging_containers, args.staging_containers_sha256, args.staging_proxy_config)
    gates = (args.staging_gates, args.staging_gates_sha256)
    if args.observe_guarded_stack or args.preflight_guarded_stack:
        if (args.deployment or args.apply or any(evidence) or not all(inspection) or not args.config
                or not args.activation_sha256 or not args.target
                or (args.preflight_guarded_stack and not all(gates)) or (args.observe_guarded_stack and any(gates))):
            parser.error("isolated inspection requires config, approval, exact container IDs and local proxy evidence")
        preview = preview_guarded_activation(json.loads(args.config.read_text()),
                                             args.observe_guarded_stack or args.preflight_guarded_stack,
                                             args.activation_sha256, args.target)
        containers = read_evidence(args.staging_containers, args.staging_containers_sha256)
        observed = inspect_isolated(args.docker_socket, preview["target"], containers, preview["approvedImages"])
        if args.preflight_guarded_stack:
            result = verify_gates(*gates, preview, args.staging_proxy_config, observed)
        else:
            result = staging_subject(preview, args.staging_proxy_config, observed)
        print(json.dumps(result, indent=2))
        return
    if any(inspection) or any(gates):
        parser.error("isolated inspection arguments are only for guarded stack observation and preflight")
    if args.summarize_gateway_timing:
        if args.config or args.deployment or args.apply or any(evidence) or args.target or args.activation_sha256:
            parser.error("the timing report only reads a private consistent ledger backup")
        print(json.dumps(summarize_backup(args.summarize_gateway_timing), indent=2))
        return
    if args.review_rollback_ledger:
        if args.config or args.deployment or args.apply or any(evidence) or args.target or args.activation_sha256:
            parser.error("rollback inventory only reads a private, consistent ledger backup")
        result = review_backup(args.review_rollback_ledger)
        print(json.dumps(result, indent=2))
        if result["legacyReader"] != "no_guarded_admission_recorded":
            raise SystemExit(2)
        return
    if args.config is None:
        parser.error("--config is required for model configuration or qualification")
    if args.preview_guarded_activation:
        if args.deployment or args.apply or any(evidence) or not args.activation_sha256 or not args.target:
            parser.error("isolated activation preview requires its approved digest and target; it cannot install")
        result = preview_guarded_activation(json.loads(args.config.read_text()), args.preview_guarded_activation,
                                            args.activation_sha256, args.target)
        print(json.dumps(result, indent=2))
        return
    if args.activation_sha256 or args.target:
        parser.error("activation arguments are only for the isolated activation preview")
    if args.guarded_subject:
        if args.apply or args.deployment or not all(evidence[:2]) or any(evidence[2:]):
            parser.error("guarded subject requires only the packaged build evidence and approved digest")
        row, _, _, revision, profile = guarded_candidate(
            json.loads(args.config.read_text()), args.guarded_subject, *evidence[:2])
        print(json.dumps({"pairRevision": revision, "routeProfile": route_profile(row, profile)}))
        return
    if args.review_guarded:
        if args.apply or args.deployment or not all(evidence):
            parser.error("guarded review requires both evidence files and approved digests; installation is unavailable")
        result = review_guarded_candidate(json.loads(args.config.read_text()), args.review_guarded, *evidence)
        print(json.dumps(result, indent=2))
        if not result["evidenceReady"]:
            raise SystemExit(2)
        return
    if any(evidence) or args.deployment is None:
        parser.error("use --deployment for configuration, or --review-guarded for evidence review")
    document = json.loads(args.config.read_text()); prepare(document)
    if args.apply:
        backup = install(args.deployment, document)
        print("Operator configuration saved; private rollback: " + str(backup))
        print("No containers restarted. Recreate idle inference/api/worker with compose.models.yaml after reviewing active jobs.")
    else: print("Model registry valid. No keys copied or configuration changed.")


if __name__ == "__main__": main()
