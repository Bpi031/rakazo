"""Build-time inventory of immutable tools; no credential or solve is requested."""
import hashlib
import json
from pathlib import Path


def main(root=Path("/opt/rost")):
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink(): raise ValueError("unexpected immutable-bundle symlink")
        if path.is_file() and path != root / "manifest.json":
            with path.open("rb") as stream: files[str(path.relative_to(root))] = hashlib.file_digest(stream, "sha256").hexdigest()
    (root / "manifest.json").write_text(json.dumps({"schema": "rost/rakazo-image-input/v1", "platform": "linux/amd64",
        "release_qualified": False, "license_included": False, "files": files}, indent=2) + "\n")


if __name__ == "__main__": main()
