"""One real Codex turn against a local deterministic Responses stub; no live LLM."""
from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import tempfile
import threading
import time

if __package__:
    from .vision_fixture import large_png_url
else:
    from vision_fixture import large_png_url

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("offline_azure_gateway", ROOT / "scripts/deployment/azure/runtime/inference_gateway.py")
gateway = importlib.util.module_from_spec(spec); spec.loader.exec_module(gateway)


def smoke(codex, question=False, image=False):
    requests = []
    picture = large_png_url() if image else None
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args): pass
        def do_POST(self):
            size = int(self.headers.get("Content-Length", "0"))
            limit = gateway.SESSION_WIRE_BYTES if picture else gateway.MAX_BODY
            if self.path != "/v1/responses" or not 0 < size <= limit or requests:
                self.send_error(400); return
            body = json.loads(self.rfile.read(size))
            try: checked = gateway.checked_request(body, {"model": "offline-smoke"})
            except ValueError as error:
                self.send_error(400); requests.append({"accepted": False, "reason": str(error),
                    "tool_types": sorted({row.get("type", "unknown") for row in body.get("tools", [])})}); return
            media_bytes = gateway.check_responses_images(checked, bool(picture))
            if picture and (media_bytes != len(picture) or size - media_bytes > gateway.MAX_BODY
                            or not any(part.get("image_url") == picture for item in checked["input"]
                                       if isinstance(item.get("content"), list) for part in item["content"])):
                requests.append({"accepted": False, "reason": "image did not reach the expected input"})
                self.send_error(400); return
            requests.append({"accepted": True, "tools": len(checked.get("tools", [])), "stream": body.get("stream"),
                             "media_bytes": media_bytes})
            item = {"id": "msg_offline", "type": "message", "role": "assistant", "status": "completed",
                    "content": [{"type": "output_text", "text": "offline-ok", "annotations": []}]}
            if question:
                item = {"id": "fc_offline", "type": "function_call", "name": "ask_user", "namespace": "rakazo",
                        "call_id": "call_offline", "arguments": json.dumps({"question": "Keep or review?", "options": ["Keep", "Review"]}),
                        "status": "completed"}
            response = {"id": "resp_offline", "object": "response", "created_at": 1, "status": "completed",
                "model": "offline-smoke", "output": [item], "usage": {"input_tokens": 10, "output_tokens": 2,
                "total_tokens": 12, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}
            events = [
                {"type": "response.created", "response": {**response, "output": [], "status": "in_progress"}},
                {"type": "response.output_item.added", "output_index": 0, "item": {**item, "content": [], "status": "in_progress"}},
                {"type": "response.content_part.added", "item_id": item["id"], "output_index": 0, "content_index": 0,
                 "part": {"type": "output_text", "text": "", "annotations": []}},
                {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": "offline-ok"},
                {"type": "response.output_text.done", "item_id": item["id"], "output_index": 0, "content_index": 0, "text": "offline-ok"},
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {"type": "response.completed", "response": response},
            ]
            if question:
                events = [{"type": "response.created", "response": {**response, "output": [], "status": "in_progress"}},
                    {"type": "response.output_item.added", "output_index": 0, "item": {**item, "arguments": "", "status": "in_progress"}},
                    {"type": "response.function_call_arguments.delta", "item_id": item["id"], "output_index": 0, "delta": item["arguments"]},
                    {"type": "response.output_item.done", "output_index": 0, "item": item},
                    {"type": "response.completed", "response": response}]
            self.send_response(200); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
            for index, event in enumerate(events):
                event["sequence_number"] = index
                self.wfile.write(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode())
            self.wfile.flush()
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix="rost-codex-stub-") as directory:
            base = f"http://127.0.0.1:{server.server_port}/v1"
            command = [str(codex), "-c", 'model_provider="offline"', "-c", 'model_providers.offline.name="Offline stub"',
                "-c", f"model_providers.offline.base_url={json.dumps(base)}",
                "-c", 'model_providers.offline.env_key="OFFLINE_STUB_TOKEN"', "-c", 'model_providers.offline.wire_api="responses"',
                "-c", 'web_search="disabled"', "-c", 'features.multi_agent=false',
                "-c", 'analytics.enabled=false', "-c", 'feedback.enabled=false', "-c", 'history.persistence="none"',
                "-c", 'otel.metrics_exporter="none"', "-c", 'otel.trace_exporter="none"', "-c", 'otel.exporter="none"',
                "-c", 'model_providers.offline.request_max_retries=0', "-c", 'model_providers.offline.stream_max_retries=0',
                "app-server", "--listen", "stdio://"]
            environment = {"HOME": directory, "CODEX_HOME": directory, "PATH": os.environ["PATH"], "OFFLINE_STUB_TOKEN": "fake-local-only"}
            child = subprocess.Popen(command, cwd=directory, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, start_new_session=True)
            selector = selectors.DefaultSelector(); selector.register(child.stdout, selectors.EVENT_READ)
            def send(value): child.stdin.write(json.dumps(value).encode() + b"\n"); child.stdin.flush()
            pending = bytearray(); transcript = []
            send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "rost_stub", "version": "1"},
                  "capabilities": {"experimentalApi": True}}})
            try:
                deadline = time.monotonic() + 45
                while time.monotonic() < deadline:
                    if child.poll() is not None: raise ValueError("Codex stub process exited")
                    if not selector.select(timeout=0.1): continue
                    data = os.read(child.stdout.fileno(), 65536)
                    if not data: raise ValueError("Codex stub protocol EOF")
                    pending.extend(data)
                    if len(pending) > 2 * 1024**2: raise ValueError("protocol cap")
                    while b"\n" in pending:
                        line, _, rest = pending.partition(b"\n"); pending[:] = rest; event = json.loads(line)
                        transcript.append(event.get("method") or f"response:{event.get('id')}")
                        if event.get("error"): raise ValueError("Codex rejected offline protocol")
                        if event.get("id") == 1:
                            send({"method": "initialized", "params": {}})
                            send({"id": 2, "method": "thread/start", "params": {"model": "offline-smoke", "cwd": directory,
                                "approvalPolicy": "never", "sandbox": "workspace-write", "ephemeral": True,
                                "dynamicTools": [{"type": "namespace", "name": "rakazo", "description": "Test",
                                    "tools": [{"type": "function", "name": "ask_user", "description": "Ask",
                                               "inputSchema": {"type": "object", "properties": {}}}]}]}})
                        elif event.get("id") == 2:
                            inputs = [{"type": "text", "text": "Return the offline test result. Do not run any tools."}]
                            if picture:
                                inputs.append({"type": "image", "url": picture})
                            send({"id": 3, "method": "turn/start", "params": {"threadId": event["result"]["thread"]["id"],
                                  "input": inputs}})
                        elif question and event.get("method") == "item/tool/call":
                            params = event["params"]
                            if params.get("namespace") != "rakazo" or params.get("tool") != "ask_user" or params.get("callId") != "call_offline":
                                raise ValueError(f"unexpected dynamic-tool mapping: {json.dumps(params)}")
                            return {"status": "question_dispatched", "live_llm_used": False, "requests": requests,
                                    "namespace": params["namespace"], "arguments": params["arguments"], "events": transcript}
                        elif event.get("method") == "turn/completed":
                            if event["params"]["turn"]["status"] != "completed" or not requests or not requests[0]["accepted"]:
                                raise ValueError(f"offline turn failed: {json.dumps({'requests': requests, 'turn_error': event['params']['turn'].get('error')})}")
                            return {"status": "passed", "live_llm_used": False, "requests": requests, "events": transcript}
                raise TimeoutError("offline Codex turn exceeded deadline")
            finally:
                selector.close(); child.stdin.close()
                try: os.killpg(child.pid, signal.SIGTERM)
                except ProcessLookupError: pass
                try: child.wait(timeout=5)
                except subprocess.TimeoutExpired: os.killpg(child.pid, signal.SIGKILL); child.wait()
                child.stdout.close()
    finally: server.shutdown(); server.server_close(); thread.join(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument("--codex", required=True, type=Path)
    parser.add_argument("--question", action="store_true")
    parser.add_argument("--image", action="store_true")
    args = parser.parse_args(); print(json.dumps(smoke(args.codex, args.question, args.image), indent=2))
