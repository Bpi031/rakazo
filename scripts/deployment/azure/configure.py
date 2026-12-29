"""Create a new private, loopback-only deployment; never overwrite existing secrets."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "runtime"))
from inference_gateway import load_routes


def configure(out, base, models, license_path, admin_email, postgres_image, credential=None, *, team_data=None, storage_control=None,
              provider="azure", upstream_model=None, reasoning_effort=None, endpoint_fallbacks=False, buffered_responses=False,
              public_origin=None, computer_default_mode="team", max_computers_per_user=0,
              max_computers_per_space=0, hospital_workflows=False):
    host = None
    if type(hospital_workflows) is not bool:
        raise ValueError("hospital workflows must be a boolean")
    if computer_default_mode not in ("team", "dedicated"):
        raise ValueError("default computer mode must be team or dedicated")
    for name, limit in (("user", max_computers_per_user), ("space", max_computers_per_space)):
        if type(limit) is not int or not 0 <= limit <= (1 << 53) - 1:
            raise ValueError(f"max computers per {name} must be a nonnegative safe integer")
    if public_origin is not None:
        label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
        match = re.fullmatch(r"https://(" + label + r"(?:\." + label + r")+)", public_origin)
        if not match or len(match[1]) > 253:
            raise ValueError("public origin must be one canonical HTTPS hostname without a path, port or credentials")
        host = match[1]
    if type(endpoint_fallbacks) is not bool or (endpoint_fallbacks and provider != "openrouter"):
        raise ValueError("endpoint failover is an explicit OpenRouter setting")
    if type(buffered_responses) is not bool or (buffered_responses and provider != "requesty"):
        raise ValueError("buffered Responses is an explicit Requesty setting")
    if not models or len(set(models)) != len(models) or len(models) > 4:
        raise ValueError("one to four distinct deployment names required")
    if not re.fullmatch(r"postgres(?::16(?:-[a-z0-9.-]+)?)?@sha256:[a-f0-9]{64}", postgres_image):
        raise ValueError("pin an actual postgres:16 repository digest")
    if not re.fullmatch(r"[^\s,@=]+@[^\s,@=]+\.[^\s,@=]+", admin_email):
        raise ValueError("one administrator email required")
    if not re.fullmatch(r"/[A-Za-z0-9_/.-]+", str(license_path)) or ".." in Path(license_path).parts:
        raise ValueError("absolute VM license path required")
    if out.exists() or out.is_symlink(): raise ValueError("new deployment directory required")
    if (team_data is None) != (storage_control is None): raise ValueError("both team data and quota control roots required")
    for root in (team_data, storage_control):
        if root is not None and (not re.fullmatch(r"/[A-Za-z0-9_/-]+", str(root)) or ".." in Path(root).parts or str(root) == "/"):
            raise ValueError("absolute operator-managed team roots required")
    document = {"schema": "rost/foundry-routes/v1", "routes": [
        {"model": model, "base_url": base.rstrip("/"), "credential_file": "/run/secrets/foundry_key",
         "auth_header": "api-key", "enabled": False} for model in models]}
    if provider != "azure" or upstream_model is not None or reasoning_effort is not None:
        if provider not in ("azure", "openrouter", "requesty"): raise ValueError("unsupported inference provider")
        if provider in ("openrouter", "requesty") and (len(models) != 1 or not upstream_model):
            raise ValueError("router provider requires one local alias and an exact upstream model")
        document["schema"] = "rost/inference-routes/v2"
        for row in document["routes"]:
            row.update(provider=provider, upstream_model=upstream_model or row["model"], reasoning_effort=reasoning_effort)
            if provider in ("openrouter", "requesty"): row["auth_header"] = "Authorization"
            if endpoint_fallbacks: row["endpoint_fallbacks"] = True
            if buffered_responses: row["buffered_responses"] = True
    # Validate before creating a partially configured deployment.
    import tempfile
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "routes.json"; path.write_text(json.dumps(document)); load_routes(path)
    key = ""
    if credential is not None:
        key = Path(credential).read_text().strip()
        if not key or "\n" in key or "\r" in key: raise ValueError("invalid credential file")
    out.mkdir(parents=True, mode=0o700)
    for name in ("config", "secrets", "data", "storage-control", "evidence"): (out / name).mkdir(mode=0o750)
    values = {"POSTGRES_IMAGE": postgres_image, "POSTGRES_PASSWORD": secrets.token_hex(32),
              "SANDBOX_SUPERVISOR_TOKEN": secrets.token_hex(32), "SCREEN_PROXY_SECRET": secrets.token_hex(32),
              "CODEX_DEPLOYMENTS": ",".join(models), "ROST_GUROBI_LICENSE_HOST": str(license_path),
              "RAKAZO_COMPUTER_MEMORY": "32g", "RAKAZO_COMPUTER_CPUS": "8",
              "COMPUTER_DEFAULT_MODE": computer_default_mode,
              "SANDBOX_MAX_COMPUTERS_PER_USER": str(max_computers_per_user),
              "SANDBOX_MAX_COMPUTERS_PER_SPACE": str(max_computers_per_space),
              "TEAM_MANAGEMENT_ENABLED": "1" if team_data is not None else "0",
              "TEAM_MESSAGING_ENABLED": "1",
              "HOSPITAL_WORKFLOWS_ENABLED": "true" if hospital_workflows else "false",
              "ROST_DATA_ROOT": str(team_data or out.absolute() / "data"),
              "ROST_STORAGE_CONTROL_ROOT": str(storage_control or out.absolute() / "storage-control")}
    origin = public_origin or "http://127.0.0.1:5173"
    if host:
        values["RAKAZO_HOST"] = host
    app = {"BETTER_AUTH_SECRET": secrets.token_hex(32), "ENCRYPTION_KEY": secrets.token_hex(32),
           "BETTER_AUTH_URL": origin, "WEB_ORIGIN": origin,
           "API_URL": origin, "AUTH_PASSWORD_ENABLED": "true",
           "SIGNUPS_ENABLED": "true", "SIGNUP_ALLOWLIST": admin_email, "SECRET_STORE": "encrypted",
           "SANDBOX_SUPERVISOR_TOKEN": values["SANDBOX_SUPERVISOR_TOKEN"],
           "SCREEN_PROXY_SECRET": values["SCREEN_PROXY_SECRET"], "SANDBOX_IDLE_MS": "0",
           "CODEX_DEFAULT_MODEL": models[0], "PI_RECORD_SESSIONS": "false",
           "CLOUD_AGENT_PROVIDER": "none", "MESSAGING_OPEN_SIGNUP": "false"}
    for path, body in ((out / ".env", values), (out / "config/app.env", app)):
        path.write_text("".join(f"{name}={value}\n" for name, value in body.items())); path.chmod(0o640)
    (out / "config/routes.json").write_text(json.dumps(document, indent=2) + "\n")
    (out / "config/routes.json").chmod(0o640)
    for name, value in (("capability_key", secrets.token_hex(32)), ("foundry_key", key)):
        path = out / "secrets" / name; path.write_text(value + "\n"); path.chmod(0o640)
    shutil.copyfile(HERE / "compose.yaml", out / "compose.yaml")
    (out / "DEPLOYMENT_STATUS.json").write_text(json.dumps({"status": "configured_routes_disabled",
        "release_qualified": False, "multi_tenant_qualified": False, "license_verified": False,
        "provider_verified": False, "storage_quota_enforced": False}, indent=2) + "\n")
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--foundry-base-url", "--inference-base-url", dest="foundry_base_url", required=True)
    parser.add_argument("--provider", choices=("azure", "openrouter", "requesty"), default="azure")
    parser.add_argument("--upstream-model", help="Exact upstream model; local --deployment remains the capability alias")
    parser.add_argument("--reasoning-effort", choices=("minimal", "low", "medium", "high"))
    parser.add_argument("--endpoint-fallbacks", action="store_true", help="Allow OpenRouter endpoint failover for the exact pinned model, never another model/provider API")
    parser.add_argument("--buffered-responses", action="store_true", help="Requesty-only: frame a fully completed Responses reply as SSE; no partial tool calls or retries")
    parser.add_argument("--deployment", action="append", required=True)
    parser.add_argument("--license", type=Path, required=True)
    parser.add_argument("--admin-email", required=True)
    parser.add_argument("--public-origin", help="Canonical HTTPS browser/auth origin; the Compose listener remains loopback")
    parser.add_argument("--postgres-image", required=True)
    parser.add_argument("--credential-file", type=Path)
    parser.add_argument("--hospital-workflows", action="store_true",
                        help="Offer hospital app installation and its worker tools in this deployment")
    parser.add_argument("--team-data", type=Path, help="Existing host XFS project-quota root; never formatted by this command")
    parser.add_argument("--computer-default-mode", choices=("team", "dedicated"), default="team",
                        help="Computer mode for new bots that do not choose one")
    parser.add_argument("--max-computers-per-user", type=int, default=0, metavar="N",
                        help="Cap computer records backing live bots per user; 0 leaves it unset")
    parser.add_argument("--max-computers-per-space", type=int, default=0, metavar="N",
                        help="Cap provisioned Docker computers per space; 0 leaves it unset")
    parser.add_argument("--storage-control", type=Path, help="Root-owned host broker control directory")
    args = parser.parse_args(); os.umask(0o077)
    configure(args.out, args.foundry_base_url, args.deployment, args.license, args.admin_email,
              args.postgres_image, args.credential_file, team_data=args.team_data, storage_control=args.storage_control,
              provider=args.provider, upstream_model=args.upstream_model, reasoning_effort=args.reasoning_effort,
              endpoint_fallbacks=args.endpoint_fallbacks, buffered_responses=args.buffered_responses,
              public_origin=args.public_origin, computer_default_mode=args.computer_default_mode,
              max_computers_per_user=args.max_computers_per_user, max_computers_per_space=args.max_computers_per_space,
              hospital_workflows=args.hospital_workflows)
    print(f"Configured {args.out}; inference remains disabled until explicit qualification.")


if __name__ == "__main__": main()
