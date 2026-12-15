"""Retain installed crate and vendored native notices; not a legal-compliance attestation."""
import json
from pathlib import Path
import shutil
import tomllib


def main():
    output = Path("/build/notices"); output.mkdir()
    inventory = []
    for manifest in sorted(Path("/usr/local/cargo/registry/src").glob("*/*/Cargo.toml")):
        package = tomllib.loads(manifest.read_text())["package"]
        notices = []
        for path in sorted(manifest.parent.iterdir()):
            if path.is_file() and not path.is_symlink() and path.name.upper().startswith(("LICENSE", "COPYING", "COPYRIGHT", "NOTICE")):
                if path.stat().st_size > 1024**2: raise ValueError("oversized notice")
                target = output / "rust-crates" / manifest.parent.name / path.name
                target.parent.mkdir(parents=True, exist_ok=True); shutil.copyfile(path, target)
                notices.append(str(target.relative_to(output)))
        inventory.append({"name": package["name"], "version": package["version"],
                          "license_expression": package.get("license"), "license_file": package.get("license-file"),
                          "notices": notices})
    native = Path("/build/solvers/upstream/HiGHS")
    for name in ("LICENSE.txt", "extern/metis/LICENSE.txt", "extern/rcm/LICENSE", "extern/zstr/LICENSE", "highs/io/filereaderlp/LICENSE"):
        target = output / "HiGHS" / name; target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(native / name, target)
    for crate in ("rost", "solver", "rostc", "rost-mcp"):
        target = output / "cargo-locks" / f"{crate}.lock"; target.parent.mkdir(exist_ok=True)
        shutil.copyfile(Path("/build") / crate / "Cargo.lock", target)
    (output / "registry-inventory.json").write_text(json.dumps({"scope": "build-registry notices, may include unused build dependencies",
        "legal_compliance_qualified": False, "packages": inventory}, indent=2) + "\n")


if __name__ == "__main__": main()
