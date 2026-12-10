"""Real Docker/Compose rehearsal using only a disposable project and synthetic images."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

from test_rakazo_release import AZURE, archive_rost, build, lock_bytes, make_keys, manifest, package, rollout


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=180).strip()


def fixture_image(root, namespace, marker):
    context = root / ("fixture-" + marker)
    context.mkdir()
    (context / "Dockerfile").write_text(f"FROM debian:bookworm-slim\nRUN echo {marker * 40} > /fixture-version\n")
    logs = root / f"build-{marker}"
    logs.mkdir()
    builder = build.Builder("default", logs)
    tag = builder.build("app", context, context / "Dockerfile")
    try:
        image = builder.publish(namespace, marker, {"app"})["app"]
    except ValueError:
        # These logs describe synthetic images and a local ephemeral registry only.
        for path in sorted(logs.glob("*.log")):
            print(f"{path.name}: {path.read_text()[-1800:]}")
        raise
    return image, tag


def wait_registry(port):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(30):
        try:
            with opener.open(f"http://127.0.0.1:{port}/v2/", timeout=2) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(1)
    raise ValueError("local registry did not become ready")


def exercise(root, name, namespace):
    old, base = fixture_image(root, namespace, "a")
    new, _ = fixture_image(root, namespace, "b")
    archive = root / "package.tar.gz"
    binary = subprocess.check_output(["docker", "run", "--rm", "--network", "none", "--platform", "linux/amd64",
                                      base, "cat", "/bin/true"], timeout=30)
    checksum = archive_rost(archive, binary=binary)
    manager = root / "manager"
    package.stage_package(archive, checksum, manager)
    (manager / "helpers").mkdir()
    (manager / "helpers/test-helper.txt").write_text("synthetic")
    (manager / "release-roster-smoke.sh").write_bytes((AZURE / "release-roster-smoke.sh").read_bytes())
    manager_tag = f"{name}-manager:fixture"
    docker("build", "--platform", "linux/amd64", "--build-arg", f"MEMBER_IMAGE={base}", "--file", str(AZURE / "Dockerfile.provided-agent"),
           "--tag", manager_tag, str(manager))
    docker("run", "--rm", "--network", "none", "--platform", "linux/amd64", manager_tag, "/bin/sh", "-ec",
           'test "$(id -u)" = 1000 && rost && test -r "$ROST_AGENT_SKILL_DIR/SKILL.md" && test -z "${GRB_LICENSE_FILE:-}"')

    env, compose, state = root / ".env", root / "compose.json", root / "state"
    env.touch()
    state.mkdir(mode=0o700)
    fixture = {"image": old, "platform": "linux/amd64", "command": ["/bin/sh", "-c", "sleep 900"], "network_mode": "none"}
    compose.write_bytes(rollout.encoded({"services": {"web": fixture, "unrelated": fixture}}))
    current, destination = root / "old.json", root / "new.json"
    private, public = make_keys(root)
    for path, mark, ref in ((current, "a", old), (destination, "b", new)):
        content = lock_bytes(namespace, mark, ref)
        path.write_bytes(content)
        path.with_suffix(".json.sig").write_bytes(manifest.sign(content, private))
    guard, health, reject = root / "guard", root / "health", root / "reject-new"
    guard.write_text('#!/bin/sh\n[ "$2" = web ]\n')
    # The managed guard below deliberately has no production implementation.
    health.write_text(f'''#!/bin/sh
set -eu
if test -f '{reject}' && test "$3" = '{'b' * 40}'; then exit 1; fi
id=$(docker --host unix:///var/run/docker.sock ps -q --filter "label=com.docker.compose.project=$1" \\
    --filter label=com.docker.compose.service=web)
test "$(docker --host unix:///var/run/docker.sock exec "$id" cat /fixture-version)" = "$3"
''')
    guard.chmod(0o700)
    health.chmod(0o700)
    cfg = root / "target.json"
    cfg.write_text(json.dumps({"id": name, "project": name, "registry": namespace, "socket": "/var/run/docker.sock",
        "directory": str(root), "env_files": [str(env)], "compose_files": [str(compose)], "state": str(state),
        "public_key": str(public), "guard_hook": str(guard), "health_hook": str(health)}))
    # Always use the exact local disposable daemon, even if the environment has a remote Docker context.
    target = rollout.Target(cfg)
    a, a_bytes = manifest.load_signed(current, public)
    b, b_bytes = manifest.load_signed(destination, public)
    try:
        target.run([*target.compose, "up", "-d", "--no-build", "--pull", "never"])
        apply_args = (target, "web", a, a_bytes, b, b_bytes)
        reject.touch()
        try:
            rollout.apply(*apply_args, rollout.plan(*apply_args)[0]["confirmation"])
        except ValueError as error:
            if "previous images recovered" not in str(error):
                raise
        else:
            raise ValueError("failed health did not trigger rollback")
        reject.unlink()
        result = rollout.apply(*apply_args, rollout.plan(*apply_args)[0]["confirmation"])
        if result["status"] != "applied":
            raise ValueError("rollout did not apply")
        reverse = (target, "web", b, b_bytes, a, a_bytes)
        rollout.apply(*reverse, rollout.plan(*reverse)[0]["confirmation"])
        print("Docker smoke passed: manager overlay, scoped promotion, automatic recovery, explicit rollback")
    finally:
        target.run([*target.compose, "down", "--timeout", "1"])


if __name__ == "__main__":
    if not Path("/var/run/docker.sock").is_socket() or sys.platform != "linux":
        raise SystemExit("Use a disposable Linux runner with a local Docker daemon that can run AMD64 images")
    # The stdlib may honor proxies; use the approved local socket for Docker and loopback for the registry.
    import os
    for name in ("DOCKER_CONTEXT", "DOCKER_HOST", "BUILDX_BUILDER", "BUILDKIT_HOST"):
        os.environ.pop(name, None)
    os.environ["DOCKER_HOST"] = "unix:///var/run/docker.sock"
    identifier = "rakazoci-" + uuid.uuid4().hex[:10]
    registry = identifier + "-registry"
    docker("run", "-d", "--rm", "--name", registry, "-p", "127.0.0.1::5000", "registry:2")
    try:
        port = docker("port", registry, "5000/tcp").rsplit(":", 1)[1]
        wait_registry(port)
        with tempfile.TemporaryDirectory(prefix=identifier) as directory:
            exercise(Path(directory), identifier, f"127.0.0.1:{port}/testing/release")
    finally:
        docker("rm", "-f", registry)
