"""Validate immutable release identities and sign their exact bytes offline."""

import json
from pathlib import Path
import re
import subprocess
import tempfile

from release_package import COMMIT, SHA, distinct_object


SCHEMA = "rost/rakazo-release/v1"
IMAGE = re.compile(r"[a-z0-9.-]+(?::[0-9]{1,5})?/[a-z0-9_-]+(?:/[a-z0-9_.-]+)*@sha256:[0-9a-f]{64}")
ROLES = {"app", "supervisor", "inference", "member", "manager"}
CHECKS = {"app-regression", "member-office", "member-isolation", "codex-protocol", "native-roster", "gateway-unit"}


def build_manifest(rakazo, build, package, images, checks):
    value = {"schema": SCHEMA, "platform": "linux/amd64", "rakazo_commit": rakazo,
             "packaging_commit": build, "rost": package, "images": images, "checks": sorted(checks)}
    validate(value)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode() + b"\n"


def validate(doc):
    if (not isinstance(doc, dict) or set(doc) != {"schema", "platform", "rakazo_commit", "packaging_commit", "rost", "images", "checks"}
            or doc["schema"] != SCHEMA or doc["platform"] != "linux/amd64"
            or any(not isinstance(doc[k], str) or not COMMIT.fullmatch(doc[k]) for k in ("rakazo_commit", "packaging_commit"))
            or doc["checks"] != sorted(CHECKS)):
        raise ValueError("unsupported or unqualified release manifest")
    rost = doc["rost"]
    if (not isinstance(rost, dict) or set(rost) != {"version", "source_commit", "archive_sha256", "platform"}
            or rost["platform"] != doc["platform"]
            or not isinstance(rost["source_commit"], str) or not COMMIT.fullmatch(rost["source_commit"])
            or not isinstance(rost["archive_sha256"], str) or not SHA.fullmatch(rost["archive_sha256"])
            or not isinstance(rost["version"], str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?", rost["version"])):
        raise ValueError("invalid Rost release identity")
    images = doc["images"]
    if (not isinstance(images, dict) or set(images) != ROLES
            or any(not isinstance(ref, str) or not IMAGE.fullmatch(ref) or len(ref) > 256
                   or ref.split("@", 1)[0].rsplit("/", 1)[-1] != role for role, ref in images.items())
            or len({ref.split("@", 1)[0].rsplit("/", 1)[0] for ref in images.values()}) != 1):
        raise ValueError("each image must have an immutable digest in the release namespace")
    return doc


def decode(content):
    return validate(json.loads(content, object_pairs_hook=distinct_object))


def bounded(path, limit):
    with path.open("rb") as stream:
        body = stream.read(limit + 1)
    if not 0 < len(body) <= limit:
        raise ValueError("invalid release artifact size")
    return body


def sign(content, key):
    decode(content)
    with tempfile.TemporaryDirectory(prefix="rakazo-sign-") as directory:
        path = Path(directory) / "manifest"
        path.write_bytes(content)
        result = subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", str(key), "-in", str(path)],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
    if result.returncode or len(result.stdout) != 64:
        raise ValueError("release signing failed; expected an Ed25519 private key")
    return result.stdout


def load_signed(path, public_key):
    content = bounded(path, 16 * 1024)
    signature = bounded(path.with_suffix(path.suffix + ".sig"), 64)
    with tempfile.TemporaryDirectory(prefix="rakazo-verify-") as directory:
        candidate = Path(directory) / "manifest"
        sig = candidate.with_suffix(".sig")
        candidate.write_bytes(content)
        sig.write_bytes(signature)
        check = subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", str(public_key),
                                "-in", str(candidate), "-sigfile", str(sig)], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if len(signature) != 64 or check.returncode:
        raise ValueError("release signature did not verify")
    return decode(content), content
