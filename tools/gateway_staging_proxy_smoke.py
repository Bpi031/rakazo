"""Exercise one private GW03 proxy with the reviewed Linux AMD64 images and a synthetic upstream."""

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid


RUNTIME = Path(__file__).resolve().parents[1] / "scripts/deployment/azure/runtime"
sys.path.insert(0, str(RUNTIME))
from gateway.activation import PROXY_CHECKS
from gateway.qualification import is_digest, pair_revision, read_evidence
from gateway_caddy_smoke import loopback_config


CADDY = "docker.io/library/caddy@sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424"
BACKEND, FRONT = 18080, 18081
READY = "rost-gw03-staging"
OPTIONS = ("--platform", "linux/amd64", "--pull", "never", "--cap-drop", "ALL",
           "--security-opt", "no-new-privileges", "--read-only", "--user", "1000:1000")


# Only fixture code is sent to the runtime; imports and Codex come from the inspected images.
DRIVER = r'''
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPConnection
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import time

role = sys.argv[1]
root = Path('/app' if role == 'gateway' else '/opt/team/runtime')
def invoke(port, path, payload=None):
    with closing(HTTPConnection('127.0.0.1', port, timeout=3)) as conn:
        conn.request('GET' if payload is None else 'POST', path, payload)
        response = conn.getresponse()
        return response.status, response.read(16384)

def ready(port, path, expected=None):
    until = time.monotonic() + 8
    while time.monotonic() < until:
        try:
            status, body = invoke(port, path)
            if status == 200 and (expected is None or body == expected): return
        except OSError:
            pass
        time.sleep(0.1)
    raise ValueError('isolated staging fixture not ready')

@contextmanager
def staged_proxy(port):
    if port != 18080:
        raise ValueError('fixture did not bind the reviewed upstream port')
    yield 18081

def observe(headers, outcome, receipt):
    body = json.dumps({'capability': headers['Authorization'].removeprefix('Bearer '),
                       'receipt': receipt, 'outcome': outcome}).encode()
    if invoke(18082, '/observe', body)[0] != 204:
        raise ValueError(f'packaged worker did not observe {outcome}')

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

ready(18081, '/__rost_fixture_ready', b'rost-gw03-staging')
ready(18082, '/proof')
payload = json.load(sys.stdin)
with tempfile.TemporaryDirectory(prefix='rost-gw03-') as directory:
    fixtures = Path(directory)
    for name in ('gateway_proxy_smoke', 'native_protocol_smoke'):
        (fixtures / (name + '.py')).write_text(payload[name], encoding='utf-8')
    (fixtures / 'inference_gateway.py').symlink_to(root / 'inference_gateway.py')
    (fixtures / 'gateway').symlink_to(root / 'gateway', target_is_directory=True)
    name = 'gateway_proxy_smoke' if role == 'gateway' else 'native_protocol_smoke'
    spec = importlib.util.spec_from_file_location('stage_fixture', fixtures / (name + '.py'))
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    if role == 'gateway':
        result = fixture.smoke(root / 'inference_gateway.py', proxy_factory=staged_proxy,
                               gateway_port=18080, observe_status=observe)
        result['gatewayModules'] = {f'gateway/{path.name}': sha(path) for path in (root / 'gateway').glob('*.py')}
        status, data = invoke(18082, '/proof')
        if status != 200: raise ValueError('missing packaged worker proof')
        result['worker'] = json.loads(data)
    else:
        result = fixture.smoke(Path('/opt/codex/bin/codex'), guarded_fixture=True,
                               proxy_factory=staged_proxy, gateway_port=18080)
    print(json.dumps(result))
'''


def sha(data):
    return hashlib.sha256(data).hexdigest()


def docker(socket_path):
    socket_path = Path(socket_path)
    if not socket_path.is_absolute() or not socket_path.is_socket():
        raise ValueError("an explicit local Docker Unix socket is required")
    cmd = ["docker", "--host", f"unix://{socket_path.resolve(strict=True)}"]
    env = {"PATH": os.environ.get("PATH", os.defpath)}

    def call(*args, data=None, timeout=30):
        result = subprocess.run([*cmd, *args], input=data, capture_output=True, timeout=timeout, env=env)
        if result.returncode:
            raise ValueError(f"isolated Docker {args[0]} failed: {result.stderr.decode(errors='replace')[-1800:]}")
        return result.stdout

    return call


def verify_images(call, report):
    for role in ("app", "gateway", "computer"):
        image = report["images"][role]
        live = json.loads(call("image", "inspect", "--format", "{{json .Id}}", image["tag"]))
        selected = json.loads(call("image", "inspect", "--platform", "linux/amd64", "--format",
                                   "[{{json .Id}},{{json .Os}},{{json .Architecture}}]", image["tag"]))
        if live != image["id"] or selected != [image["platform_id"], "linux", "amd64"]:
            raise ValueError(f"unreviewed {role} image")


def reviewed_proxy_receipt(target, build, config, transport, codex):
    pair = build["gateway_pair"]
    for result in (transport, codex):
        if (result.get("gatewaySha256") != pair["gateway_source_sha256"]
                or result.get("gatewayModules") != pair["gateway_module_sha256"]):
            raise ValueError("fixture runtime differs from the packaged gateway")
    cases = ["complete", "bad_terminal", "disconnect_waiting", "disconnect"]
    if (transport.get("scenarios") != cases or transport.get("dispatches") != [1, 1, 1, 1]
            or transport.get("disconnectObservations") != {case: "delivery" for case in cases[2:]}
            or any(transport.get(key) is not True for key in ("earlyText", "terminalGuard", "disconnectDrains", "signedStatus", "synthetic"))
            or transport.get("providerUsed") is not False or transport.get("solverStarted") is not False):
        raise ValueError("staging transport did not pass all scenarios")
    if (codex.get("status") != "passed" or codex.get("version") != f"codex-cli {pair['codex_version']}"
            or codex.get("provider_requests") != 5
            or any(codex.get(key) is not True for key in ("native_cli", "guarded_gateway_handler", "scoped_tool_call",
                 "guarded_injected_proxy_fixture", "guarded_early_text_before_terminal", "guarded_private_replay_after_resume",
                 "guarded_rejection_no_tool_or_retry", "gateway_errors_reported_no_retry"))
            or any(codex.get(key) is not False for key in ("live_provider", "solver_started", "license_read"))):
        raise ValueError("pinned Codex did not pass the staging proxy")
    if transport.get("worker") != {"workerSourceSha": pair["worker_source_sha256"],
                                   "workerStatusSha": pair["worker_status_sha256"], "active": 4, "terminal": 4,
                                   "requests": {"v1": 4, "discover": 4, "exact": 4}}:
        raise ValueError("missing exact signed receipts from the packaged worker")
    return {"schema": "rost/gateway-proxy-smoke/v1", "target": target, "pairRevision": pair_revision(build),
            "proxyRevision": sha(config), "synthetic": True, "checks": dict.fromkeys(PROXY_CHECKS, True)}


def run(args):
    if not re.fullmatch(r"gw03-[a-z0-9][a-z0-9-]{0,50}", args.target):
        raise ValueError("target must be a private gw03-* fixture target")
    build = read_evidence(args.build_report, args.build_sha256)
    pair_revision(build)
    call = docker(args.docker_socket)
    verify_images(call, build)
    # No daemon pulls in the harness. The official platform image must already be present.
    caddy_image = json.loads(call("image", "inspect", "--format",
                                 "[{{json .Id}},{{json .Os}},{{json .Architecture}}]", CADDY))
    if not caddy_image[0].startswith("sha256:") or not is_digest(caddy_image[0][7:]) or caddy_image[1:] != ["linux", "amd64"]:
        raise ValueError("unexpected pinned Caddy platform")
    out = args.out.resolve()
    out.mkdir(mode=0o700)
    config = (json.dumps(loopback_config(FRONT, BACKEND, READY), sort_keys=True, indent=2) + "\n").encode()
    config_path = out / "proxy.json"
    config_path.write_bytes(config)
    config_path.chmod(0o644)
    marker = "rost-gw03-" + uuid.uuid4().hex[:12]
    proxy, worker = marker + "-proxy", marker + "-worker"
    joined = ("--network", "container:" + proxy)
    with ExitStack() as cleanup:
        access = ":rw,nosuid,nodev,uid=1000,gid=1000,mode=0700"
        call("create", "--name", proxy, *OPTIONS, "--network", "none", "--tmpfs", "/data" + access,
             "--tmpfs", "/config" + access, "--entrypoint", "/bin/sh", CADDY, "-ec",
             'printf "%s" "$1" > /config/gw03.json; exec caddy run --config /config/gw03.json',
             "gw03", config.decode())
        cleanup.callback(call, "rm", "-f", "-v", proxy)
        call("start", proxy)
        proxy_identity = json.loads(call("container", "inspect", "--format",
                                        "[{{json .Image}},{{json .HostConfig.NetworkMode}}]", proxy))
        if proxy_identity != [caddy_image[0], "none"]:
            raise ValueError("isolated Caddy is not running the reviewed config")
        version = call("exec", proxy, "caddy", "version").decode().split()[0]
        if version != "v2.11.9":
            raise ValueError("unexpected staged Caddy version")
        call("create", "--name", worker, *OPTIONS, *joined, "--entrypoint", "node", build["images"]["app"]["id"],
             "--input-type=module", "-e", (RUNTIME / "gateway_staging_worker.mjs").read_text())
        cleanup.callback(call, "rm", "-f", "-v", worker)
        call("start", worker)
        fixtures = {name: (RUNTIME / f"{name}.py").read_text() for name in
                    ("gateway_proxy_smoke", "native_protocol_smoke")}
        payload = json.dumps(fixtures).encode()
        results = []
        for role, python in (("gateway", "python3"), ("computer", "/opt/office-python/bin/python3")):
            instance = marker + "-" + role
            call("create", "-i", "--name", instance, *OPTIONS, *joined,
                 "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777", "--entrypoint", python, build["images"][role]["id"],
                 "-IB", "-c", DRIVER, role)
            cleanup.callback(call, "rm", "-f", "-v", instance)
            results.append(json.loads(call("start", "-ai", instance, data=payload, timeout=150)))
        if call("exec", proxy, "cat", "/config/gw03.json") != config:
            raise ValueError("isolated Caddy config differs from its staging receipt")
        receipt = reviewed_proxy_receipt(args.target, build, config, *results)
    details = {"proxyImage": CADDY, "proxyVersion": version, "packagedBuild": args.build_sha256,
               "fixtureSources": {name: sha(source.encode()) for name, source in fixtures.items()},
               "transport": results[0], "pinnedCodex": results[1], "externalNetwork": False,
               "publicIngressTested": False, "rolloutAuthorized": False}
    (out / "observations.json").write_text(json.dumps(details, indent=2) + "\n")
    (out / "proxy-smoke.json").write_text(json.dumps(receipt, indent=2) + "\n")
    return receipt


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True)
    parser.add_argument("--docker-socket", type=Path, required=True)
    parser.add_argument("--build-report", type=Path, required=True)
    parser.add_argument("--build-sha256", required=True)
    parser.add_argument("--out", type=Path, required=True)
    try:
        print(json.dumps(run(parser.parse_args()), indent=2))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"GW03 staging did not pass: {error}\n")
