"""Start a real Codex app-server and create a thread, never a turn or model request."""
import argparse
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import tempfile
import time


def smoke(binary):
    with tempfile.TemporaryDirectory(prefix="rost-protocol-") as directory:
        environment = {"PATH": os.environ["PATH"], "HOME": directory, "CODEX_HOME": directory,
                       "ROST_OFFLINE_SMOKE_TOKEN": "not-a-live-key"}
        command = [str(binary), "-c", 'model_provider="offline_smoke"',
                   "-c", 'model_providers.offline_smoke.name="Offline smoke"',
                   "-c", 'model_providers.offline_smoke.base_url="http://127.0.0.1:1/v1"',
                   "-c", 'model_providers.offline_smoke.env_key="ROST_OFFLINE_SMOKE_TOKEN"',
                   "-c", 'model_providers.offline_smoke.wire_api="responses"',
                   "app-server", "--listen", "stdio://"]
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   env=environment, cwd=directory, start_new_session=True)
        selector = selectors.DefaultSelector(); selector.register(process.stdout, selectors.EVENT_READ)
        def send(value): process.stdin.write(json.dumps(value).encode() + b"\n"); process.stdin.flush()
        def response(expected):
            deadline = time.monotonic() + 20
            pending = bytearray()
            while time.monotonic() < deadline:
                if process.poll() is not None: raise ValueError("Codex exited during protocol smoke")
                if not selector.select(timeout=0.1): continue
                data = os.read(process.stdout.fileno(), 65536)
                if not data: raise ValueError("Codex protocol EOF")
                pending.extend(data)
                if len(pending) > 1024**2: raise ValueError("Codex protocol cap")
                while b"\n" in pending:
                    line, _, remainder = pending.partition(b"\n"); pending[:] = remainder
                    value = json.loads(line)
                    if value.get("id") == expected:
                        if "error" in value: raise ValueError("Codex rejected protocol request")
                        return value["result"]
            raise TimeoutError("Codex protocol deadline")
        try:
            send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "rost_smoke", "version": "1"},
                  "capabilities": {"experimentalApi": True}}}); response(1)
            send({"method": "initialized", "params": {}})
            send({"id": 2, "method": "thread/start", "params": {"model": "offline-smoke", "cwd": directory,
                  "ephemeral": True, "approvalPolicy": "never", "sandbox": "workspace-write",
                  "dynamicTools": [{"type": "namespace", "name": "rakazo", "description": "Test tools",
                      "tools": [{"type": "function", "name": "ask_user", "description": "Ask",
                                 "inputSchema": {"type": "object", "properties": {}}}]}]}})
            result = response(2)
            if not isinstance(result.get("thread", {}).get("id"), str): raise ValueError("missing thread identity")
            return {"status": "handshake_passed", "turn_started": False, "live_model_used": False}
        finally:
            selector.close(); process.stdin.close()
            try: os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError: pass
            try: process.wait(timeout=5)
            except subprocess.TimeoutExpired: os.killpg(process.pid, signal.SIGKILL); process.wait()
            process.stdout.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--codex", type=Path, required=True)
    print(json.dumps(smoke(parser.parse_args().codex)))
