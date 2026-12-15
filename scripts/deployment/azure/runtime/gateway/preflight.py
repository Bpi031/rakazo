"""Read-only checks for one isolated, disposable staging stack."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time

from .qualification import fingerprint, is_digest, read_evidence


ROLES = {"api": "app", "worker": "app", "inference": "gateway", "computer": "computer"}
CONTAINER_FIELDS = ("Id", "Image", "State.Status", "State.StartedAt", "RestartCount")
LABELS = ("rost.gateway.isolated-target", "rost.gateway.fixture-role", "com.docker.compose.project")
PROOFS = {
    "checkpoint": ("old_chat_reopened", "same_scope_checkpoint_restored", "foreign_scope_rejected"),
    "recovery": ("same_owned_job", "no_duplicate_solve", "independent_validation", "saved_workbook_readback",
                 "one_authenticated_delivery"),
    "rollback": ("backup_restored", "signing_key_retained", "quota_preserved", "legacy_routes_retained",
                 "licensed_computers_unchanged", "owned_jobs_unchanged"),
}


def image_id(value):
    return isinstance(value, str) and value.startswith("sha256:") and is_digest(value[7:])


def proxy_revision(path):
    path = Path(path)
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("use the rendered proxy configuration in a regular private file")
    with path.open("rb") as stream:
        data = stream.read(2 * 1024**2 + 1)
    if not data or len(data) > 2 * 1024**2:
        raise ValueError("empty or oversized proxy configuration")
    return hashlib.sha256(data).hexdigest()


def inspect_isolated(socket_path, target, containers, approved_images, *, run=subprocess.run):
    socket_path = Path(socket_path)
    if not socket_path.is_absolute() or not socket_path.is_socket():
        raise ValueError("an explicit local Docker Unix socket is required")
    if (not isinstance(containers, dict) or set(containers) != ROLES.keys()
            or any(not is_digest(value) for value in containers.values())
            or len(set(containers.values())) != len(ROLES)):
        raise ValueError("supply one full container ID for each isolated role")
    # Select only identity fields. A full inspect result contains environment secrets.
    template = "\t".join([
        "{{json ." + field + "}}" for field in CONTAINER_FIELDS
    ] + [
        "{{json (index .Config.Labels " + json.dumps(label) + ")}}" for label in LABELS
    ])
    cmd = ["docker", "--host", "unix://" + str(socket_path.resolve(strict=True))]
    env = {"PATH": os.environ.get("PATH", os.defpath)}

    def docker(args):
        try:
            result = run([*cmd, *args], env=env, stdin=subprocess.DEVNULL, capture_output=True,
                         timeout=10, check=True)
            if len(result.stdout) > 8192:
                raise ValueError("unexpected Docker identity response size")
            return result.stdout.decode().splitlines()
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise ValueError("could not inspect isolated image identity") from exc

    rows = docker(["container", "inspect", "--format", template, *[containers[role] for role in ROLES]])
    images, seen = {}, set()
    if len(rows) != len(ROLES):
        raise ValueError("incomplete isolated container identity")
    for expected_role, row in zip(ROLES, rows):
        try:
            instance, image, state, started, restarts, bound, role, project = [
                json.loads(field) for field in row.split("\t")]
        except (ValueError, RecursionError) as exc:
            raise ValueError("malformed isolated container identity") from exc
        if (role != expected_role or instance != containers[expected_role] or bound != target
                or state != "running" or (expected_role != "computer" and project != target)
                or (expected_role == "computer" and project not in ("", None, target))):
            raise ValueError("container is not a running member of the isolated target")
        if (not isinstance(started, str) or not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z", started)
                or type(restarts) is not int or restarts < 0):
            raise ValueError("invalid container start identity")
        if not image_id(image) or image != approved_images[ROLES[expected_role]]:
            raise ValueError("observed image is not the reviewed packaged image")
        if image not in seen:
            platforms = docker(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image])
            if platforms != ["linux/amd64"]:
                raise ValueError("isolated proof requires the packaged AMD64 platform")
            seen.add(image)
        images[expected_role] = {"container": instance, "image": image, "startedAt": started, "restarts": restarts}
    return images


def staging_subject(preview, proxy_path, observed):
    proxy_sha = proxy_revision(proxy_path)
    if proxy_sha != preview["proxyRevision"]:
        raise ValueError("rendered proxy differs from reviewed evidence")
    identity = fingerprint(observed)
    catalog = fingerprint({key: preview[key] for key in ("composeEnv", "appEnv", "inferenceEnv")})
    return {"target": preview["target"], "pairRevision": preview["pairRevision"], "proxyRevision": proxy_sha,
            "instanceRevision": identity, "catalogRevision": catalog}


def verify_gates(path, digest, preview, proxy_path, observed, *, now=None):
    now = int(time.time()) if now is None else now
    approved = read_evidence(path, digest)
    subject = staging_subject(preview, proxy_path, observed)
    if (not isinstance(approved, dict) or set(approved) !=
            {"schema", "subject", "observedAt", "drain", "proofs"}
            or approved["schema"] != "rost/gateway-staging-gates/v1" or approved["subject"] != subject):
        raise ValueError("staging evidence does not match the observed stack and catalog")
    if type(approved["observedAt"]) is not int or not 0 <= now - approved["observedAt"] <= 300:
        raise ValueError("staging drain observation is stale or in the future")
    drain = approved["drain"]
    if (not isinstance(drain, dict) or set(drain) != {"activeInferenceRequests", "activeAgentTurns"}
            or any(type(value) is not int or value != 0 for value in drain.values())):
        raise ValueError("staging inference has not drained")
    proofs = approved["proofs"]
    if not isinstance(proofs, dict) or set(proofs) != PROOFS.keys():
        raise ValueError("missing checkpoint, owned recovery or rollback proof")
    for kind, checks in PROOFS.items():
        expected = proofs[kind]
        if not is_digest(expected):
            raise ValueError("invalid staged proof reference")
        proof = read_evidence(Path(path).parent / (expected + ".json"), expected)
        if (not isinstance(proof, dict) or set(proof) != {"schema", "kind", "subject", "checks"}
                or proof["schema"] != "rost/gateway-staging-proof/v1" or proof["kind"] != kind
                or proof["subject"] != subject or not isinstance(proof["checks"], dict)
                or set(proof["checks"]) != set(checks) or any(value is not True for value in proof["checks"].values())):
            raise ValueError(f"unverified isolated {kind} proof")
    return {"schema": "rost/gateway-staging-preflight/v1", "target": preview["target"],
            "evidenceMatches": True, "rolloutAuthorized": False, "productionTouched": False}
