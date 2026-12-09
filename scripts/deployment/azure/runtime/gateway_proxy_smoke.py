"""Offline socket smoke; this does not qualify an operator's deployed reverse proxy."""

import argparse
import base64
from contextlib import closing, contextmanager
from dataclasses import replace
import hashlib
import hmac
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import selectors
import socket
import socketserver
import tempfile
import threading
import time


@contextmanager
def running(server):
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@contextmanager
def relay(port, *, buffered=False):
    """A bounded loopback relay, with intentional buffering for the negative control."""
    class Relay(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=4) as upstream, \
                     selectors.DefaultSelector() as select:
                    select.register(self.request, selectors.EVENT_READ, upstream)
                    select.register(upstream, selectors.EVENT_READ, self.request)
                    self.request.settimeout(4)
                    pending = bytearray()
                    deadline = time.monotonic() + 90
                    while time.monotonic() < deadline:
                        for key, _ in select.select(0.1):
                            sender, receiver = key.fileobj, key.data
                            data = sender.recv(16384)
                            if not data:
                                if sender is upstream and pending:
                                    self.request.sendall(pending)
                                return
                            if buffered and sender is upstream:
                                pending.extend(data)
                                if len(pending) > 1024**2:
                                    return
                            else:
                                receiver.sendall(data)
            except OSError:
                return

    class Server(socketserver.ThreadingTCPServer):
        daemon_threads = True

    with running(Server(("127.0.0.1", 0), Relay)) as listen_port:
        yield listen_port


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def local_gateway(gateway_path):
    spec = importlib.util.spec_from_file_location("gateway_socket_fixture", gateway_path)
    gateway = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gateway)
    return gateway


def smoke(gateway_path, *, proxy_factory=None, probe_disconnect_timing=False, gateway_port=0,
          observe_status=None):
    require(proxy_factory is not None or not (gateway_port or observe_status),
            "fixed ports and worker observations require an explicit proxy fixture")
    gateway = local_gateway(gateway_path)
    from gateway.qualification import compile_offline_probe
    from gateway.responses import SSEDecoder, sse_event

    key = "socket-fixture-only-" * 3
    model = "fixture-upstream"
    early = "synthetic early streaming text"
    encoded = lambda value: base64.urlsafe_b64encode(value).decode().rstrip("=")
    name = "rakazo__workspace_read"
    part = {"type": "output_text", "text": early, "annotations": []}
    message = {"type": "message", "id": "msg_fixture", "status": "completed", "role": "assistant", "content": [part]}
    call = {"type": "function_call", "id": "fc_fixture", "call_id": "call_fixture", "name": name,
            "arguments": '{"path":"fixture.txt"}', "status": "completed"}
    draft = {"id": "resp_fixture", "object": "response", "status": "in_progress", "model": model, "output": []}
    content = {"output_index": 0, "item_id": message["id"], "content_index": 0}
    first = b"".join([
        sse_event("response.created", 0, response=draft),
        sse_event("response.output_item.added", 1, output_index=0, item={**message, "status": "in_progress", "content": []}),
        sse_event("response.content_part.added", 2, **content, part={**part, "text": ""}),
        sse_event("response.output_text.delta", 3, **content, delta=early),
        sse_event("response.output_text.done", 4, **content, text=early),
        sse_event("response.content_part.done", 5, **content, part=part),
        sse_event("response.output_item.done", 6, output_index=0, item=message),
    ])

    def last(valid):
        position = {"output_index": 1, "item_id": call["id"]}
        done_call = call if valid else {**call, "arguments": "{}"}
        return b"".join([
            sse_event("response.output_item.added", 7, output_index=1,
                      item={**call, "arguments": "", "status": "in_progress"}),
            sse_event("response.function_call_arguments.delta", 8, **position, delta=call["arguments"]),
            sse_event("response.function_call_arguments.done", 9, **position, arguments=call["arguments"]),
            sse_event("response.output_item.done", 10, output_index=1, item=call),
            sse_event("response.completed", 11, response={**draft, "status": "completed", "output": [message, done_call],
                      "usage": {"input_tokens": 4, "output_tokens": 2, "total_tokens": 6}}),
        ])

    def status_at(proxy, headers, receipt=None):
        with closing(HTTPConnection("127.0.0.1", proxy, timeout=3)) as status:
            path = "/v2/status" if receipt is None else "/v2/status/" + receipt
            status.request("GET", path, headers=headers)
            answer = status.getresponse()
            require(answer.status == 200, "signed status did not survive proxy")
            return json.loads(answer.read())

    require(not probe_disconnect_timing or proxy_factory is not None, "disconnect timing requires an explicit proxy")
    scenarios = (("disconnect_waiting", "disconnect") if probe_disconnect_timing else
                 ("complete", "bad_terminal", "disconnect_waiting", "disconnect") if proxy_factory is not None else
                 ("complete", "bad_terminal", "buffered", "disconnect"))
    if probe_disconnect_timing:
        gateway.GUARDED_LIMITS = replace(gateway.GUARDED_LIMITS, first_event=2, idle=2)
    counts, cancellations = [], {}
    for scenario in scenarios:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            secret = root / "fixture-key"
            secret.write_text("offline-not-a-provider-key")
            gateway.FAILURE_LOG = root / "failures.jsonl"
            row = {"model": "fixture-private", "provider": "openai", "upstream_model": model,
                   "base_url": "https://fixture.invalid/v1", "credential_file": str(secret), "auth_header": "Authorization",
                   "guarded_responses": True, "upstream_api": "responses", "reasoning_effort": None, "enabled": False}
            runtime = {**gateway.guarded_runtime_profile(), "budget": {}}
            contract = compile_offline_probe(row, runtime, output_cap=gateway.MAX_OUTPUT)
            choice = contract.session_model
            scope = {"space": "smoke-space", "user": "smoke-user", "bot": "smoke-bot", "run": "smoke-run",
                     "model": choice, "nativeLane": "plan", "exp": int(time.time()) + 180}
            payload = encoded(json.dumps(scope).encode())
            auth = "Bearer " + payload + "." + encoded(hmac.digest(key.encode(), payload.encode(), "sha256"))
            headers = {"Authorization": auth, "Content-Type": "application/json"}
            request = json.dumps({"model": choice, "stream": True, "input": "offline fixture",
                                  "tools": [{"type": "function", "name": name}]}).encode()
            ledger = gateway.Ledger(root / "usage.sqlite")
            opening_sent, release, disconnected = threading.Event(), threading.Event(), threading.Event()
            attempts, workers, errors = [], [], []

            def upstream(peer):
                try:
                    with peer, peer.makefile("rb") as stream:
                        peer.settimeout(6)
                        require(stream.readline(4096).startswith(b"POST /v1/responses HTTP/"), "unexpected synthetic path")
                        fields = {}
                        for _ in range(30):
                            line = stream.readline(4096)
                            if line == b"\r\n":
                                break
                            header, value = line.split(b":", 1)
                            fields[header.lower()] = value.strip()
                        body = json.loads(stream.read(int(fields[b"content-length"])))
                        require(body["model"] == model and body["store"] is False, "fixture request was not guarded")
                        if scenario != "disconnect_waiting":
                            peer.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n" + first)
                        opening_sent.set()
                        if scenario.startswith("disconnect"):
                            require(not peer.recv(1), "upstream received unexpected bytes after client left")
                            disconnected.set()
                        else:
                            require(release.wait(5), "fixture client did not release the terminal")
                            peer.sendall(last(scenario != "bad_terminal"))
                except Exception as exc:
                    errors.append(type(exc).__name__)
                    opening_sent.set()

            def dial(host, port, watch):
                require((host, port) == ("fixture.invalid", 443), "fixture refused an external dial")
                attempts.append(1)
                local, peer = socket.socketpair()
                worker = threading.Thread(target=upstream, args=(peer,), daemon=True)
                worker.start()
                workers.append(worker)
                watch.attach(local)
                return local

            def transport(outbound, **kwargs):
                return gateway.open_guarded(outbound, **kwargs, dial=dial)

            runtime_handler = gateway.handler({row["model"]: row}, key, ledger,
                                              guarded_contracts=(contract,), guarded_transport=transport,
                                              offline_qualification=True)
            try:
                def proxy_for(port):
                    return proxy_factory(port) if proxy_factory else relay(port, buffered=scenario == "buffered")

                with running(ThreadingHTTPServer(("127.0.0.1", gateway_port), runtime_handler)) as port, \
                     proxy_for(port) as proxy:
                    conn = HTTPConnection("127.0.0.1", proxy, timeout=5)
                    try:
                        conn.request("POST", "/v1/responses", request, headers=headers)
                        require(opening_sent.wait(4) and not errors, "fixture upstream did not send its opening")
                        if scenario == "buffered":
                            conn.sock.settimeout(0.25)
                            try:
                                conn.sock.recv(1, socket.MSG_PEEK)
                            except TimeoutError:
                                pass
                            else:
                                raise RuntimeError("buffered negative control leaked an early event")
                            finally:
                                conn.sock.settimeout(5)
                            release.set()
                        if scenario == "disconnect_waiting":
                            pending = status_at(proxy, headers)
                            require(pending["state"] == "active" and pending["phase"] == "awaiting_event"
                                    and pending["dispatchAttempted"], "proxy lost the waiting request identity")
                            receipt = pending["requestId"]
                            if observe_status:
                                observe_status(headers, "active", receipt)
                            conn.close()
                        else:
                            with closing(conn.getresponse()) as response:
                                require(response.status == 200, "gateway rejected the synthetic stream")
                                receipt = response.getheader("X-Rost-Inference-Request-Id")
                                require(receipt, "proxy dropped gateway request identity")
                                prelude = bytearray()
                                if scenario != "buffered":
                                    while early.encode() not in prelude and len(prelude) < 16384:
                                        chunk = response.read1(4096)
                                        require(chunk, "stream ended before early text")
                                        prelude.extend(chunk)
                                    require(early.encode() in prelude and b"response.completed" not in prelude
                                            and b"function_call" not in prelude, "proxy did not deliver a guarded text prefix")
                                if observe_status:
                                    observe_status(headers, "active", receipt)
                                if scenario != "disconnect":
                                    release.set()
                                    whole = prelude + response.read()
                                    if scenario == "bad_terminal":
                                        require(b"response.completed" not in whole and b"function_call" not in whole,
                                                "invalid terminal exposed tools or apparent success")
                                    else:
                                        decoder = SSEDecoder(1024**2)
                                        events = [event for event, _ in decoder.feed(whole)]
                                        decoder.finish()
                                        require(events[-1:] == [b"response.completed"]
                                                and events.count(b"response.function_call_arguments.done") == 1
                                                and early.encode() in whole, "valid guarded stream was not delivered")
                    finally:
                        conn.close()
                    cancelled = scenario.startswith("disconnect")
                    if cancelled:
                        require(disconnected.wait(4), "upstream remained live after bounded client disconnect")
                    until = time.monotonic() + 3
                    while True:
                        terminal = status_at(proxy, headers, receipt)
                        if terminal["state"] == "terminal":
                            break
                        require(time.monotonic() < until, "gateway did not settle the synthetic receipt")
                        time.sleep(0.02)
                    expected = "outcome_unknown" if cancelled or scenario == "bad_terminal" else "completed"
                    if cancelled:
                        if probe_disconnect_timing and terminal["outcome"] == "failed":
                            stage = "first_event" if scenario == "disconnect_waiting" else "stream_idle"
                            require(terminal["error"] == {"source": "upstream", "stage": stage,
                                                          "code": "INFERENCE_MODEL_WAIT_EXPIRED"},
                                    "unexplained failure on the disconnect probe")
                            cancellations[scenario], expected = stage, "failed"
                        else:
                            require(terminal["error"]["source"] == "delivery", "proxy did not propagate disconnect")
                            cancellations[scenario] = "delivery"
                        require(terminal["dispatchAttempted"], "disconnect did not retain dispatch uncertainty")
                    require(terminal["outcome"] == expected, "gateway misclassified the proxied outcome")
                    if observe_status:
                        observe_status(headers, expected, receipt)
                    wallet = ledger.view(scope, [row["model"]])["models"][0]
                    require(wallet["calls"] == 1 and wallet["outputReserved"] ==
                            (2 if expected == "completed" else gateway.MAX_OUTPUT), "incorrect usage or replay")
            finally:
                release.set()
                for worker in workers:
                    worker.join(timeout=7)
            require(attempts == [1] and not errors and all(not worker.is_alive() for worker in workers),
                    "synthetic upstream retried, failed, or did not shut down")
            counts.append(len(attempts))
    result = {"schema": "rost/gateway-loopback-proxy-smoke/v1" if proxy_factory is None
              else "rost/gateway-local-proxy-transport-smoke/v1", "synthetic": True,
            "gatewaySha256": hashlib.sha256(Path(gateway_path).read_bytes()).hexdigest(),
            "scenarios": list(scenarios), "dispatches": counts,
            "earlyText": True, "terminalGuard": "bad_terminal" in scenarios,
            "disconnectDrains": all(event == "delivery" for event in cancellations.values()), "signedStatus": True,
            "actualDeploymentProxy": False, "providerUsed": False, "solverStarted": False}
    if proxy_factory is not None:
        result["disconnectObservations"] = cancellations
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", type=Path, default=Path(__file__).with_name("inference_gateway.py"))
    print(json.dumps(smoke(parser.parse_args().gateway)))
