"""Freeze, build, smoke-test and privately export Linux AMD64 images on Linux or Mac builders."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gurobi-archive", type=Path, required=True)
    parser.add_argument("--rakazo-source", type=Path, required=True, help="Checkout of the reviewed upstream revision")
    parser.add_argument("--rost-source", type=Path, required=True, help="Separate Rost compiler checkout")
    parser.add_argument("--rakazo-commit")
    parser.add_argument("--rost-preview", type=Path)
    parser.add_argument("--rost-preview-sha256")
    parser.add_argument("--rost-source-bundle", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--no-export", action="store_true")
    args = parser.parse_args()
    preview = {"--rakazo-commit": args.rakazo_commit, "--rost-preview": args.rost_preview,
               "--rost-preview-sha256": args.rost_preview_sha256, "--rost-source-bundle": args.rost_source_bundle}
    if any(preview.values()) and not all(preview.values()):
        parser.error("preview builds require all four preview and Rakazo pinning options")
    preview_args = [str(value.resolve() if isinstance(value, Path) else value)
                    for key, item in preview.items() if item for value in (key, item)]
    args.out = args.out.absolute()
    if sys.version_info < (3, 11): parser.error("Python 3.11 or newer required")
    if platform.system() not in {"Linux", "Darwin"}: parser.error("Linux or macOS builder required; output is always Linux AMD64")
    if not 1 <= args.jobs <= 256: parser.error("finite build capacity required")
    if not shutil.which("docker"): parser.error("install/start Docker with Linux AMD64 build support first")
    if not shutil.which("node"): parser.error("Node.js is required for the offline protocol regressions")
    if any(importlib.util.find_spec(name) is None for name in ("psutil", "jsonschema")):
        parser.error("install the repository's Python test prerequisites: psutil and jsonschema")
    if args.out.exists() or args.out.is_symlink(): parser.error("new output directory required; prior builds are never deleted")
    if not args.out.parent.exists(): parser.error("output parent must already exist")
    args.out.mkdir(mode=0o700)
    status = {"status": "running", "platform": "linux/amd64", "release_qualified": False,
              "license_included": False, "live_model_used": False}
    def save(): (args.out / "status.json").write_text(json.dumps(status, indent=2) + "\n")
    def run(label, *command):
        status["phase"] = label; save(); print("[pipeline] " + label, flush=True)
        with (args.out / (label + ".log")).open("wb") as log:
            subprocess.run(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True)
    try:
        run("regression", sys.executable, "-m", "unittest", "tools.test_azure_deployment",
            "tools.test_team_deployment", "tools.test_rakazo_fleet", "-v")
        run("protocol-regression", "node", "--test", str(HERE / "test_codex.mjs"))
        run("freeze", sys.executable, str(HERE / "prepare.py"), "--out", str(args.out / "context"),
            "--gurobi-archive", str(args.gurobi_archive.resolve()), "--rakazo-source", str(args.rakazo_source.resolve()),
            "--rost-source", str(args.rost_source.resolve()),
            *preview_args)
        run("images", sys.executable, str(HERE / "build.py"), "--context", str(args.out / "context"),
            "--out", str(args.out / "images"), "--jobs", str(args.jobs))
        run("desktops", sys.executable, str(HERE / "smoke_computers.py"), "--build-report", str(args.out / "images/report.json"), "--out", str(args.out / "desktops"))
        if not args.no_export:
            run("export", sys.executable, str(HERE / "export_images.py"),
                "--build-report", str(args.out / "images/report.json"),
                "--desktop-report", str(args.out / "desktops/report.json"), "--out", str(args.out / "transfer"))
        status.update(status="built_unlicensed_smoke_passed", phase=None); save()
    except BaseException as error:
        status.update(status="failed", error_type=type(error).__name__); save(); raise
    print("Evidence: " + str(args.out.resolve()))

if __name__ == "__main__":
    os.umask(0o027)
    main()
