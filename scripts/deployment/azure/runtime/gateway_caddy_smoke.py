"""Verify a pinned Caddy proxy on loopback; never use production config or endpoints."""

import argparse
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPConnection, HTTPException
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import tempfile
import time


HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def file_sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def loopback_config(port, backend, ready, *, low_latency=False):
    reverse = {"handler": "reverse_proxy", "upstreams": [{"dial": f"127.0.0.1:{backend}"}],
               "transport": {"protocol": "http", "versions": ["1.1"], "compression": False}}
    if low_latency:
        reverse["flush_interval"] = -1
    return {"admin": {"disabled": True, "config": {"persist": False}},
            "apps": {"http": {"servers": {"fixture": {"listen": [f"127.0.0.1:{port}"],
                "automatic_https": {"disable": True},
                "routes": [
                    {"match": [{"path": ["/__rost_fixture_ready"]}],
                     "handle": [{"handler": "static_response", "body": ready}], "terminal": True},
                    {"match": [{"path": ["/v1/responses", "/v1/status", "/v2/status", "/v2/status/*"]}],
                     "handle": [reverse], "terminal": True},
                ]}}}}}


def fixture_env(root):
    return {"PATH": os.defpath, "HOME": str(root), "XDG_CONFIG_HOME": str(root / "config"),
            "XDG_DATA_HOME": str(root / "data")}


@contextmanager
def caddy_proxy(binary, backend, *, low_latency=False):
    with tempfile.TemporaryDirectory(prefix="rost-caddy-proxy-") as directory:
        root = Path(directory).resolve()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reserve:
            reserve.bind(("127.0.0.1", 0))
            listen = reserve.getsockname()[1]
        token = secrets.token_hex(16)
        path = root / "proxy.json"
        path.write_text(json.dumps(loopback_config(listen, backend, token, low_latency=low_latency)), encoding="ascii")
        with (root / "caddy.log").open("wb") as log:
            proc = subprocess.Popen([str(binary), "run", "--config", str(path)], cwd=root, env=fixture_env(root),
                                    stdin=subprocess.DEVNULL, stdout=log, stderr=log)
            try:
                deadline = time.monotonic() + 8
                while proc.poll() is None and time.monotonic() < deadline:
                    try:
                        with closing(HTTPConnection("127.0.0.1", listen, timeout=0.2)) as conn:
                            conn.request("GET", "/__rost_fixture_ready")
                            response = conn.getresponse()
                            if response.status == 200 and response.read(128).decode("ascii") == token:
                                break
                    except (OSError, HTTPException, UnicodeError):
                        pass
                    time.sleep(0.02)
                else:
                    raise ValueError("the isolated Caddy fixture did not start")
                yield listen
                if proc.poll() is not None:
                    raise ValueError("the isolated Caddy fixture exited during the smoke")
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)


def smoke(binary, sha, *, gateway=None, codex=None, low_latency_probe=False):
    binary = Path(binary).resolve(strict=True)
    if (not re.fullmatch(r"[a-f0-9]{64}", sha) or not binary.is_file() or not os.access(binary, os.X_OK)
            or file_sha(binary) != sha):
        raise ValueError("Caddy does not match the approved local binary")
    with tempfile.TemporaryDirectory(prefix="rost-caddy-version-") as directory:
        root = Path(directory).resolve()
        result = subprocess.run([str(binary), "version"], cwd=root, env=fixture_env(root),
                                check=True, capture_output=True, text=True, timeout=8)
        version = result.stdout.strip().partition(" ")[0]
        if not re.fullmatch(r"v\d+\.\d+\.\d+", version):
            raise ValueError("unexpected Caddy version")
    transport_smoke = load("gateway_proxy_smoke")
    gateway_result = transport_smoke.smoke(gateway or HERE / "inference_gateway.py",
                                          proxy_factory=lambda port: caddy_proxy(binary, port))
    low_latency = (transport_smoke.smoke(gateway or HERE / "inference_gateway.py", probe_disconnect_timing=True,
                                         proxy_factory=lambda port: caddy_proxy(binary, port, low_latency=True))
                   if low_latency_probe else None)
    native = (load("native_protocol_smoke").smoke(
        Path(codex).resolve(strict=True), guarded_fixture=True, proxy_factory=lambda port: caddy_proxy(binary, port))
        if codex else None)
    if file_sha(binary) != sha:
        raise ValueError("Caddy changed while running the smoke")
    return {"schema": "rost/gateway-caddy-loopback-smoke/v1", "caddyVersion": version, "caddySha256": sha,
            "gateway": gateway_result, "lowLatencyProbe": low_latency, "codex": native,
            "actualDeploymentProxy": False, "liveProvider": False, "solverStarted": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--caddy", type=Path, required=True)
    parser.add_argument("--caddy-sha256", required=True)
    parser.add_argument("--gateway", type=Path)
    parser.add_argument("--codex", type=Path)
    parser.add_argument("--probe-low-latency", action="store_true")
    args = parser.parse_args()
    print(json.dumps(smoke(args.caddy, args.caddy_sha256, gateway=args.gateway, codex=args.codex,
                           low_latency_probe=args.probe_low_latency)))
