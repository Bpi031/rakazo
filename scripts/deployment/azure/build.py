"""Build private AMD64 deployment images, recording actual base and result digests."""
from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import time
import uuid

BASES = {"rust": "rust:1.95.0-bookworm", "debian": "debian:bookworm-slim",
         "node": "node:22-bookworm", "node_slim": "node:22-bookworm-slim", "python": "python:3.11-slim-bookworm",
         "postgres": "postgres:16-bookworm"}
IMAGES = {"rost": "rost-gurobi:0.1.7-workspace3", "computer": "rost-rakazo-codex:0.1.7-workspace3",
          "member": "rost-rakazo-member:0.1.7-workspace3",
          "app": "rost-rakazo-app:20261019-workspace3", "supervisor": "rost-rakazo-supervisor:20261019-workspace3",
          "gateway": "rost-inference:20261019-workspace3", "base": "rost-rakazo-base:6191ad23"}
WORKER_TRANSPORT = "rakazo/packages/adapters/src/codex-transport.mjs"
WORKER_STATUS = "rakazo/packages/adapters/src/codex-gateway-status.mjs"
APP_TEST_DOCKERFILE = r'''# syntax=docker/dockerfile:1
ARG RELEASE_APP
FROM ${RELEASE_APP} AS test-deps
USER root
ENV NODE_ENV=test
WORKDIR /test-source
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod=false \
    --store-dir=/pnpm/store --cpu=current --os=current \
    --filter=. --filter="@rakazo/api..." --filter="@rakazo/worker..." \
    --filter="@rakazo/web..." --filter="@rakazo/sandbox-supervisor..." --filter="@rakazo/testkit..." \
    && python3 - <<'PY'
import os
import shutil
from pathlib import Path
root = Path('/test-source')
for parent, directories, _ in os.walk(root):
    if 'node_modules' in directories:
        directories.remove('node_modules')
        relative = Path(parent).relative_to(root) / 'node_modules'
        target = Path('/test-deps') / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(root / relative, target)
PY
FROM ${RELEASE_APP} AS package-smoke
USER root
COPY --link --from=test-deps /test-deps/ /app/
RUN test -x /app/node_modules/.bin/vitest \
    && apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
USER node
'''


def verify(context):
    manifest = json.loads((context / "build-input.json").read_text())
    if (manifest.get("schema") != "rost/azure-build-input/v1" or manifest.get("platform") != "linux/amd64"
            or manifest.get("license_included") is not False): raise ValueError("invalid private build manifest")
    files = manifest["files"]
    actual = set()
    for path in context.rglob("*"):
        if path.is_symlink(): raise ValueError("build context contains an unreviewed link")
        if path.is_file() and path != context / "build-input.json": actual.add(str(path.relative_to(context)))
    if actual != set(files): raise ValueError("build context has missing or extra files")
    for name, expected in files.items():
        with (context / name).open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected: raise ValueError("build input drift")
    return manifest


def image_tags(manifest):
    if manifest.get("rost_input") != "composition-preview":
        return IMAGES.copy()
    revision = manifest.get("rakazo_commit", "")
    if (manifest.get("gurobi_version") != "14.0.0" or manifest.get("rost_version") != "0.1.8-dev.3"
            or not re.fullmatch(r"[0-9a-f]{40}", revision)):
        raise ValueError("unsupported preview deployment identity")
    tag = f"0.1.8-dev.3-gurobi14-{revision[:8]}"
    if "gateway_worker_overlay_sha256" in manifest:
        identity = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        tag += "-gw-" + identity[:16]
    return {name: f"{value.rsplit(':', 1)[0]}:{tag}" for name, value in IMAGES.items()}


def team_postgres_smokes(files):
    paths = []
    for filename in ("team-postgres-smoke.ts", "team-workflows-postgres-smoke.ts"):
        candidates = (f"packages/adapters/src/{filename}", f"packages/adapters/src/teams/{filename}")
        present = [path for path in candidates if f"rakazo/{path}" in files]
        if len(present) != 1:
            raise ValueError(f"expected one frozen Rakazo fixture for {filename}")
        paths.append(present[0])
    return tuple(paths)


def supervisor_base_pin(context):
    dockerfile = context / "rakazo/infra/sandboxes/supervisor/Dockerfile"
    source = dockerfile.read_text(encoding="utf-8")
    pins = re.findall(r"^ARG NODE_IMAGE=node(?::[A-Za-z0-9._-]+)?@(sha256:[a-f0-9]{64})$", source, re.MULTILINE)
    if len(pins) != 1:
        raise ValueError("the refreshed Rakazo supervisor must declare one pinned Node base")
    return "node@" + pins[0]


def refreshed_base_images(manifest, expected):
    refresh = manifest.get("gateway_refresh")
    if refresh is None:
        return None
    if (not isinstance(refresh, dict) or set(refresh) != {"schema", "source_manifest_sha256",
            "source_build_report_sha256", "preparer_sha256", "base_images", "changed_paths"}
            or refresh["schema"] != "rost/azure-gateway-context-refresh/v1"
            or any(not isinstance(refresh[key], str) or not re.fullmatch(r"[a-f0-9]{64}", refresh[key])
                   for key in ("source_manifest_sha256", "source_build_report_sha256", "preparer_sha256"))
            or manifest.get("rost_input") != "composition-preview"
            or "gateway_worker_overlay_sha256" not in manifest):
        raise ValueError("invalid retained gateway context identity")
    bases = refresh["base_images"]
    if (not isinstance(bases, dict) or bases.keys() != expected.keys()
            or any(not isinstance(value, str) or not re.fullmatch(r"[a-z0-9/_-]+@sha256:[0-9a-f]{64}", value)
                   for value in bases.values())):
        raise ValueError("the refreshed context does not pin the original base images")
    return bases


def checked_reuse(document, manifest_sha, images=IMAGES, bases=BASES):
    if (document.get("schema") != "rost/azure-image-build/v1" or document.get("context_manifest_sha256") != manifest_sha
            or document.get("status") not in {"failed", "blocked", "built_unlicensed_smoke_passed"}
            or not re.fullmatch(r"[a-f0-9]{64}", document.get("builder_sha256", ""))):
        raise ValueError("resume requires a finished build of this exact frozen context")
    if set(document.get("images", {})) - set(images) or set(document.get("bases", {})) != set(bases):
        raise ValueError("incomplete or unknown image/base identity")
    for name, value in document["images"].items():
        if (value.get("tag") != images[name] or not re.fullmatch(r"sha256:[a-f0-9]{64}", value.get("id", ""))
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", value.get("platform_id", value["id"]))):
            raise ValueError("invalid reused image identity")
    for value in document["bases"].values():
        if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9/_-]+@sha256:[a-f0-9]{64}", value):
            raise ValueError("invalid reused base digest")
    return document


def recorded_image(tag, root, amd64, previous=None):
    if (amd64.get("Os") != "linux" or amd64.get("Architecture") != "amd64"
            or any(not re.fullmatch(r"sha256:[a-f0-9]{64}", info.get("Id", "")) for info in (root, amd64))):
        raise ValueError("image is missing its Docker launch ID or Linux AMD64 identity")
    record = {"tag": tag, "id": root["Id"], "platform_id": amd64["Id"]}
    if previous and (previous.get("platform_id", previous["id"]) != record["platform_id"]
                     or "platform_id" in previous and previous["id"] != record["id"]):
        raise ValueError("reused image drift")
    return record


def gateway_pair_identity(manifest, worker_sha, gateway_report, codex_banner, images, *, worker_smoke_passed):
    files = manifest["files"]
    gateway_modules = {name.removeprefix("runtime/"): digest for name, digest in files.items()
                       if name.startswith("runtime/gateway/") and name.endswith(".py")}
    if (worker_sha != files[WORKER_TRANSPORT]
            or gateway_report.get("gatewaySha256") != files["runtime/inference_gateway.py"]
            or gateway_report.get("gatewayModules") != gateway_modules):
        raise ValueError("packaged worker or gateway does not match the frozen source")
    if (gateway_report.get("schema"), gateway_report.get("httpStatus"), gateway_report.get("errorCode"),
            gateway_report.get("upstreamRequests")) != ("rost/gateway-status-smoke/v1", 504,
                                                        "INFERENCE_MODEL_WAIT_EXPIRED", 1):
        raise ValueError("invalid gateway timeout smoke receipt")
    match = re.fullmatch(r"codex-cli (\d+\.\d+\.\d+)", codex_banner)
    if not match: raise ValueError("unexpected bundled Codex version")
    return {"schema": "rost/gateway-pair-build/v1", "rakazo_commit": manifest["rakazo_commit"],
            "overlay_sha256": manifest["overlay_sha256"], "codex_version": match[1],
            "worker_source_sha256": worker_sha, "gateway_source_sha256": gateway_report["gatewaySha256"],
            "gateway_module_sha256": gateway_modules,
            "worker_image_id": images["app"]["id"], "gateway_image_id": images["gateway"]["id"],
            "computer_image_id": images["computer"]["id"],
            "signed_status": "passed" if worker_smoke_passed else "legacy_worker_not_qualified"}


def check_loopback_proxy_smoke(report, gateway_sha):
    if (not isinstance(report, dict) or report.get("schema") != "rost/gateway-loopback-proxy-smoke/v1"
            or report.get("gatewaySha256") != gateway_sha
            or report.get("scenarios") != ["complete", "bad_terminal", "buffered", "disconnect"]
            or report.get("dispatches") != [1, 1, 1, 1]
            or not all(type(count) is int for count in report["dispatches"])
            or any(report.get(key) is not True for key in ("synthetic", "earlyText", "terminalGuard",
                                                           "disconnectDrains", "signedStatus"))
            or any(report.get(key) is not False for key in ("actualDeploymentProxy", "providerUsed", "solverStarted"))):
        raise ValueError("invalid offline gateway proxy evidence")


def check_proxied_codex_smoke(report, expected_version, pair):
    if (not isinstance(report, dict) or report.get("schema") != "rost/gateway-codex-loopback-smoke/v2"
            or report.get("status") != "passed" or report.get("version") != expected_version
            or report.get("gatewaySha256") != pair["gateway_source_sha256"]
            or report.get("gatewayModules") != pair["gateway_module_sha256"]
            or type(report.get("provider_requests")) is not int or report["provider_requests"] != 5
            or any(report.get(key) is not True for key in ("guarded_loopback_proxy", "guarded_early_text_before_terminal",
                     "guarded_gateway_handler", "guarded_private_replay_after_resume", "scoped_tool_call",
                     "guarded_rejection_no_tool_or_retry", "gateway_errors_reported_no_retry", "resume_new_process"))
            or any(report.get(key) is not False for key in ("live_provider", "solver_started", "license_read"))):
        raise ValueError("invalid offline proxied Codex evidence")
    return report["schema"]


def check_roster_action_smoke(report, expected_version, pair, fixture_sha256, *, guarded):
    if (not isinstance(report, dict) or report.get("schema") != "rost/codex-roster-action-loopback/v1"
            or report.get("status") != "passed" or report.get("version") != expected_version
            or report.get("fixtureSha256") != fixture_sha256
            or report.get("gatewaySha256") != pair["gateway_source_sha256"]
            or report.get("gatewayModules") != pair["gateway_module_sha256"]
            or type(report.get("provider_requests")) is not int or report["provider_requests"] != 3
            or type(report.get("roster_tool_calls")) is not int or report["roster_tool_calls"] != 2
            or any(report.get(k) is not guarded for k in ("guarded_transport", "guarded_loopback_proxy"))
            or any(report.get(k) is not True for k in ("synthetic_tool_receipts", "read_only_roster_action_suppressed"))
            or any(report.get(k) is not False for k in ("live_provider", "solver_started"))):
        raise ValueError("invalid packaged roster action evidence")


def check_owned_delivery_smoke(report):
    if (not isinstance(report, dict) or report.get("success") is not True
            or type(report.get("numPassedTests")) is not int or report["numPassedTests"] != 1
            or type(report.get("numFailedTests")) is not int or report["numFailedTests"] != 0
            or not isinstance(report.get("testResults"), list) or len(report["testResults"]) != 1):
        raise ValueError("invalid packaged owned roster delivery evidence")
    passed = [
        item for result in report["testResults"] for item in result.get("assertionResults", [])
        if item.get("status") == "passed"
    ]
    if len(passed) != 1 or not passed[0].get("fullName", "").endswith("(model-free)"):
        raise ValueError("packaged roster delivery fixture was not exercised")


def check_app_smoke(report, mode, fixture, *, workbook_sha=None):
    expected = {"schema": "rost/gateway-app-smoke/v1", "mode": mode, "passed": 8 if mode == "worker" else 1,
                "sourceSha256": hashlib.sha256(fixture.encode("utf-8")).hexdigest(),
                "liveProvider": False, "solverStarted": False}
    if workbook_sha is not None:
        expected["workbookSha256"] = workbook_sha
    if (not isinstance(report, dict) or report != expected or type(report["passed"]) is not int
            or report["liveProvider"] is not False or report["solverStarted"] is not False):
        raise ValueError("packaged app smoke receipt does not bind the requested fixture")


def check_recovery_workbook(raw):
    if not 0 < len(raw) <= 128 * 1024:
        raise ValueError("oversized synthetic workbook envelope")
    envelope = json.loads(raw)
    if not isinstance(envelope, dict) or set(envelope) != {"receipt", "workbookBase64"}:
        raise ValueError("invalid synthetic workbook envelope")
    workbook = base64.b64decode(envelope["workbookBase64"], validate=True)
    receipt = envelope["receipt"]
    if (not workbook.startswith(b"PK\x03\x04") or not isinstance(receipt, dict)
            or set(receipt) != {"report", "workbookSha256"}
            or hashlib.sha256(workbook).hexdigest() != receipt["workbookSha256"]):
        raise ValueError("synthetic workbook does not match verified readback")
    report = receipt["report"]
    exact = {"gatewayDispatches": 1, "newSolverJobs": 0, "validationCalls": 1, "verifiedWorkbooks": 1}
    if (not isinstance(report, dict) or report.get("schema") != "rost/gateway-owned-recovery-smoke/v1"
            or any(type(report.get(key)) is not int or report[key] != value for key, value in exact.items())
            or any(report.get(key) is not True for key in ("synthetic", "editedWorkbookRejected", "duplicateRecoveryBlocked"))
            or any(report.get(key) is not False for key in ("providerCalled", "approvalGranted", "deliveryPublished"))):
        raise ValueError("invalid owned-workbook readback evidence")
    return envelope


def build(context, out, jobs=4, timeout=7200, resume=None, minimum_free_gib=5):
    context = context.resolve(strict=True); manifest = verify(context)
    preview = manifest.get("rost_input") == "composition-preview"
    team_fixture, workflows_fixture = team_postgres_smokes(manifest["files"])
    images = image_tags(manifest)
    bases = {name: tag for name, tag in BASES.items() if name != "rust" or not preview}
    retained_bases = refreshed_base_images(manifest, bases)
    if retained_bases is not None and retained_bases["node_slim"] != supervisor_base_pin(context):
        raise ValueError("refreshed supervisor base differs from the pinned Rakazo Dockerfile")
    def sha(path):
        with path.open("rb") as stream: return hashlib.file_digest(stream, "sha256").hexdigest()
    builder_sha = sha(Path(__file__)); manifest_sha = sha(context / "build-input.json")
    previous = checked_reuse(json.loads(resume.read_text()), manifest_sha, images, bases) if resume else None
    if retained_bases is not None and previous and previous["bases"] != retained_bases:
        raise ValueError("resume report differs from the retained immutable base images")
    if out.exists() or out.is_symlink(): raise ValueError("new build evidence directory required")
    out.mkdir(parents=True, mode=0o700)
    result = {"schema": "rost/azure-image-build/v1", "status": "running", "release_qualified": False,
              "license_used": False, "bases": {}, "images": {}, "commands": [],
              "builder_sha256": builder_sha, "context_manifest_sha256": manifest_sha}
    if preview:
        for name in ("rost_version", "gurobi_version", "rost_commit", "rost_target", "rakazo_commit",
                     "rost_preview_sha256", "installer_sha256", "overlay_sha256"):
            if name in manifest: result[name] = manifest[name]
        result["composition_preview"] = True
    result["minimum_build_free_gib"] = minimum_free_gib
    if resume: result["reused_build_report_sha256"] = sha(resume)
    if retained_bases is not None: result["gateway_refresh"] = manifest["gateway_refresh"]
    def save(): (out / "report.json").write_text(json.dumps(result, indent=2) + "\n")
    def run(argv, label, capture=False, *, stdin=None, retain_stdout=True):
        reserve = minimum_free_gib if label.startswith(("build-", "pull-")) else 1
        if shutil.disk_usage(context).free < reserve * 1024**3:
            raise RuntimeError(f"less than {reserve} GiB host free space; stop without pruning user data")
        result["active_stage"] = label; save(); print(f"[image] {label}", flush=True)
        start = time.monotonic()
        with (out / f"{label}.log").open("wb") as log:
            completed = subprocess.run(argv, stdout=subprocess.PIPE if capture else log, stderr=log, timeout=timeout,
                                       **({"input": stdin} if stdin is not None else {}))
            if capture and retain_stdout: log.write(completed.stdout)
        result["commands"].append({"stage": label, "returncode": completed.returncode, "wall_s": time.monotonic() - start})
        save()
        if completed.returncode: raise RuntimeError(f"image build failed in {label}; inspect private evidence")
        return completed.stdout

    @contextmanager
    def disposable_database(role):
        network = f"rost-{role}-smoke-" + uuid.uuid4().hex[:12]
        database = network + "-db"
        run(["docker", "network", "create", "--internal", network], f"{role}-smoke-network")
        try:
            run(["docker", "run", "-d", "--name", database, "--platform", "linux/amd64", "--network", network,
                 "--memory", "512m", "--pids-limit", "128", "-e", "POSTGRES_PASSWORD=disposable-test-only",
                 "-e", "POSTGRES_DB=rakazo", result["bases"]["postgres"]], f"{role}-smoke-database")
            for _ in range(40):
                probe = subprocess.run(["docker", "exec", database, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                if probe.returncode == 0:
                    break
                time.sleep(1)
            else:
                raise RuntimeError("disposable database readiness deadline")
            yield network, database
        finally:
            subprocess.run(["docker", "rm", "-fv", database], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            subprocess.run(["docker", "network", "rm", network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)

    try:
        run(["docker", "info", "--format", "{{json .ServerVersion}}"], "docker-info")
        for name, tag in bases.items():
            if previous:
                tag = previous["bases"][name]
            else:
                if retained_bases is not None: tag = retained_bases[name]
                run(["docker", "pull", "--platform", "linux/amd64", tag], f"pull-{name}")
            details = json.loads(run(["docker", "image", "inspect", "--platform", "linux/amd64", tag], f"inspect-{name}", True))[0]
            if details["Architecture"] != "amd64" or details["Os"] != "linux": raise ValueError("foreign base image")
            digests = details.get("RepoDigests", [])
            if not digests: raise ValueError("base image has no immutable repository digest")
            if retained_bases is not None and retained_bases[name] not in digests:
                raise ValueError("base image differs from the retained reviewed digest")
            result["bases"][name] = retained_bases[name] if retained_bases is not None else digests[0]
        def image(name, dockerfile, directory, args=(), target=None):
            def identify(label, expected=None):
                amd64 = json.loads(run(["docker", "image", "inspect", "--platform", "linux/amd64", images[name]],
                                       label, True))[0]
                launch = json.loads(run(["docker", "image", "inspect", images[name]], label + "-launch-id", True))[0]
                return recorded_image(images[name], launch, amd64, expected)
            if previous and name in previous["images"]:
                result["images"][name] = identify(f"reuse-{name}", previous["images"][name]); save(); return
            command = ["docker", "build", "--platform", "linux/amd64", "--progress", "plain", "-t", images[name], "-f", str(dockerfile)]
            if target: command.extend(["--target", target])
            for arg in args: command.extend(["--build-arg", arg])
            run([*command, str(directory)], f"build-{name}")
            result["images"][name] = identify(f"result-{name}"); save()
        if preview:
            image("rost", context / "Dockerfile.preview-rost", context,
                  (f"RUNTIME_IMAGE={result['bases']['debian']}",))
        else:
            image("rost", context / "Dockerfile.rost", context,
              (f"RUST_IMAGE={result['bases']['rust']}", f"RUNTIME_IMAGE={result['bases']['debian']}",
               f"HIGHS_COMMIT={manifest['highs_commit']}", f"BUILD_JOBS={jobs}",
               "BUILD_CACHE_ID=" + hashlib.sha256(json.dumps({"rost": manifest["rost_commit"], "highs": manifest["highs_commit"],
                   "base": result["bases"]["rust"], "locks": {k: v for k, v in manifest["files"].items() if k.endswith("/Cargo.lock")}},
                   sort_keys=True).encode()).hexdigest()[:20]))
        image("base", context / "rakazo/infra/sandboxes/computer/Dockerfile", context / "rakazo/infra/sandboxes/computer")
        image("member", context / "Dockerfile.computer", context,
              (f"NODE_IMAGE={result['bases']['node']}", f"ROST_IMAGE={images['rost']}",
               f"COMPUTER_IMAGE={images['base']}"), target="member")
        image("computer", context / "Dockerfile.computer", context,
              (f"NODE_IMAGE={result['bases']['node']}", f"ROST_IMAGE={images['rost']}",
               f"COMPUTER_IMAGE={images['base']}"), target="manager")
        suffix = "+cnl-" + manifest["overlay_sha256"][:12] if preview else "+rost-codex"
        if "-gw-" in images["app"]: suffix += "-gw-" + images["app"].rsplit("-gw-", 1)[1]
        provenance = manifest["rakazo_commit"] + suffix
        image("app", context / "rakazo/infra/compose/Dockerfile", context / "rakazo", (f"GIT_SHA={provenance}",))
        image("supervisor", context / "rakazo/infra/sandboxes/supervisor/Dockerfile", context / "rakazo",
              (f"NODE_IMAGE={result['bases']['node_slim']}",))
        image("gateway", context / "Dockerfile.gateway", context, (f"PYTHON_IMAGE={result['bases']['python']}",))
        offline = ["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none"]
        worker_image = result["images"]["app"]["id"]
        worker_sha = run([*offline, "--entrypoint", "sha256sum", worker_image,
                          "/app/" + WORKER_TRANSPORT.removeprefix("rakazo/")],
                         "gateway-pair-worker-source", True).decode().split()[0]
        app_probe = subprocess.run([*offline, "--entrypoint", "sh", worker_image, "-c",
                                    "test -x /app/node_modules/.bin/vitest && command -v git >/dev/null"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        test_app = worker_image
        if app_probe.returncode == 1:
            test_tag = images["app"].replace("rost-rakazo-app:", "rost-rakazo-app-tests:", 1)
            run(["docker", "build", "--platform", "linux/amd64", "--progress", "plain", "-t", test_tag,
                 "--build-arg", f"RELEASE_APP={images['app']}", "-f", "-", str(context / "rakazo")],
                "build-app-test-tooling", stdin=APP_TEST_DOCKERFILE.encode("utf-8"))
            info = json.loads(run(["docker", "image", "inspect", test_tag], "inspect-app-test-tooling", True))[0]
            test_app = info["Id"]
        elif app_probe.returncode != 0:
            raise RuntimeError("the packaged app tooling probe could not start")
        result["test_app"] = {"id": test_app, "release_id": worker_image, "exported": False,
                              "tooling_dockerfile_sha256": hashlib.sha256(APP_TEST_DOCKERFILE.encode()).hexdigest()
                              if test_app != worker_image else None}
        result["test_app"]["git_version"] = run([*offline, "--entrypoint", "git", test_app, "--version"],
                                                "app-test-git-version", True).decode().strip()
        fixture_worker = run([*offline, "--entrypoint", "sha256sum", test_app,
                              "/app/" + WORKER_TRANSPORT.removeprefix("rakazo/")],
                             "gateway-pair-test-worker-source", True).decode().split()[0]
        if fixture_worker != worker_sha:
            raise ValueError("test tooling changed the packaged worker source")
        codex_banner = run([*offline, "--entrypoint", "/opt/codex/bin/codex",
                            result["images"]["computer"]["id"], "--version"],
                           "gateway-pair-codex-version", True).decode().strip()
        codex_pin = re.findall(r'^CODEX_VERSION = "([\d.]+)"$',
                             (context / "runtime/codex_session.py").read_text(), re.MULTILINE)
        if len(codex_pin) != 1 or codex_banner != f"codex-cli {codex_pin[0]}":
            raise ValueError("bundled Codex does not match the frozen wrapper pin")
        status_fixture = context / "runtime/gateway_status_smoke.py"
        fixture_output = run([*offline, "--interactive", "--entrypoint", "python3", result["images"]["gateway"]["id"],
                              "-B", "-I", "-", "--gateway", "/app/inference_gateway.py"],
                             "gateway-pair-provider-timeout", True, stdin=status_fixture.read_bytes())
        fixture_report = out.resolve() / "gateway-status-smoke.json"
        fixture_report.write_bytes(fixture_output)
        gateway_report = json.loads(fixture_output)
        result["gateway_pair"] = gateway_pair_identity(
            manifest, worker_sha, gateway_report, codex_banner, result["images"], worker_smoke_passed=False)
        proxy_fixture = context / "runtime/gateway_proxy_smoke.py"
        proxy_output = run([*offline, "--interactive", "--entrypoint", "python3", result["images"]["gateway"]["id"],
                            "-B", "-I", "-", "--gateway", "/app/inference_gateway.py"],
                           "gateway-loopback-proxy-smoke", True, stdin=proxy_fixture.read_bytes())
        check_loopback_proxy_smoke(json.loads(proxy_output), result["gateway_pair"]["gateway_source_sha256"])
        (out.resolve() / "gateway-loopback-proxy-smoke.json").write_bytes(proxy_output)
        result["gateway_pair"]["loopback_proxy_sha256"] = hashlib.sha256(proxy_output).hexdigest()
        if preview:
            status_sha = run([*offline, "--entrypoint", "sha256sum", worker_image,
                              "/app/" + WORKER_STATUS.removeprefix("rakazo/")],
                             "gateway-pair-worker-status-source", True).decode().split()[0]
            if status_sha != manifest["files"][WORKER_STATUS]:
                raise ValueError("packaged worker status reader does not match the frozen source")
            fixture_status = run([*offline, "--entrypoint", "sha256sum", test_app,
                                  "/app/" + WORKER_STATUS.removeprefix("rakazo/")],
                                 "gateway-pair-test-worker-status-source", True).decode().split()[0]
            if fixture_status != status_sha:
                raise ValueError("test tooling changed the packaged worker status reader")
            worker_fixture = (context / "runtime/gateway_pair_smoke.test.ts").read_text(encoding="utf-8")
            app_driver = (context / "runtime/gateway_vitest_smoke.mjs").read_text(encoding="utf-8")
            worker_proof = run([*offline, "--interactive", "--user", "0:0", "--entrypoint", "node", test_app,
                                "--input-type=module", "-e", app_driver, "worker"], "gateway-pair-worker-timeout", True,
                               stdin=json.dumps({"source": worker_fixture, "receipt": gateway_report}).encode("utf-8"))
            check_app_smoke(json.loads(worker_proof), "worker", worker_fixture)
            result["gateway_pair"].update(signed_status="passed", worker_status_sha256=status_sha,
                                          worker_status_version=2,
                                          gateway_worker_overlay_sha256=manifest["gateway_worker_overlay_sha256"])
        save()
        guarded_output = run([*offline, "--entrypoint", "/opt/office-python/bin/python3",
                              result["images"]["computer"]["id"], "-B", "-I",
                              "/opt/team/runtime/native_protocol_smoke.py", "--codex", "/opt/codex/bin/codex",
                              "--guarded-fixture", "--loopback-proxy"], "codex-guarded-responses-smoke", True)
        guarded_schema = check_proxied_codex_smoke(json.loads(guarded_output), codex_banner, result["gateway_pair"])
        (out.resolve() / "codex-loopback-proxy-smoke.json").write_bytes(guarded_output)
        result["gateway_pair"].update(codex_proxied_smoke_sha256=hashlib.sha256(guarded_output).hexdigest(),
                                      codex_proxied_smoke_schema=guarded_schema)
        roster_fixture_sha = sha(context / "runtime/native_protocol_smoke.py")
        result["roster_action_smoke"] = {}
        for mode in ("buffered", "guarded"):
            guarded = mode == "guarded"
            roster_output = run([*offline, "--entrypoint", "/opt/office-python/bin/python3",
                                 result["images"]["computer"]["id"], "-B", "-I",
                                 "/opt/team/runtime/native_protocol_smoke.py", "--codex", "/opt/codex/bin/codex",
                                 "--roster-action-fixture", "--required-version", codex_pin[0],
                                 *(["--guarded-fixture", "--loopback-proxy"] if guarded else [])],
                                f"codex-roster-action-{mode}-smoke", True)
            check_roster_action_smoke(json.loads(roster_output), codex_banner, result["gateway_pair"],
                                      roster_fixture_sha, guarded=guarded)
            (out.resolve() / f"codex-roster-action-{mode}-smoke.json").write_bytes(roster_output)
            result["roster_action_smoke"][mode] = hashlib.sha256(roster_output).hexdigest()
        if preview:
            with disposable_database("gateway") as (network, database):
                run(["docker", "exec", database, "createdb", "-U", "postgres", "rakazo_checkpoint_image"], "checkpoint-test-database")
                checkpoint_url = f"postgres://postgres:disposable-test-only@{database}:5432/rakazo_checkpoint_image"
                run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", network,
                     "-e", f"DATABASE_URL={checkpoint_url}", test_app,
                     "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], "checkpoint-database-migration")
                run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", network,
                     "-e", f"CHECKPOINT_TEST_DATABASE_URL={checkpoint_url}", test_app,
                     "pnpm", "exec", "vitest", "run", "checkpoint-service.postgres.test.ts", "checkpoint-workspace.postgres.test.ts",
                     "checkpoint-retention.postgres.test.ts", "checkpoint-migration.postgres.test.ts"],
                    "checkpoint-postgres-smoke")
                recovery_id = uuid.uuid4().hex
                recovery_database = "rakazo_checkpoint_" + recovery_id
                recovery_url = f"postgresql://postgres:disposable-test-only@127.0.0.1:5432/{recovery_database}"
                recovery_app_url = f"postgresql://app_{recovery_id}:{uuid.uuid4().hex}@127.0.0.1:5432/{recovery_database}"
                run(["docker", "exec", database, "createdb", "-U", "postgres", recovery_database], "gateway-recovery-database")
                isolated_app = ["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database]
                run([*isolated_app, "-e", f"DATABASE_URL={recovery_url}", test_app,
                     "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], "gateway-recovery-migration")
                runtime = "/opt/team/runtime"
                recovery_raw = run([*offline, "--entrypoint", "/opt/office-python/bin/python3",
                    result["images"]["computer"]["id"], "-IB", runtime + "/gateway_owned_recovery_smoke.py",
                    "--rost", "/opt/rost/bin/rost", "--skill", "/opt/rost/skills/rost",
                    "--gateway", runtime + "/inference_gateway.py", "--observer", runtime + "/rost-job-observer.py",
                    "--timeout-fixture", runtime + "/gateway_status_smoke.py", "--fixture-handoff"],
                    "gateway-owned-recovery-workbook", True, retain_stdout=False)
                envelope = check_recovery_workbook(recovery_raw)
                delivery_source = (context / "runtime/gateway_owned_delivery.postgres.test.ts").read_text(encoding="utf-8")
                delivery_raw = run([*isolated_app, "--user", "0:0", "--interactive", "--entrypoint", "node",
                    "-e", "VERIFY_DATABASE=1", "-e", f"DATABASE_URL={recovery_app_url}", "-e", "ROST_DELIVERY_FIXTURE_PACKAGED=1",
                    "-e", f"ROST_DELIVERY_FIXTURE_DB={recovery_url}", test_app,
                    "--input-type=module", "-e", app_driver, "delivery"], "gateway-owned-delivery-postgres", True,
                    stdin=json.dumps({"source": delivery_source, **envelope}).encode("utf-8"))
                check_app_smoke(json.loads(delivery_raw), "delivery", delivery_source,
                                workbook_sha=envelope["receipt"]["workbookSha256"])
                (out / "gateway-owned-delivery-smoke.json").write_bytes(delivery_raw)
                result["gateway_pair"]["owned_delivery_smoke_sha256"] = hashlib.sha256(delivery_raw).hexdigest()
                save()
        # Vitest writes a temporary config next to /app's root-owned source.
        # This disposable, offline test container is not an agent runtime.
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/contracts/src/agent-workbench.test.ts",
             "apps/api/src/agent-workbench-http.test.ts", "apps/web/src/components/AgentWorkbenchPanel.test.tsx",
             "apps/web/src/components/QuestionFormCard.test.tsx", "packages/db/src/events.test.ts"], "agent-workbench-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/contracts/src/native-agent.test.ts",
             "apps/web/src/components/NativeAgentPanel.test.tsx", "packages/adapters/src/native-helper.test.ts",
             "apps/api/src/developer-access.test.ts"], "native-agent-regression")
        if preview:
            run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
                 "pnpm", "exec", "vitest", "run", "checkpoints-http", "CheckpointTree", "CheckpointsPanel",
                 "checkpoint-service.test.ts", "checkpoint-workspaces.test.ts", "computer-workspace.test.ts", "rost-job-watch.test.ts"],
                "checkpoint-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/adapters/src/team-workflows.test.ts",
             "packages/adapters/src/team-leadership.test.ts", "packages/adapters/src/workflow-text.test.ts",
             "packages/contracts/src/runs.test.ts", "packages/core/src/run-state.test.ts",
             "packages/db/src/events.test.ts", "apps/api/src/thread-target.test.ts",
             "apps/api/src/team-workflows-http.test.ts", "apps/web/src/components/TeamWorkflowsPanel.test.tsx"], "team-workflows-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "apps/api/src/managed-services.test.ts", "apps/api/src/team-http.test.ts",
             "apps/api/src/account-admin.test.ts", "apps/web/src/pages/AccountAdminPanel.test.tsx",
             "apps/web/src/pages/TeamSettingsPanel.test.tsx",
             "apps/web/src/pages/Auth.test.tsx", "apps/web/src/lib/auth-capabilities.test.ts",
             "packages/auth/src/index.test.ts", "packages/db/src/scope.test.ts", "apps/api/src/actor-from-membership.test.ts",
             "apps/api/src/managed-usage.test.ts",
             "apps/web/src/pages/ManagedSettingsPanels.test.tsx", "apps/web/src/pages/team-api.test.ts",
             "packages/adapters/src/managed-reasoning.test.ts",
             "packages/adapters/src/model-selection.test.ts", "packages/adapters/src/ai-consent.test.ts",
             "packages/adapters/src/memory-provider-factory.test.ts",
             "packages/adapters/src/docker-workspace-paths.test.ts", "packages/adapters/src/docker-sandbox.test.ts"], "managed-settings-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", test_app,
             "pnpm", "--filter", "@rakazo/web", "check"], "managed-settings-web-types")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "apps/api/src/workspace-insights.test.ts", "apps/web/src/pages/WorkspaceViews.test.tsx",
             "apps/web/src/components/ManagedModelPicker.test.tsx", "apps/web/src/lib/rule-view-link.test.ts"], "workspace-insights-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/contracts/src/agent-report.test.ts", "packages/adapters/src/agent-report.test.ts",
             "packages/adapters/src/executor.test.ts",
             "apps/web/src/components/AgentReportCard.test.tsx", "apps/web/src/components/PolicyReviewCard.test.tsx",
             *([] if preview else ["apps/web/src/components/RostBackgroundIndicator.test.tsx",
                                   "packages/adapters/src/rost-background-activity.test.ts"])], "agent-chat-ui-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/core/src/thread-subscription.test.ts",
             "packages/core/src/agent-status.test.ts", "packages/adapters/src/executor-readonly-approval.test.ts",
             "apps/web/src/lib/thread-resume.test.ts", "apps/web/src/lib/thread-events.test.ts",
             "apps/web/src/lib/use-optional-service-status.test.tsx", "apps/web/src/proxy-cors.test.ts",
             "apps/web/src/lib/rpc-lifecycle.test.ts",
             "apps/web/src/pages/shell/bot-panel.test.tsx", "apps/web/src/pages/shell/bot-settings.test.tsx",
             "apps/api/src/auth-origins.test.ts",
             "apps/web/src/components/AgentStatusPanel.test.tsx"], "live-chat-recovery-regression")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none", "--entrypoint", "/opt/office-python/bin/python3", images["computer"],
             "-B", "-I", "-m", "unittest", "discover", "-s", "/opt/team/report-tests", "-p", "test_agent_report_reader.py", "-v"], "agent-chat-ui-reader-smoke")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/adapters/src/policy-priorities.test.ts",
             "packages/adapters/src/policy-workflow.test.ts", "packages/adapters/src/policy-edit-launch.test.ts", "packages/adapters/src/rost-conflict-status.test.ts",
             "packages/adapters/src/native-continuity.test.ts",
             "apps/api/src/policy-workflow-http.test.ts", "apps/web/src/components/PolicyOwnerCard.test.tsx",
             "apps/web/src/components/AnsweredForm.test.tsx",
             "apps/api/src/policy-priorities-http.test.ts", "apps/web/src/pages/RulePrioritiesPanel.test.tsx",
             "apps/web/src/lib/right-panel-state.test.ts", "apps/web/src/pages/Shell.test.tsx"], "rule-priorities-regression")
        for package in ("adapters", "api", "worker"):
            run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", test_app,
                 "pnpm", "--filter", "@rakazo/" + package, "check"], "rule-priorities-" + package + "-types")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "-e", "ROST_PRIORITY_TEST_BIN=/opt/rost/bin/rost", "--entrypoint", "/opt/office-python/bin/python3", images["computer"],
             "-B", "-I", "/opt/team/runtime/test_policy_priority_helper.py", "-v"], "rule-priorities-native-compiler-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "-e", "ROST_PRIORITY_TEST_BIN=/opt/rost/bin/rost", "--entrypoint", "/opt/office-python/bin/python3", images["computer"],
             "-B", "-I", "/opt/team/runtime/test_policy_workflow.py", "-v"], "policy-workflow-native-compiler-smoke")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/adapters/src/team-management.test.ts", "apps/api/src/team-http.test.ts"], "team-native-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "packages/core/src/attachments.test.ts",
             "packages/core/src/office-attachments.test.ts", "packages/contracts/src/attachments.test.ts",
             "packages/adapters/src/thread-artifacts.test.ts",
             "packages/adapters/src/office-delivery.test.ts", "apps/api/src/artifacts.test.ts"], "office-delivery-regression")
        run(["docker", "run", "--rm", "--user", "0:0", "--platform", "linux/amd64", "--network", "none", "-e", "NODE_ENV=test", test_app,
             "pnpm", "exec", "vitest", "run", "apps/web/src/components/QuestionCard.test.tsx",
             "apps/web/src/components/AskCard.test.tsx", "packages/core/src/stuck-work.test.ts",
             "packages/adapters/src/stuck-work.test.ts", "packages/db/src/events.test.ts",
             "packages/core/src/action-approval.test.ts", "packages/core/src/answerable-ask.test.ts",
             "apps/api/src/thread-target.test.ts", "packages/adapters/src/job-reconciler.test.ts"], "question-wait-regression")
        with disposable_database("team") as (network, database):
            auth = ["-e", f"BETTER_AUTH_SECRET={secrets.token_hex(32)}",
                    "-e", f"ENCRYPTION_KEY={secrets.token_hex(32)}"]
            env = ["-e", f"DATABASE_URL=postgres://postgres:disposable-test-only@{database}:5432/rakazo",
                   "-e", "ROST_DISPOSABLE_TEAM_DB=1", "-e", "TEAM_MANAGEMENT_ENABLED=1", *auth]
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", network, *env, test_app,
                 "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], "team-database-migration")
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", network, *env, test_app,
                 "pnpm", "exec", "tsx", team_fixture], "team-postgres-smoke")
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", network,
                 *env,
                 test_app, "pnpm", "exec", "tsx", "apps/api/src/workspace-postgres-smoke.ts"], "workspace-postgres-smoke")
            run(["docker", "exec", database, "createdb", "-U", "postgres", "rost_account_admin_test"], "account-test-database")
            account_env = ["-e", "DATABASE_URL=postgresql://postgres:disposable-test-only@127.0.0.1:5432/rost_account_admin_test",
                           "-e", "ROST_DISPOSABLE_ACCOUNTS_DB=1", *auth]
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database, *account_env, test_app,
                 "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], "account-test-migration")
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database, *account_env, test_app,
                 "pnpm", "exec", "tsx", "apps/api/src/account-admin-postgres-smoke.ts"], "account-admin-postgres-smoke")
            run(["docker", "exec", database, "createdb", "-U", "postgres", "rost_workflows_test"], "workflow-test-database")
            workflow_env = ["-e", "DATABASE_URL=postgresql://postgres:disposable-test-only@127.0.0.1:5432/rost_workflows_test",
                            "-e", "ROST_DISPOSABLE_WORKFLOWS_DB=1", *auth]
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database, *workflow_env, test_app,
                 "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], "workflow-test-migration")
            run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database, *workflow_env, test_app,
                 "pnpm", "exec", "tsx", workflows_fixture], "team-workflows-postgres-smoke")
            roster_delivery_source = "packages/adapters/src/runs/executor/roster-delivery-worker.ts"
            if (context / "rakazo" / roster_delivery_source).is_file():
                delivery_test = "packages/adapters/src/policy/roster-launch.postgres.test.ts"
                fixture_sha = sha(context / "rakazo" / delivery_test)
                delivery_worker_sha = sha(context / "rakazo" / roster_delivery_source)
                isolated = ["docker", "run", "--rm", "--platform", "linux/amd64",
                            "--network", "container:" + database]
                inspected = run([*isolated, "--entrypoint", "sha256sum", test_app,
                                 "/app/" + delivery_test, "/app/" + roster_delivery_source],
                                "owned-delivery-test-source", True).decode().splitlines()
                if [line.split()[0] for line in inspected] != [fixture_sha, delivery_worker_sha]:
                    raise ValueError("packaged roster delivery fixture or worker changed")
                run(["docker", "exec", database, "createdb", "-U", "postgres", "rost_usage_smoke"],
                    "owned-delivery-test-database")
                owned_db = "postgresql://postgres:disposable-test-only@127.0.0.1:5432/rost_usage_smoke"
                run([*isolated, "-e", "DATABASE_URL=" + owned_db, test_app, "pnpm",
                     "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"],
                    "owned-delivery-test-migration")
                delivery_driver = (context / "runtime/owned_delivery_vitest_smoke.mjs").read_text(encoding="utf-8")
                proof = run([*isolated, "--user", "0:0", "-e", "NODE_ENV=test",
                             "-e", "ROST_USAGE_SMOKE_DATABASE_URL=" + owned_db, "--entrypoint", "node", test_app,
                             "--input-type=module", "-e", delivery_driver],
                            "owned-delivery-image-postgres-smoke", True)
                check_owned_delivery_smoke(json.loads(proof))
                (out.resolve() / "owned-delivery-postgres-smoke.json").write_bytes(proof)
                result["owned_delivery_smoke"] = {
                    "fixture_sha256": fixture_sha, "worker_sha256": delivery_worker_sha,
                    "report_sha256": hashlib.sha256(proof).hexdigest(),
                }
            if not preview:
                isolated_app = ["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "container:" + database]
                for mode in ("manager_chat", "owner_review"):
                    policy_database = f"rost_policy_edit_{mode}"
                    policy_url = f"postgresql://postgres:disposable-test-only@127.0.0.1:5432/{policy_database}"
                    run(["docker", "exec", database, "createdb", "-U", "postgres", policy_database], f"policy-edit-test-database-{mode}")
                    run([*isolated_app, "-e", f"DATABASE_URL={policy_url}", test_app,
                         "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy"], f"policy-edit-test-migration-{mode}")
                    run([*isolated_app, "--user", "0:0", "-e", "NODE_ENV=test", "-e", f"ROST_POLICY_EDIT_TEST_DB={policy_url}",
                         "-e", "ROST_POLICY_EDIT_TEST_GRAPHILE=1", test_app, "pnpm", "exec", "vitest", "run",
                         "--maxWorkers=1", "-t", mode, "packages/adapters/src/policy-edit-persistence.test.ts",
                         "apps/api/src/policy-edit-session-smoke.test.ts"], f"policy-edit-image-postgres-smoke-{mode}")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none", images["app"],
             "pnpm", "--version"], "app-offline-package-manager-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none", images["rost"],
             "/opt/rost-python/bin/python3", "-B", "-I", "/opt/rost/deploy/container_check.py"], "unlicensed-image-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "--entrypoint", "/opt/office-python/bin/python3", images["computer"], "-B", "-I",
             "/opt/team/runtime/protocol_smoke.py", "--codex", "/opt/codex/bin/codex"], "codex-protocol-image-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "--entrypoint", "/opt/office-python/bin/python3", images["computer"], "-B", "-I",
             "/opt/team/runtime/native_protocol_smoke.py", "--codex", "/opt/codex/bin/codex"], "codex-native-lifecycle-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "--entrypoint", "/opt/office-python/bin/python3", images["member"], "-B", "-I",
             "/opt/team/runtime/member_smoke.py"], "member-without-solver-smoke")
        run(["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
             "--entrypoint", "/opt/office-python/bin/python3", images["member"], "-B", "-I",
             "/opt/team/runtime/protocol_smoke.py", "--codex", "/opt/codex/bin/codex"], "member-codex-protocol-smoke")
        verify(context)
        if sha(Path(__file__)) != builder_sha or sha(context / "build-input.json") != manifest_sha:
            raise ValueError("builder or input manifest changed during build")
        result["status"] = "built_unlicensed_smoke_passed"; result["active_stage"] = None; save(); return result
    except BaseException as exc:
        result.update(status="blocked" if isinstance(exc, FileNotFoundError) else "failed", error_type=type(exc).__name__)
        save(); raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context", required=True, type=Path); parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--resume-build-report", type=Path, help="Reuse only checked image IDs from the exact same frozen context; rerun every check")
    parser.add_argument("--minimum-free-gib", type=int, default=5)
    args = parser.parse_args()
    if not 1 <= args.jobs <= 256: parser.error("finite build capacity required")
    if not 1 <= args.minimum_free_gib <= 1024: parser.error("positive finite disk reserve required")
    build(args.context, args.out, args.jobs, resume=args.resume_build_report, minimum_free_gib=args.minimum_free_gib)
    print(f"Image build evidence: {args.out / 'report.json'}")


if __name__ == "__main__": main()
