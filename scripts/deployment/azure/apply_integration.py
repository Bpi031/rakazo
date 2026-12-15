"""Apply the reviewed Codex overlay only to the pinned, clean Rakazo revision."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

HERE = Path(__file__).resolve().parent
RAKAZO_COMMIT = "6191ad23ac2760687bb74ba23da9af9b276fc20e"


def git(source, *arguments):
    return subprocess.check_output(["git", "-C", str(source), *arguments], stderr=subprocess.PIPE)


def apply(source):
    source = Path(source).resolve(strict=True)
    if git(source, "rev-parse", "HEAD").decode().strip() != RAKAZO_COMMIT:
        raise ValueError("Rakazo source revision is not the reviewed pin")
    if git(source, "status", "--porcelain", "--untracked-files=normal").strip():
        raise ValueError("use a clean pinned Rakazo checkout; no existing edits are overwritten")
    patch = HERE / "rakazo-integration.patch"
    git(source, "apply", "--check", str(patch))
    files = sorted(p for p in (HERE / "rakazo").rglob("*") if p.is_file())
    for path in files:
        relative = path.relative_to(HERE / "rakazo")
        if path.is_symlink() or (source / relative).exists(): raise ValueError("overlay destination is not new")
    git(source, "apply", str(patch))
    for path in files:
        destination = source / path.relative_to(HERE / "rakazo")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, destination); destination.chmod(0o644)
    manifest = {"schema": "rost/rakazo-codex-overlay/v1", "upstream_commit": RAKAZO_COMMIT,
                "patch_sha256": hashlib.sha256(patch.read_bytes()).hexdigest(),
                "files": {str(p.relative_to(HERE / "rakazo")): hashlib.sha256(p.read_bytes()).hexdigest() for p in files},
                "release_qualified": False}
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--source", required=True, type=Path)
    args = parser.parse_args(); print(json.dumps(apply(args.source), indent=2))


if __name__ == "__main__": main()
