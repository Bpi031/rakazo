"""Export only verified locally built images to a private compressed transfer bundle."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess

GIB = 1024**3
MIN_EXPORT_RESERVE = 3 * GIB

COMPOSE_IMAGES = {
    "app": ("ROST_DEPLOY_APP_IMAGE", "rost-rakazo-app"),
    "supervisor": ("ROST_DEPLOY_SUPERVISOR_IMAGE", "rost-rakazo-supervisor"),
    "gateway": ("ROST_DEPLOY_GATEWAY_IMAGE", "rost-inference"),
    "computer": ("ROST_DEPLOY_MANAGER_IMAGE", "rost-rakazo-codex"),
    "member": ("ROST_DEPLOY_MEMBER_IMAGE", "rost-rakazo-member"),
}


def compose_image_env(images):
    rows = []
    for name, (key, repo) in COMPOSE_IMAGES.items():
        tag = images.get(name, {}).get("tag", "")
        if not re.fullmatch(re.escape(repo) + r":[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}", tag):
            raise ValueError(f"missing or invalid image reference for {name}")
        rows.append(f"{key}={tag}\n")
    return "".join(rows)


def verify_desktops(desktop_report, images):
    desktop = json.loads(desktop_report.read_text())
    if (desktop.get("status") != "passed" or desktop.get("license_used") is not False
            or desktop.get("live_model_used") is not False):
        raise ValueError("successful unlicensed desktop smoke required for handoff")
    for role, image in (("manager", "computer"), ("member", "member")):
        smoke = desktop.get("roles", {}).get(role, {})
        if (smoke.get("image_id") != images[image]["id"] or smoke.get("desktop_ready") is not True
                or smoke.get("readonly_root") is not True or smoke.get("network") != "none"):
            raise ValueError(f"smoke does not match hardened {role} image")


def proxy_evidence(build_report, report):
    names = {"gateway-loopback-proxy-smoke.json": "loopback_proxy_sha256",
             "codex-loopback-proxy-smoke.json": "codex_proxied_smoke_sha256"}
    pair = report.get("gateway_pair", {})
    if "owned_delivery_smoke_sha256" in pair:
        names["gateway-owned-delivery-smoke.json"] = "owned_delivery_smoke_sha256"
    if not any(field in pair for field in names.values()):
        return {}
    validated = {}
    for name, field in names.items():
        path = build_report.parent / name
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 2 * 1024**2:
            raise ValueError("missing or invalid packaged gateway smoke evidence")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != pair.get(field):
            raise ValueError("gateway smoke evidence differs from the build")
        validated[name] = data
    return validated


def write_handoff(out, build_report, desktop_report):
    report = json.loads(build_report.read_text())
    proxy = proxy_evidence(build_report, report)
    here = Path(__file__).resolve().parent
    tools = out / "deploy-tools"
    tools.mkdir()
    for name in ("README.md", "compose.yaml", "configure.py", "configure_models.py", "install_docker_ubuntu.sh",
                 "vm_smoke.py", "smoke_control_plane.py", "managed-models.example.json", "managed-models.requesty.example.json"):
        shutil.copyfile(here / name, tools / name)
    for name in ("rakazo-fleet", "organizations.example.json", "RAKAZO_FLEET.md"):
        shutil.copy2(here / name, tools / name)
    for name in ("runtime", "team_storage"):
        shutil.copytree(here / name, tools / name, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copyfile(build_report, out / "build-report.json")
    shutil.copyfile(desktop_report, out / "desktop-smoke.json")
    for filename, data in proxy.items():
        (out / filename).write_bytes(data)
    tags = report["images"]
    (out / "DEPLOY_ON_VM.md").write_text(
        "# Private Linux AMD64 Handoff\n\n"
        "Staging only. This transfer contains no activation license, model key or client workspace. "
        "Member computers do not include Rost or Gurobi.\n\n"
        "1. Verify `sha256sum -c SHA256SUMS`, then load `sudo docker load -i images.tar.gz`.\n"
        "2. Follow the configuration section in `deploy-tools/README.md` to create a new private deployment. "
        "Use the recorded PostgreSQL digest from `transfer.json`; keep model routes disabled until verified.\n"
        "3. Copy `images.env` beside your configured `compose.yaml` and `.env`, then run "
        "`docker compose --env-file .env --env-file images.env config --quiet` in that deployment directory.\n"
        "4. When you have an authorized license for the target manager/runtime, run the following explicitly "
        "before enabling Rost. Do not reuse a node-locked license from another machine or replace a running manager container.\n\n"
        "```sh\n"
        "sudo python3 deploy-tools/vm_smoke.py --license /path/to/authorized/gurobi.lic \\\n"
        f"  --solver-image {tags['rost']['tag']} \\\n"
        f"  --manager-image {tags['computer']['tag']} --out ./licensed-smoke\n"
        "```\n\n"
        "The API runs database migrations on startup. This handoff does not qualify a live deployment, "
        "the preview execution profile, policy approval, or a production solve.\n")


def stream_archive(source, destination, output_dir):
    while chunk := source.read(8 * 1024**2):
        if shutil.disk_usage(output_dir).free < MIN_EXPORT_RESERVE + len(chunk):
            raise ValueError("image export stopped to preserve free disk space")
        destination.write(chunk)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-report", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--desktop-report", type=Path, help="Successful desktop smoke evidence; adds private deployment tools")
    parser.add_argument("--minimum-free-gib", type=int, default=8, help="Minimum space before streaming; 3 GiB is always reserved")
    args = parser.parse_args()
    if args.minimum_free_gib < 5:
        parser.error("at least 5 GiB of initial free disk space is required")
    report = json.loads(args.build_report.read_text())
    if report.get("status") != "built_unlicensed_smoke_passed" or not report.get("images"):
        raise ValueError("successful scoped image build required")
    env = compose_image_env(report["images"])
    if args.desktop_report:
        verify_desktops(args.desktop_report, report["images"])
    if args.out.exists(): raise ValueError("new private output directory required")
    if shutil.disk_usage(args.out.parent).free < args.minimum_free_gib * GIB:
        raise ValueError(f"at least {args.minimum_free_gib} GiB free space required")
    for value in report["images"].values():
        actual = json.loads(subprocess.check_output(["docker", "image", "inspect", "--platform", "linux/amd64", value["tag"]], timeout=30))[0]
        if actual["Id"] != value.get("platform_id", value["id"]) or actual["Architecture"] != "amd64" or actual["Os"] != "linux":
            raise ValueError("image platform identity drift")
        if "platform_id" in value:
            launch = json.loads(subprocess.check_output(["docker", "image", "inspect", value["tag"]], timeout=30))[0]
            if launch["Id"] != value["id"]: raise ValueError("image launch identity drift")
    args.out.mkdir(mode=0o700)
    destination = args.out / "images.tar.gz"
    partial = args.out / "images.tar.gz.partial"
    command = ["docker", "image", "save", "--platform", "linux/amd64", *[x["tag"] for x in report["images"].values()]]
    with (args.out / "export.log").open("wb") as errors:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors)
        try:
            with gzip.open(partial, "xb", compresslevel=1) as output:
                stream_archive(process.stdout, output, args.out)
            process.stdout.close()
            if process.wait(timeout=60): raise ValueError("image export failed")
            partial.rename(destination)
        finally:
            if process.poll() is None: process.kill(); process.wait()
            partial.unlink(missing_ok=True)
    with destination.open("rb") as stream: sha = hashlib.file_digest(stream, "sha256").hexdigest()
    (args.out / "images.env").write_text(env)
    (args.out / "transfer.json").write_text(json.dumps({"schema": "rost/private-image-transfer/v1", "sha256": sha,
        "archive": destination.name, "archive_bytes": destination.stat().st_size, "platform": "linux/amd64", "images": report["images"],
        "compose_image_env": "images.env", "bases": report.get("bases", {}),
        "license_included": False, "release_qualified": False}, indent=2) + "\n")
    if args.desktop_report:
        write_handoff(args.out, args.build_report, args.desktop_report)
    sums = []
    for path in sorted(args.out.rglob("*")):
        if not path.is_file():
            continue
        with path.open("rb") as stream:
            digest = sha if path == destination else hashlib.file_digest(stream, "sha256").hexdigest()
        sums.append(f"{digest}  {path.relative_to(args.out)}\n")
    (args.out / "SHA256SUMS").write_text("".join(sums))
    print(f"Private transfer bundle: {args.out}; do not publish it publicly.")


if __name__ == "__main__": main()
