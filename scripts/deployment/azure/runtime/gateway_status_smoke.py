"""Exercise the packaged gateway against a local, clock-controlled provider stall."""
from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import importlib.util
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from unittest.mock import Mock, patch


def smoke(module_path):
    spec = importlib.util.spec_from_file_location("gateway_status_fixture", module_path)
    gateway = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gateway)
    key = "synthetic-signing-key-gateway-fixture-only"
    scope = {"space": "space", "user": "user", "bot": "bot", "run": "run",
             "model": "fixture", "exp": 1600}

    def signed(value):
        def encode(raw): return base64.urlsafe_b64encode(raw).decode().rstrip("=")
        payload = encode(json.dumps(value).encode())
        return f"Bearer {payload}.{encode(hmac.digest(key.encode(), payload.encode(), 'sha256'))}"

    def request(handler, method, path, body=None, scope=scope):
        obj = object.__new__(handler)
        raw = json.dumps(body).encode() if body is not None else b""
        obj.path = path
        obj.connection = SimpleNamespace(settimeout=lambda _value: None)
        obj.headers = {"Authorization": signed(scope), "Content-Length": str(len(raw))}
        obj.rfile, obj.wfile = io.BytesIO(raw), io.BytesIO()
        obj.send_response, obj.send_header, obj.end_headers = Mock(), Mock(), Mock()
        getattr(obj, f"do_{method}")()
        obj.send_response.assert_called_once()
        if path == "/v1/status" and obj.send_response.call_args.args[0] == 200:
            obj.send_header.assert_any_call("X-Rost-Inference-Status-Version", "2")
        return obj.send_response.call_args.args[0], json.loads(obj.wfile.getvalue())

    with tempfile.TemporaryDirectory(prefix="rost-gateway-smoke-") as directory:
        root = Path(directory)
        credential = root / "fixture-key"
        credential.write_text("not-a-provider-key")
        ledger = gateway.Ledger(root / "ledger.sqlite3")
        handler = gateway.handler({"fixture": {"enabled": True, "model": "fixture",
            "base_url": "https://provider.invalid/v1", "credential_file": str(credential),
            "auth_header": "Authorization", "upstream_model": "fixture",
            "upstream_api": "chat_completions"}}, key, ledger)
        elapsed = 0
        samples = []

        def poll(other=scope):
            status, value = request(handler, "GET", "/v1/status", scope=other)
            assert status == 200
            return value

        def wait_for_provider(_request, *, timeout):
            nonlocal elapsed
            assert timeout == 300
            for elapsed in (0, 180, 300):
                value = poll()
                assert value["phase"] == "waiting_provider"
                assert value["remainingMs"] == (300 - elapsed) * 1000
                assert poll({**scope, "run": "different-run"}) == {"phase": "idle"}
                samples.append({"elapsedMs": elapsed * 1000, "status": value})
            assert len({sample["status"]["requestId"] for sample in samples}) == 1
            exact = "/v2/status/" + value["requestId"]
            code, active = request(handler, "GET", exact)
            assert (code, active["state"], active["phase"], active["remainingMs"], active["dispatchAttempted"]) == (
                200, "active", "connecting", 0, True)
            raise TimeoutError("private fixture diagnostic")

        upstream = Mock(side_effect=wait_for_provider)
        with patch.object(gateway, "time", SimpleNamespace(time=lambda: 1000,
                          monotonic=lambda: elapsed)), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway, "UPSTREAM_TIMEOUT", 300), \
                patch.object(gateway, "FAILURE_LOG", root / "failures.jsonl"), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
            code, body = request(handler, "POST", "/v1/responses",
                {"model": "fixture", "input": "Synthetic timeout fixture", "max_output_tokens": 1024})
            assert poll() == {"phase": "idle"}
            assert ledger.view(scope, ["fixture"])["models"][0]["outputReserved"] == 1024
            restarted = gateway.handler({"fixture": {"enabled": True}}, key, ledger)
            path = "/v2/status/" + samples[-1]["status"]["requestId"]
            auth_code, terminal = request(restarted, "GET", path)
            assert (auth_code, terminal["state"], terminal["outcome"], terminal["toolPublication"]) == (
                200, "terminal", "failed", "none")
            assert terminal["error"] == {"source": "upstream", "stage": "provider_wait",
                                         "code": "INFERENCE_MODEL_WAIT_EXPIRED"}
            _, foreign = request(restarted, "GET", path, scope={**scope, "run": "different-run"})
            assert foreign["state"] == "unknown" and "outcome" not in foreign
        upstream.assert_called_once()
        error = body["error"]["code"]
        assert (code, error) == (504, "INFERENCE_MODEL_WAIT_EXPIRED")
        assert "private fixture diagnostic" not in json.dumps(body)
        return {"schema": "rost/gateway-status-smoke/v1", "samples": samples,
                "httpStatus": code, "errorCode": error, "upstreamRequests": upstream.call_count,
                "v2Terminal": terminal,
                "gatewaySha256": hashlib.sha256(module_path.read_bytes()).hexdigest(),
                "gatewayModules": {str(path.relative_to(module_path.parent)): hashlib.sha256(path.read_bytes()).hexdigest()
                                   for path in sorted(module_path.with_name("gateway").rglob("*.py"))}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", type=Path, default=Path(__file__).with_name("inference_gateway.py"))
    print(json.dumps(smoke(parser.parse_args().gateway)))
