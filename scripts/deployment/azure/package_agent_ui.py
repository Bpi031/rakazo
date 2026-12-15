"""Freeze a source-only Rakazo UI update; no clients, keys, licenses or solver binaries."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tarfile

from prepare import HERE, RAKAZO_COMMIT, digest, export_commit, template_fingerprint


def package(source: Path, out: Path):
    source = source.resolve(strict=True)
    out = out.absolute()
    if out.exists() or out.is_symlink() or out.with_suffix(".tar.gz").exists():
        raise ValueError("use a new package and archive path")
    head = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"]).decode().strip()
    if head != RAKAZO_COMMIT:
        raise ValueError("wrong pinned Rakazo revision")
    before = template_fingerprint()
    out.mkdir(parents=True, mode=0o700)
    export_commit(source, RAKAZO_COMMIT, out / "rakazo")
    patch = HERE / "rakazo-integration.patch"
    subprocess.run(["git", "apply", "--check", str(patch)], cwd=out / "rakazo", check=True)
    subprocess.run(["git", "apply", str(patch)], cwd=out / "rakazo", check=True)
    for path in sorted((HERE / "rakazo").rglob("*")):
        if "__pycache__" in path.parts or path.suffix == ".pyc":
            continue
        if path.is_symlink():
            raise ValueError("unreviewed overlay link")
        if path.is_file():
            destination = out / "rakazo" / path.relative_to(HERE / "rakazo")
            if destination.exists():
                raise ValueError("overlay must not replace tracked upstream files")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, destination)
            destination.chmod(0o644)
    (out / "runtime").mkdir()
    for name in ("agent-ui.md", "manager-roster-bot.md", "roster-workflow.md", "codex_session.py",
                 "native_protocol_smoke.py", "gateway_proxy_smoke.py", "inference_gateway.py"):
        shutil.copyfile(HERE / "runtime" / name, out / "runtime" / name)
    shutil.copytree(HERE / "runtime" / "gateway", out / "runtime" / "gateway",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copytree(HERE / "runtime" / "rost-direct", out / "runtime" / "rost-direct")
    shutil.copyfile(HERE / "roster-workspace-tools.json", out / "roster-workspace-tools.json")
    for name in ('Dockerfile.gateway', 'Dockerfile.native-runtime'):
        shutil.copyfile(HERE/name,out/name)
    if before != template_fingerprint():
        raise ValueError("deployment sources changed while packaging")
    files = {}
    for path in sorted(out.rglob("*")):
        if path.is_symlink():
            raise ValueError("unreviewed package link")
        if path.is_file():
            files[str(path.relative_to(out))] = digest(path)
    manifest = {"schema": "rost/agent-ui-package/v1", "rakazo_commit": head,
                "patch_sha256": digest(patch), "files": files, "release_qualified": False,
                "license_included": False, "solver_binaries_included": False}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    archive = out.with_suffix(".tar.gz")
    with tarfile.open(archive, "w:gz", format=tarfile.PAX_FORMAT) as stream:
        stream.add(out, arcname=out.name)
    return {"package": str(out), "archive": str(archive), "archive_sha256": digest(archive),
            "manifest_sha256": digest(out / "manifest.json"), "files": len(files)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(package(args.source, args.out), indent=2))
