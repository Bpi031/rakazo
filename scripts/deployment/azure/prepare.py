"""Freeze allowlisted public sources and an authorized installer into a private build context."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RAKAZO_COMMIT = "6191ad23ac2760687bb74ba23da9af9b276fc20e"
INTEGRATED_CNL_PREVIEWS = {"4dcce6872dbb3a296301569a52c29185ffcd9a76"}
INTEGRATED_CNL_PATCH = "rakazo-preview-cnl-integrated.patch"
PREVIEW_STATUS_MODULE = "packages/adapters/src/codex-gateway-status.mjs"
CODEX_SESSION_SETUP = "packages/adapters/src/providers/agent-cli/codex/session-setup.mjs"
SESSION_MEDIA = "packages/core/src/codex-media.mjs"
# SHA-256 before installation (after the CNL patch). None means new file.
# Never overwrite an upstream change just because the destination name matches.
PREVIEW_GATEWAY_RUNTIME_SOURCES = {
    "infra/sandboxes/supervisor/src/codex-sessions.d.mts": "70b474e6f9c7d7cf19d357390f2b5b69022581ed33e0172a32a65f92a8eef331",
    "infra/sandboxes/supervisor/src/codex-sessions.mjs": "118c4e104081e01e26ba89f6d5c8b10a5a6887c4f4521d98c673bf2a2bec5306",
    "infra/sandboxes/supervisor/src/request-limits.ts": "8cf1cb527e1c46bda740dc10dfe238121451b1ebbf0e000b5d92469db2b9a08f",
    "packages/adapter-kit/src/types.ts": "028f414fbbf250ab71a9fdaff7b3c05d8ccca3a51251e11f3a2c7ca121202c8c",
    "packages/adapters/package.json": "349dab5c02e88ed87629d1e63e9dede77bff517d6de5afce909d06a8eb176ace",
    "packages/adapters/src/codex-gateway-status.mjs": None,
    "packages/adapters/src/codex-inputs.mjs": "86b14fa018de00a49eaa44345e732c2d8ff3e411ee88de15c0d8f3f48b948acc",
    "packages/adapters/src/codex-protocol-wire.mjs": "607cae66de1815e4b17e3a8110b23b9a1fa54e1dd6a52e07b15cda6119323c0b",
    "packages/adapters/src/codex-protocol.mjs": "8b9999cf788604480e8f86b0b24224a0949f3d3fd4269f35c937d1930b41d40d",
    "packages/adapters/src/providers/agent-cli/codex/questions.mjs": None,
    "packages/adapters/src/providers/agent-cli/codex/review.mjs": None,
    CODEX_SESSION_SETUP: None,
    "packages/adapters/src/providers/agent-cli/codex/tool-results.mjs": None,
    "packages/adapters/src/codex-transport.d.mts": "6f5d55da4a8330f66bfd619ec88123a51fcbf983824c1dc54a775f16ae114b60",
    "packages/adapters/src/codex-transport.mjs": "cd8ef4e9ef4a7efc455c550e317429aea8c93ea8bb89cb76f1874c5365f28f50",
    "packages/adapters/src/native-attempt.ts": "bb1d4c12b75b27aa48680ee02a0372a049029c9c50f12b8325500c27ccb9db41",
    "packages/adapters/src/native-protocol.d.mts": "8e5a3a07847df53fab12544cfb56aa9988e2ecf66a208e078edf5766c95c00f2",
    "packages/adapters/src/native-protocol.mjs": "07a26a923b581580c327ab77d16902a3c47a5a591126d5d2aef91761bb3dacbd",
    "packages/adapters/src/providers/cli-model/claude-code/cli.ts": "d62f854c3330a6039b532a7292646b38fea4bdf7b5001eb44726defe30e2034b",
    "packages/adapters/src/providers/cli-model/claude-code/sessions.ts": "20f5edfb8210a8afd2621da2020442c11884c3982e14b2e6bf5bc27f3533e1e8",
    "packages/adapters/src/providers/cli-model/claude-code/stream.ts": "d6f7ab826f96829cc48dffd9884904b6fb99c445817a3b40046a9eb93739a7e5",
    "packages/adapters/src/runs/assembly/run-replies.prompt.ts": "b5ca3b2d261d4d10e633d27b8f5c3eedc7445a906e6c7772bb184ac8ef2fb7b6",
    "packages/adapters/src/runs/turn/run-model-turn.ts": "f3d7f956153618c29018ed0a022ab469d9eb8350e3969f6e7c1903bab22c1231",
    "packages/adapters/src/runs/turn/run-turn-images.ts": "e787c182e52a0d0df21a818478d2d71c79771a134a0ff1bca4c29bb66e55688c",
    "packages/contracts/src/threads/events.ts": "3a1c9de14a88b7abe96a1d2a60a7d161653674e45b21bae49875c7b4ccdc6cfc",
    SESSION_MEDIA: None,
    "packages/core/src/runs/native-run-error.ts": "5494420b9e1f58f687c6d1b75096eca697470db739a4a7d4c0359985816c753d",
    "packages/db/src/index.ts": "17bbe64e51cfae7bff8613b06857c863ca1b5fb93a892bdad6570ad32c9b535a",
    "packages/db/src/threads/thread-steering.ts": "609fa545799345085cf48cd15a023d91ff646dfb932f520337d1dc4a0adf520b",
    "pnpm-lock.yaml": "6644fa7cf44923e682a91d926c66aef71aeff8df62ad46c3011c093b2c349fc7",
}
PROTOCOL_SOURCES = {
    CODEX_SESSION_SETUP,
    "packages/adapters/src/native-protocol.mjs",
    "packages/adapters/src/native-protocol.d.mts",
}
SOURCE_DIRS = {"rost", "rostc", "rost-domain", "rost-relax-ledger", "rost-cp-sat", "rost-mcp", "rost-lsp", "solver", "rost-io"}
GUROBI_LAYOUTS = {"13.0.3": ("1303", "130"), "14.0.0": ("1400", "140")}
PREVIEW_TOOLS = {"rost", "rostc", "roster-solve"}
GUROBI_NOTICES = {f"licenses/{name}.txt" for name in (
    "armpl", "checknum", "chillbuff", "CUDA", "cudss", "curl", "jsmn", "l8w8jwt", "mbedtls", "mkl", "openssl", "zlib")}
GUROBI_PREFIX = "gurobi1303/linux64/"
GUROBI_TOOLS = {"lib/rootcert.pem", "bin/grbprobe", "bin/grbgetkey", "bin/gurobi_cl", "EULA.pdf"}
GUROBI_FILES = {"lib/libgurobi.so.13.0.3", "lib/libgurobi130_light.so"} | GUROBI_TOOLS
GATEWAY_CONTEXT_FILES = (
    "Dockerfile.gateway", "runtime/inference_gateway.py", "runtime/native_protocol_smoke.py",
    "runtime/gateway_status_smoke.py", "runtime/gateway_proxy_smoke.py", "runtime/gateway_caddy_smoke.py",
    "runtime/gateway_pair_smoke.test.ts", "runtime/gateway_owned_recovery.test.ts",
    "runtime/gateway_owned_delivery.postgres.test.ts", "runtime/gateway_vitest_smoke.mjs",
)
GATEWAY_REFRESH_SCHEMA = "rost/azure-gateway-context-refresh/v1"


def digest(path):
    with Path(path).open("rb") as stream: return hashlib.file_digest(stream, "sha256").hexdigest()


def template_fingerprint(rost_source=None):
    result = {}
    directories = [(HERE / "runtime", "runtime"), (HERE / "rakazo", "rakazo"), (HERE / "team_storage", "team_storage")]
    if rost_source is not None:
        directories.append((rost_source / "scripts/deployment/office_harness/skills", "office"))
        result["container_check.py"] = digest(rost_source / "scripts/deployment/rakazo/container_check.py")
    for directory, prefix in directories:
        for path in sorted(directory.rglob("*")):
            if "__pycache__" in path.parts or path.suffix == ".pyc": continue
            if path.is_symlink(): raise ValueError("unreviewed template symlink")
            if path.is_file(): result[f"{prefix}/{path.relative_to(directory)}"] = digest(path)
    for name in ("prepare.py", "rakazo-integration.patch", "rakazo-preview-cnl.patch", "Dockerfile.rost", "Dockerfile.preview-rost",
                 "Dockerfile.computer", "Dockerfile.gateway",
                 "requirements-office.lock", "requirements-solver.lock", "requirements-solver-14.lock"):
        result[name] = digest(HERE / name)
    result["tools/gateway_owned_recovery_smoke.py"] = digest(ROOT / "tools/gateway_owned_recovery_smoke.py")
    result[INTEGRATED_CNL_PATCH] = digest(HERE / INTEGRATED_CNL_PATCH)
    for name in PREVIEW_GATEWAY_RUNTIME_SOURCES:
        result[name] = digest(ROOT / name)
    return result


def admit_source(name):
    parts = PurePosixPath(name).parts
    return bool(parts and (parts[0] in SOURCE_DIRS or name.startswith("skills/rost/")
        or name.startswith("solvers/vendor/highs-sys/") or name == "solvers/rost_expert_gurobi.py"
        or name == "proto/rost_cp_sat_bridge.proto"
        or (len(parts) == 1 and (name.endswith(".md") or name == "LICENSE"))))


def export_commit(repo, commit, output, predicate=lambda _name: True):
    output.mkdir(parents=True)
    records = subprocess.check_output(["git", "-C", str(repo), "ls-tree", "-rz", commit]).split(b"\0")
    admitted = []
    for record in records:
        if not record: continue
        metadata, encoded = record.split(b"\t", 1); mode, kind, object_id = metadata.decode().split()
        name = encoded.decode(); path = PurePosixPath(name)
        if not predicate(name) or kind != "blob": continue
        if mode not in {"100644", "100755"} or path.is_absolute() or ".." in path.parts:
            raise ValueError("unreviewed source link or path")
        body = subprocess.check_output(["git", "-C", str(repo), "cat-file", "blob", object_id])
        destination = output / name; destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(body); destination.chmod(0o755 if mode == "100755" else 0o644)
        admitted.append(name)
    return admitted


def is_amd64_elf(data):
    return data[:6] == b"\x7fELF\x02\x01" and int.from_bytes(data[18:20], "little") == 62


def installer(archive, output, version="13.0.3"):
    release, abi = GUROBI_LAYOUTS[version]
    prefix = f"gurobi{release}/linux64/"
    required = {"lib/libgurobi.so." + version, f"lib/libgurobi{abi}_light.so"} | GUROBI_TOOLS | GUROBI_NOTICES
    output.mkdir(parents=True); found = set(); total = 0
    with tarfile.open(archive, "r:*") as stream:
        for member in stream:
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts: raise ValueError("unsafe installer path")
            if not member.name.startswith(prefix): continue
            name = member.name[len(prefix):]
            if name not in required: continue
            if not member.isfile() or name in found or not 0 < member.size <= 384 * 1024**2:
                raise ValueError("invalid or duplicated installer member")
            total += member.size
            if total > 768 * 1024**2: raise ValueError("installer exceeds finite allowance")
            body = stream.extractfile(member).read(member.size + 1)
            if len(body) != member.size: raise ValueError("incomplete installer member")
            if name.startswith("bin/") or name.startswith("lib/libgurobi"):
                if not is_amd64_elf(body):
                    raise ValueError("installer must contain Linux AMD64 ELF binaries")
            destination = output / name; destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(body); destination.chmod(0o755 if name.startswith("bin/") else 0o644)
            found.add(name)
    if not required <= found: raise ValueError(f"missing required Gurobi {version} installer members or notices")
    return sorted(found)


def extract_preview(archive, expected_sha, output):
    if not re.fullmatch(r"[0-9a-f]{64}", expected_sha) or digest(archive) != expected_sha:
        raise ValueError("Rost preview checksum mismatch")
    output.mkdir(parents=True)
    files = set()
    total = 0
    with tarfile.open(archive, "r:gz") as stream:
        for member in stream:
            name = member.name
            path = PurePosixPath(name)
            allowed = (name in {"LICENSE", "README.md", "PREVIEW_EVIDENCE.json"}
                       or name in {f"bin/{tool}" for tool in PREVIEW_TOOLS}
                       or (path.parts[:2] == ("share", "rost") and len(path.parts) > 2))
            if (path.is_absolute() or path.as_posix() != name or "\\" in name
                    or any(part.startswith(".") for part in path.parts) or not allowed
                    or path.suffix.lower() in {".lic", ".key", ".pem"} or not member.isfile()
                    or name in files or len(files) >= 512 or not 0 <= member.size <= 160 * 1024**2):
                raise ValueError("unexpected member in Rost preview")
            total += member.size
            if total > 384 * 1024**2:
                raise ValueError("Rost preview exceeds finite extraction allowance")
            body = stream.extractfile(member).read(member.size + 1)
            if len(body) != member.size or (name.startswith("bin/") and not is_amd64_elf(body)):
                raise ValueError("Rost preview binary is not complete Linux AMD64 ELF")
            destination = output / path
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(body)
            destination.chmod(0o755 if name.startswith("bin/") else 0o644)
            files.add(name)
    evidence = json.loads((output / "PREVIEW_EVIDENCE.json").read_text())
    if (evidence.get("schema") != "rost/composition-development-prerelease/v1"
            or evidence.get("version") != "0.1.8-dev.3" or evidence.get("mode") != "unified-v4"
            or evidence.get("rust_target") != "x86_64-unknown-linux-gnu"
            or evidence.get("full_release_gate_passed") is not False
            or evidence.get("installed_profile_qualified") is not False
            or evidence.get("policy_approval_granted") is not False
            or not re.fullmatch(r"[0-9a-f]{40}", evidence.get("source_commit", ""))
            or not {"LICENSE", "share/rost/SKILL.md"} <= files
            or evidence.get("executables") != {tool: digest(output / "bin" / tool) for tool in PREVIEW_TOOLS}):
        raise ValueError("unexpected Rost preview provenance")
    return evidence


def export_preview_io(bundle, commit, output, rost_source):
    with tempfile.TemporaryDirectory(prefix="rost-preview-source-") as temporary:
        repo = Path(temporary) / "git"
        subprocess.run(["git", "clone", "--quiet", "--shared", "--no-tags", "--no-checkout", str(rost_source), str(repo)], check=True)
        subprocess.run(["git", "-C", str(repo), "fetch", "--quiet", "--no-tags", str(bundle), commit], check=True)
        fetched = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "FETCH_HEAD"]).decode().strip()
        if fetched != commit or not export_commit(repo, fetched, output, lambda name: name.startswith("rost-io/")):
            raise ValueError("Rost preview source bundle does not contain the matching office package")


def apply_preview_patch(tree, patch):
    env = {**os.environ, "GIT_CEILING_DIRECTORIES": str(tree.parent.resolve())}
    command = ["git", "apply", "--recount"]
    subprocess.run([*command, "--check", str(patch)], cwd=tree, env=env, check=True)
    subprocess.run([*command, str(patch)], cwd=tree, env=env, check=True)


def preview_cnl_patch(revision):
    return HERE / (INTEGRATED_CNL_PATCH if revision in INTEGRATED_CNL_PREVIEWS else "rakazo-preview-cnl.patch")


def export_preview_rakazo(repo, revision, tree):
    if revision in INTEGRATED_CNL_PREVIEWS:
        # This CI convenience link is not used by the deployment build. Do not
        # follow it or relax the frozen context's no-symlink rule.
        ci_target = subprocess.check_output(["git", "-C", str(repo), "show", f"{revision}:.depot/actions"])
        if ci_target != b"../.github/actions":
            raise ValueError("the integrated build's excluded CI link changed")
        return export_commit(repo, revision, tree, lambda name: name != ".depot/actions")
    return export_commit(repo, revision, tree)


def worker_source(name, *, frozen):
    source = ROOT / name
    if not source.is_file() or source.resolve() != source:
        raise ValueError(f"expected regular worker source: {name}")
    data = source.read_bytes()
    if frozen and name in PROTOCOL_SOURCES:
        # A gateway-only upgrade cannot change the already installed Codex client.
        data, count = re.subn(rb'protocol: "[0-9]+\.[0-9]+\.[0-9]+"', b'protocol: "0.144.5"', data)
        if count != 1:
            raise ValueError(f"expected a single managed Codex protocol pin: {name}")
    return data


def verify_preview_worker(tree, *, frozen):
    hashes = {}
    for name in PREVIEW_GATEWAY_RUNTIME_SOURCES:
        actual = tree / name
        if (actual.is_symlink() or not actual.is_file()
                or actual.read_bytes() != worker_source(name, frozen=frozen)):
            raise ValueError(f"frozen gateway runtime differs from the reviewed source: {name}")
        hashes[name] = digest(actual)
    return hashlib.sha256(json.dumps(hashes, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def apply_preview_gateway_status(tree, *, frozen=True):
    tree = tree.resolve(strict=True)
    for name, expected in PREVIEW_GATEWAY_RUNTIME_SOURCES.items():
        dest = tree / name
        if (dest.is_symlink() or dest.resolve() != dest or
                (expected is None and dest.exists()) or
                (expected is not None and (not dest.is_file() or digest(dest) != expected))):
            raise ValueError(f"unreviewed preview worker base: {name}")
    for name in PREVIEW_GATEWAY_RUNTIME_SOURCES:
        dest = tree / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(worker_source(name, frozen=frozen))
    return verify_preview_worker(tree, frozen=frozen)


def refresh_gateway_context(out, source, build_report, expected_report_sha, rakazo, revision):
    """Rehearse the gateway on checked, previously frozen preview inputs, never a new Rost release."""
    spec = importlib.util.spec_from_file_location("rost_azure_context_build", HERE / "build.py")
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    out = Path(out).absolute()
    if out.is_symlink():
        raise ValueError("use a new private context, not a link")
    out = out.resolve()
    source = Path(source).resolve(strict=True)
    rakazo = Path(rakazo).resolve(strict=True)
    build_report = Path(build_report)
    if (out.exists() or out.is_relative_to(source) or out.is_relative_to(HERE)
            or build_report.is_symlink() or not build_report.is_file()
            or build_report.stat().st_size > 2 * 1024**2):
        raise ValueError("use a new private context and a regular reviewed prior build report")
    raw = build_report.read_bytes()
    if not expected_report_sha or hashlib.sha256(raw).hexdigest() != expected_report_sha:
        raise ValueError("the prior build report differs from its reviewed digest")
    report = json.loads(raw)
    baseline_manifest_sha = digest(source / "build-input.json")
    if (report.get("schema") != "rost/azure-image-build/v1" or report.get("status") != "built_unlicensed_smoke_passed"
            or report.get("license_used") is not False or report.get("context_manifest_sha256") != baseline_manifest_sha):
        raise ValueError("the prior build did not pass unlicensed smoke for this exact context")
    baseline = builder.verify(source)
    if (baseline.get("rost_input") != "composition-preview" or baseline.get("release_qualified") is not False
            or any(report.get(field) != baseline.get(field) for field in
                   ("rost_commit", "rakazo_commit", "rost_version", "gurobi_version", "rost_target"))
            or baseline.get("gateway_worker_overlay_sha256") is not None or "gateway_refresh" in baseline):
        raise ValueError("use the original integrated composition-preview context before the gateway overlay")
    if (revision not in INTEGRATED_CNL_PREVIEWS or subprocess.check_output(
            ["git", "-C", str(rakazo), "rev-parse", "HEAD"]).decode().strip() != revision):
        raise ValueError("gateway refresh requires the exact reviewed integrated Rakazo revision")
    bases = report.get("bases")
    if (not isinstance(bases, dict) or set(bases) != builder.BASES.keys() - {"rust"}
            or any(not isinstance(value, str) or not re.fullmatch(r"[a-z0-9/_-]+@sha256:[0-9a-f]{64}", value)
                   for value in bases.values())):
        raise ValueError("the prior build does not identify immutable base images")
    gateway = HERE / "runtime/gateway"
    overlays = {name: HERE / name for name in GATEWAY_CONTEXT_FILES}
    overlays.update({f"runtime/gateway/{path.name}": path for path in gateway.glob("*.py")})
    overlays["runtime/gateway_owned_recovery_smoke.py"] = ROOT / "tools/gateway_owned_recovery_smoke.py"
    observer = "rakazo/packages/adapters/src/rost-job-observer.py"
    worker = "rakazo/packages/adapters/src/codex-transport.mjs"
    status = f"rakazo/packages/adapters/src/{Path(PREVIEW_STATUS_MODULE).name}"
    cnl_patch = preview_cnl_patch(revision)
    checked_inputs = [*overlays.values(), cnl_patch, Path(__file__),
                      *(ROOT / name for name in PREVIEW_GATEWAY_RUNTIME_SOURCES)]
    if any(path.is_symlink() or not path.is_file() for path in checked_inputs) or not (gateway / "qualification.py").is_file():
        raise ValueError("the gateway refresh requires reviewed regular template files")
    stamps = {path: digest(path) for path in checked_inputs}

    out.mkdir(parents=True, mode=0o700)
    try:
        for name, expected in baseline["files"].items():
            if name.startswith("rakazo/"):
                continue
            original, target = source / name, out / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(original, target, follow_symlinks=False)
            if target.is_symlink() or digest(target) != expected:
                raise ValueError("retained build context changed while copying")
        export_preview_rakazo(rakazo, revision, out / "rakazo")
        bases = {**bases, "node_slim": builder.supervisor_base_pin(out)}
        apply_preview_patch(out / "rakazo", cnl_patch)
        worker_sha = apply_preview_gateway_status(out / "rakazo")
        for name, original in overlays.items():
            target = out / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(original, target)
            target.chmod(0o644)
        shutil.copyfile(out / observer, out / "runtime/rost-job-observer.py")
        files = {str(path.relative_to(out)): digest(path) for path in sorted(out.rglob("*")) if path.is_file()}
        allowed = {*overlays, "runtime/rost-job-observer.py"}
        changed = {name for name in files.keys() | baseline["files"].keys()
                   if not name.startswith("rakazo/") and files.get(name) != baseline["files"].get(name)}
        if (not changed <= allowed or not {worker, status, observer} <= files.keys()
                or any(digest(path) != value for path, value in stamps.items())
                or digest(source / "build-input.json") != baseline_manifest_sha):
            raise ValueError("the gateway refresh changed frozen inputs or exceeded its file allowlist")
        metadata = {
            "schema": GATEWAY_REFRESH_SCHEMA, "source_manifest_sha256": baseline_manifest_sha,
            "source_build_report_sha256": expected_report_sha, "preparer_sha256": stamps[Path(__file__)],
            "base_images": bases, "changed_paths": sorted(changed),
        }
        manifest = {**baseline, "gateway_refresh": metadata, "files": files, "rakazo_commit": revision,
                    "overlay_sha256": stamps[cnl_patch],
                    "gateway_worker_overlay_sha256": worker_sha}
        (out / "build-input.json").write_text(json.dumps(manifest, indent=2) + "\n")
        builder.verify(out)
        return manifest
    except BaseException as exc:
        (out / "PREPARATION_FAILED.json").write_text(json.dumps({"status": "failed", "error_type": type(exc).__name__}) + "\n")
        raise


def prepare(out, archive, rakazo, *, rost_source, rost_preview=None, rost_preview_sha256=None, rost_source_bundle=None, rakazo_commit=None):
    out = Path(out).absolute(); rakazo = Path(rakazo).resolve(strict=True); archive = Path(archive).resolve(strict=True)
    rost_source = Path(rost_source).resolve(strict=True)
    if not (rost_source / "rost/Cargo.toml").is_file() or not (rost_source / "skills/rost/SKILL.md").is_file():
        raise ValueError("an explicit Rost source checkout is required")
    if out.exists() or out.is_symlink(): raise ValueError("use a new build context; existing data is never overwritten")
    if HERE == out or HERE in out.parents: raise ValueError("build contexts must be outside deployment templates")
    templates = template_fingerprint(rost_source); archive_sha = digest(archive)
    preview = rost_preview is not None
    if preview != all(x is not None for x in (rost_preview_sha256, rost_source_bundle, rakazo_commit)) or (
            not preview and any(x is not None for x in (rost_preview_sha256, rost_source_bundle, rakazo_commit))):
        raise ValueError("preview requires the archive, its checksum, matching source bundle and exact Rakazo fork commit")
    revision = rakazo_commit if preview else RAKAZO_COMMIT
    if not re.fullmatch(r"[0-9a-f]{40}", revision) or subprocess.check_output(
            ["git", "-C", str(rakazo), "rev-parse", "HEAD"]).decode().strip() != revision:
        raise ValueError("wrong Rakazo revision")
    out.mkdir(parents=True, mode=0o700)
    # Retain failed preparation evidence; an operator decides how to remove it.
    try:
        source_commit = subprocess.check_output(["git", "-C", str(rost_source), "rev-parse", "HEAD"]).decode().strip()
        changed = subprocess.check_output(["git", "-C", str(rost_source), "diff", "HEAD", "--name-only", "-z"]).decode().split("\0")
        if any(admit_source(name) for name in changed if name):
            raise ValueError("admitted Rost sources differ from HEAD; commit reviewed changes before freezing")
        if preview:
            export_preview_rakazo(rakazo, revision, out / "rakazo")
        else:
            export_commit(rakazo, revision, out / "rakazo")
        if preview:
            evidence = extract_preview(Path(rost_preview), rost_preview_sha256, out / "rost-preview")
            bundle = Path(rost_source_bundle).resolve(strict=True)
            bundle_sha = digest(bundle)
            export_preview_io(bundle, evidence["source_commit"], out / "rost-source", rost_source)
            if digest(bundle) != bundle_sha or digest(rost_preview) != rost_preview_sha256:
                raise ValueError("Rost preview input changed during preparation")
            for name in ("packages/adapters/src/checkpoint-service.ts", "packages/adapters/src/policy-workflow.py",
                         "infra/compose/Dockerfile", "infra/sandboxes/computer/Dockerfile"):
                if not (out / "rakazo" / name).is_file():
                    raise ValueError("expected the integrated Rakazo fork, not an unpatched upstream tree")
            overlay = preview_cnl_patch(revision)
            apply_preview_patch(out / "rakazo", overlay)
            worker_sha = apply_preview_gateway_status(out / "rakazo", frozen=False)
            native_files = installer(archive, out / "gurobi", "14.0.0")
            manifest = {"rost_commit": evidence["source_commit"], "rost_version": evidence["version"],
                        "rost_preview_sha256": rost_preview_sha256, "rost_source_bundle_sha256": bundle_sha,
                        "rost_input": "composition-preview", "gurobi_version": "14.0.0",
                        "rost_target": evidence["rust_target"], "overlay_sha256": digest(overlay),
                        "gateway_worker_overlay_sha256": worker_sha}
            solver_lock = "requirements-solver-14.lock"
            rost_dockerfile = "Dockerfile.preview-rost"
        else:
            export_commit(rost_source, source_commit, out / "rost-source", admit_source)
            manifest = prepare_source(out, source_commit, rost_source)
            native_files = installer(archive, out / "gurobi")
            solver_lock = "requirements-solver.lock"
            rost_dockerfile = "Dockerfile.rost"
        shutil.copytree(HERE / "runtime", out / "runtime", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        shutil.copytree(rost_source / "scripts/deployment/office_harness/skills", out / "office/skills")
        shutil.copyfile(rost_source / "scripts/deployment/rakazo/container_check.py", out / "runtime/container_check.py")
        shutil.copyfile(ROOT / "tools/gateway_owned_recovery_smoke.py", out / "runtime/gateway_owned_recovery_smoke.py")
        if preview:
            shutil.copyfile(out / "rakazo/packages/adapters/src/rost-job-observer.py", out / "runtime/rost-job-observer.py")
        for name in (rost_dockerfile, "Dockerfile.computer", "Dockerfile.gateway", "requirements-office.lock"):
            shutil.copyfile(HERE / name, out / name)
        shutil.copyfile(HERE / solver_lock, out / "requirements-solver.lock")
        if template_fingerprint(rost_source) != templates or digest(archive) != archive_sha:
            raise ValueError("deployment templates or installer changed during preparation")
        manifest.update(schema="rost/azure-build-input/v1", platform="linux/amd64", rakazo_commit=revision,
                        installer_sha256=archive_sha, gurobi_files=native_files, template_files=templates,
                        license_included=False, release_qualified=False)
        manifest["files"] = {str(p.relative_to(out)): digest(p) for p in sorted(out.rglob("*")) if p.is_file()}
        (out / "build-input.json").write_text(json.dumps(manifest, indent=2) + "\n")
        return manifest
    except BaseException as exc:
        (out / "PREPARATION_FAILED.json").write_text(json.dumps({"status": "failed", "error_type": type(exc).__name__}) + "\n")
        raise


def prepare_source(out, source_commit, rost_source):
        # Exported lockfiles are part of the same commit as the manifests. The
        # legacy release snapshots cannot substitute an older dependency graph.
        for crate in ("rost", "solver", "rostc", "rost-mcp"):
            if not (out / "rost-source" / crate / "Cargo.lock").is_file():
                raise ValueError(f"missing committed Cargo.lock for {crate}")
        # Give the isolated exported checkout only its pinned identity for overlay validation.
        subprocess.run(["git", "init", "-q", str(out / "rakazo")], check=True)
        subprocess.run(["git", "-C", str(out / "rakazo"), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(out / "rakazo"), "-c", "user.name=Build", "-c", "user.email=build@example.invalid",
                        "commit", "-qm", "Pinned upstream source export"], check=True)
        # Applying the patch to an exported tree is content-checked, not a claim
        # that its synthetic commit has the upstream's historical object ID.
        patch = HERE / "rakazo-integration.patch"
        subprocess.run(["git", "-C", str(out / "rakazo"), "apply", "--check", str(patch)], check=True)
        subprocess.run(["git", "-C", str(out / "rakazo"), "apply", str(patch)], check=True)
        shutil.copytree(HERE / "rakazo", out / "rakazo", dirs_exist_ok=True)
        (out / "rakazo" / SESSION_MEDIA).write_bytes(worker_source(SESSION_MEDIA, frozen=False))
        shutil.rmtree(out / "rakazo/.git")
        highs = rost_source / "solvers/upstream/HiGHS"
        highs_commit = subprocess.check_output(["git", "-C", str(highs), "rev-parse", "HEAD"]).decode().strip()
        pinned = subprocess.check_output(["git", "-C", str(rost_source), "rev-parse", f"{source_commit}:solvers/upstream/HiGHS"]).decode().strip()
        if highs_commit != pinned: raise ValueError("native source does not match the committed gitlink")
        if subprocess.check_output(["git", "-C", str(highs), "status", "--porcelain", "--untracked-files=no"]).strip():
            raise ValueError("dirty native source is not admitted")
        subprocess.run(["git", "-C", str(highs), "bundle", "create", str(out / "highs.bundle"), "HEAD"], check=True)
        return {"rost_commit": source_commit, "highs_commit": highs_commit, "gurobi_version": "13.0.3",
                "overlay_sha256": digest(patch)}


def main():
    # The enclosing context is private; admitted image files must be readable by non-root runtimes.
    os.umask(0o022)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path); parser.add_argument("--gurobi-archive", type=Path)
    parser.add_argument("--rakazo-source", type=Path)
    parser.add_argument("--rost-source", type=Path, help="Separate Rost compiler checkout")
    parser.add_argument("--rost-preview", type=Path)
    parser.add_argument("--rost-preview-sha256")
    parser.add_argument("--rost-source-bundle", type=Path)
    parser.add_argument("--rakazo-commit")
    parser.add_argument("--refresh-gateway-from", type=Path, help="retained original composition-preview context")
    parser.add_argument("--prior-build-report", type=Path)
    parser.add_argument("--prior-build-sha256")
    args = parser.parse_args()
    if args.refresh_gateway_from:
        if (any((args.gurobi_archive, args.rost_source, args.rost_preview, args.rost_preview_sha256, args.rost_source_bundle))
                or not all((args.prior_build_report, args.prior_build_sha256, args.rakazo_source, args.rakazo_commit))):
            parser.error("gateway refresh requires the prior report, its reviewed digest and pinned Rakazo source, without new solver inputs")
        result = refresh_gateway_context(args.out, args.refresh_gateway_from, args.prior_build_report,
                                         args.prior_build_sha256, args.rakazo_source, args.rakazo_commit)
    else:
        if not all((args.gurobi_archive, args.rakazo_source, args.rost_source)) or args.prior_build_report or args.prior_build_sha256:
            parser.error("fresh preparation requires a Gurobi archive and separate Rakazo and Rost sources")
        result = prepare(args.out, args.gurobi_archive, args.rakazo_source, rost_source=args.rost_source,
                         rost_preview=args.rost_preview,
                         rost_preview_sha256=args.rost_preview_sha256, rost_source_bundle=args.rost_source_bundle,
                         rakazo_commit=args.rakazo_commit)
    print(json.dumps({"out": str(args.out.absolute()), "files": len(result["files"]), "release_qualified": False}))


if __name__ == "__main__": main()
