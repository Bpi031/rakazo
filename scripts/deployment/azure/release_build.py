"""Build and qualify Rakazo images from two commits and a supplied package."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid

from release_manifest import build_manifest, sign
from release_package import COMMIT, read_json, stage_package


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
NAMESPACE = re.compile(r"[a-z0-9.-]+(?::[0-9]{1,5})?/[a-z0-9_-]+(?:/[a-z0-9_.-]+)*")
APP_TESTS = ["packages/adapters/src/rost-job-watch.test.ts", "packages/adapters/src/checkpoint-service.test.ts",
             "packages/adapters/src/office-delivery.test.ts", "packages/adapters/src/native-continuity.test.ts",
             "packages/adapters/src/codex-transport.test.ts", "apps/web/src/components/QuestionFormCard.test.tsx",
             "packages/adapters/src/providers/cli-model/claude-code/provider.test.ts"]
HELPERS = ["policy-priority-helper.py", "policy-workflow.py", "test_policy_priority_helper.py", "test_policy_workflow.py"]


def git_archive(repo, commit, out, *paths):
    if not COMMIT.fullmatch(commit) or subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", f"{commit}^{{commit}}"], text=True, timeout=15).strip() != commit:
        raise ValueError("expected an existing full source commit")
    out.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "-C", str(repo), "archive", "--format=tar", commit, *paths],
                       stdout=archive, check=True, timeout=120)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as source:
            source.extractall(out, filter="data")


def contexts(root, rakazo, commit, archive, expected, *, rost_tooling):
    own_commit = subprocess.check_output(["git", "-C", str(ROOT), "rev-parse", "HEAD"], text=True, timeout=15).strip()
    own = root / "recipe"
    # The compiler is not built here. Export only office tooling at the packaged Rost revision.
    git_archive(ROOT, own_commit, own, "scripts/deployment/azure")
    manager = root / "manager"
    provenance = stage_package(archive, expected, manager)
    tooling = root / "rost-tooling"
    git_archive(rost_tooling, provenance["source_commit"], tooling, "scripts/deployment/office_harness/skills", "rost-io")
    upstream = root / "rakazo"
    git_archive(rakazo, commit, upstream)
    recipe = own / HERE.relative_to(ROOT)
    common = root / "computer"
    common.mkdir()
    shutil.copytree(recipe / "runtime", common / "runtime")
    shutil.copytree(tooling / "rost-io", common / "rost-source/rost-io")
    shutil.copytree(tooling / "scripts/deployment/office_harness/skills", common / "office/skills")
    (common / "rakazo/packages/adapters/src").mkdir(parents=True)
    for name in ("agent-report-reader.py", "test_agent_report_reader.py"):
        shutil.copyfile(upstream / "packages/adapters/src" / name, common / "rakazo/packages/adapters/src" / name)
    for name in ("Dockerfile.computer", "requirements-office.lock", "Dockerfile.gateway", "Dockerfile.release-gateway",
                 "release_gateway_smoke.py"):
        shutil.copyfile(recipe / name, common / name)
    shutil.copyfile(recipe / "Dockerfile.provided-agent", manager / "Dockerfile")
    shutil.copyfile(recipe / "release-roster-smoke.sh", manager / "release-roster-smoke.sh")
    (manager / "helpers").mkdir()
    for name in HELPERS:
        shutil.copyfile(upstream / "packages/adapters/src" / name, manager / "helpers" / name)
    return own_commit, provenance


class Builder:
    def __init__(self, context, logs):
        self.docker = ["docker", "--context", context]
        self.env = {key: value for key, value in os.environ.items() if key not in {"BUILDX_BUILDER", "BUILDKIT_HOST"}}
        self.env["DOCKER_BUILDKIT"] = "1"
        self.logs = logs
        self.label = uuid.uuid4().hex[:16]
        self.tags = {}

    def run(self, name, *args, seconds=120):
        print(f"[release] {name}", flush=True)
        with (self.logs / f"{name}.log").open("xb") as log:
            result = subprocess.run([*self.docker, *args], env=self.env, stdin=subprocess.DEVNULL,
                                    stdout=log, stderr=subprocess.STDOUT, timeout=seconds)
        if result.returncode:
            raise ValueError(f"{name} failed; inspect the private build log. No solver fallback or retry was attempted.")
        return self.logs / f"{name}.log"

    def build(self, role, folder, dockerfile, *options):
        tag = self.tags[role] = f"rakazo-release-{role}:{self.label}"
        self.run(f"build-{role}", "build", "--platform", "linux/amd64",
                 "--progress", "plain", "--tag", tag, "--file", str(dockerfile), *options, str(folder), seconds=5400)
        inspected = self.inspect(role)
        if inspected["Os"] != "linux" or inspected["Architecture"] != "amd64":
            raise ValueError("unexpected built image architecture")
        return tag

    def inspect(self, role):
        log = self.run(f"inspect-{role}", "image", "inspect", self.tags[role])
        return json.loads(log.read_text())[0]

    def smoke(self, label, role, command, *, root=False, seconds=150):
        name = f"rakazo-release-{self.label}-{label}"
        try:
            self.run(label, "run", "--pull", "never", "--rm", "--network", "none", "--platform", "linux/amd64",
                     "--pids-limit", "512", "--name", name, *(('--user', '0:0') if root else ()),
                     "--entrypoint", "/usr/bin/env", self.tags[role], "-u", "LD_PRELOAD", *command, seconds=seconds)
        finally:
            subprocess.run([*self.docker, "rm", "-f", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)

    def publish(self, namespace, release, roles):
        images = {}
        for role in sorted(roles):
            repository = f"{namespace}/{role}"
            tag = f"{repository}:{release}"
            self.run(f"tag-{role}", "image", "tag", self.tags[role], tag)
            log = self.run(f"push-{role}", "image", "push", tag, seconds=1800)
            digests = set(re.findall(r"digest: (sha256:[0-9a-f]{64}) size:", log.read_text()))
            if len(digests) != 1:
                raise ValueError("registry did not report a unique published image digest")
            ref = f"{repository}@{digests.pop()}"
            self.run(f"pull-published-{role}", "pull", "--platform", "linux/amd64", ref, seconds=600)
            remote = self.run(f"published-{role}", "image", "inspect", ref)
            original = json.loads((self.logs / f"inspect-{role}.log").read_text())[0]
            if json.loads(remote.read_text())[0]["Id"] != original["Id"]:
                raise ValueError("published reference does not match tested image")
            images[role] = ref
        return images


def qualify(builder, root, commit, package):
    rakazo, computer, manager = (root / path for path in ("rakazo", "computer", "manager"))
    desktop = rakazo / "infra/sandboxes/computer"
    base = builder.build("desktop", desktop, desktop / "Dockerfile")
    member = builder.build("member", computer, computer / "Dockerfile.computer", "--target", "member",
                           "--build-arg", f"COMPUTER_IMAGE={base}")
    builder.build("manager", manager, manager / "Dockerfile", "--build-arg", f"MEMBER_IMAGE={member}")
    builder.smoke("native-roster", "manager", ["/bin/sh", "/opt/team/runtime/release-roster-smoke.sh", package["version"]])
    office = "/opt/office-python/bin/python3"
    builder.smoke("member-office", "member", [office, "-I", "/opt/team/runtime/office_smoke.py"])
    builder.smoke("member-isolation", "member", [office, "-I", "/opt/team/runtime/member_smoke.py"])
    builder.smoke("codex-protocol", "manager", [office, "-I", "/opt/team/runtime/native_protocol_smoke.py",
                  "--codex", "/opt/codex/bin/codex"], seconds=360)
    builder.build("app", rakazo, rakazo / "infra/compose/Dockerfile", "--build-arg", f"GIT_SHA={commit}")
    builder.smoke("app-regression", "app", ["NODE_ENV=test", "pnpm", "exec", "vitest", "run", *APP_TESTS], root=True, seconds=360)
    builder.build("supervisor", rakazo, rakazo / "infra/sandboxes/supervisor/Dockerfile")
    builder.build("inference-base", computer, computer / "Dockerfile.gateway")
    builder.build("inference", computer, computer / "Dockerfile.release-gateway",
                  "--build-arg", f"GATEWAY_IMAGE={builder.tags['inference-base']}")
    builder.smoke("gateway-unit", "inference", ["python3", "-I", "/app/release_gateway_smoke.py"])
    return {"native-roster", "member-office", "member-isolation", "codex-protocol", "app-regression", "gateway-unit"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rakazo", type=Path, required=True, help="local clone of the reviewed Rakazo fork")
    parser.add_argument("--rakazo-commit", required=True)
    parser.add_argument("--rost-tooling", type=Path, required=True,
                        help="local Rost clone containing the source commit named in the supplied package")
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--out", type=Path, required=True, help="new private evidence directory")
    parser.add_argument("--docker-context", required=True, help="isolated AMD64 builder, never a fleet context")
    parser.add_argument("--registry", help="approved private image prefix; omit to verify only")
    parser.add_argument("--signing-key", type=Path, help="Ed25519 key, needed only with --registry")
    parser.add_argument("--authorize-private-publish", action="store_true")
    args = parser.parse_args()
    if ((args.registry is None) != (args.signing_key is None) or bool(args.registry) != args.authorize_private_publish
            or args.registry and (not NAMESPACE.fullmatch(args.registry) or not args.signing_key.is_file())):
        parser.error("publishing requires a private namespace, signing key, and explicit publication authority")
    try:
        out = args.out.absolute()
        out.mkdir(mode=0o700)
        with tempfile.TemporaryDirectory(prefix="rakazo-release-") as directory:
            root = Path(directory)
            build, package = contexts(root, args.rakazo, args.rakazo_commit, args.package, args.sha256,
                                      rost_tooling=args.rost_tooling)
            provenance = read_json(root / "manager/package/BUILD_PROVENANCE.json")
            if args.registry and args.registry.split("/", 1)[0].split(":", 1)[0] == "ghcr.io" \
                    and provenance.get("github_upload") is not True:
                raise ValueError("this Rost bundle does not authorize publication to GitHub's registry")
            builder = Builder(args.docker_context, out)
            checks = qualify(builder, root, args.rakazo_commit, package)
            if args.registry:
                release = f"{args.rakazo_commit[:12]}-{build[:12]}-{package['archive_sha256'][:12]}-{builder.label}"
                roles = set(builder.tags) - {"desktop", "inference-base"}
                images = builder.publish(args.registry, release, roles)
                content = build_manifest(args.rakazo_commit, build, package, images, checks)
                signature = sign(content, args.signing_key)
                # A partial publish is never a promotable release.
                (out / "release.json.sig").write_bytes(signature)
                (out / "release.json").write_bytes(content)
                print(f"Release ID: {hashlib.sha256(content).hexdigest()}")
            (out / "qualified.json").write_text(json.dumps({"checks": sorted(checks), "package": package,
                "rakazo_commit": args.rakazo_commit, "packaging_commit": build, "published": bool(args.registry)}) + "\n")
    except (ValueError, OSError, EOFError, tarfile.TarError, subprocess.SubprocessError) as error:
        print(f"Release stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
