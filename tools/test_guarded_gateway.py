"""Offline route tests using the real handler and a controlled SSE upstream."""
import base64
from contextlib import contextmanager
import hmac
import importlib.util
import io
import json
from pathlib import Path
import ssl
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import test_gateway_qualification as qualification
import test_gateway_responses as fixture


SPEC = importlib.util.spec_from_file_location("guarded_gateway_test", fixture.RUNTIME / "inference_gateway.py")
gateway = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gateway)
q = qualification.q
from gateway import metrics, rollback


class GuardedGatewayTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        credential = self.root / "credential"
        credential.write_text("fixture")
        self.row = {"model": "candidate", "provider": "openai", "upstream_model": fixture.MODEL,
                    "base_url": "https://api.openai.com/v1", "credential_file": str(credential),
                    "auth_header": "Authorization", "guarded_responses": True, "upstream_api": "responses",
                    "reasoning_effort": None, "enabled": False, "input_modalities": ["text", "image"],
                    "parallel_tool_calls": True}
        self.scope = {"space": "fixture-space", "user": "fixture-user", "bot": "fixture-bot", "run": "fixture-run",
                      "model": "candidate", "nativeLane": "execute", "exp": 1200}
        self.key = "x" * 48
        self.ledger = gateway.Ledger(self.root / "ledger.db")
        self.store = gateway.Continuations(self.root / "continuations.db")
        self.build = qualification.build_fixture()
        self.contract = self.compile_contract()
        self.scope["model"] = self.contract.session_model
        self.wire = None
        self.handler = gateway.handler({"candidate": self.row}, self.key, self.ledger, self.store,
                                       guarded_transport=self.open_fixture, guarded_contracts=[self.contract])
        self.clock = patch.object(gateway.time, "time", return_value=1000)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    def compile_contract(self, *, row=None, structured=False, efforts=None, **approved):
        row = row or self.row
        runtime = {**gateway.guarded_runtime_profile(), "budget": self.ledger.model_limits.get(row["model"], {})}
        profile = q.runtime_profile_for_review(runtime, structured_output=structured)
        cap = row.get("max_output_tokens", gateway.MAX_OUTPUT)
        receipt = {"schema": q.SCHEMA, "probe": "approved-synthetic-live-upstream",
                   "pairRevision": q.pair_revision(self.build), "routeProfile": q.route_profile(row, profile),
                   "efforts": efforts or {}, "results": {
                       **{name: qualification.result() for name in q.REQUIRED},
                       "output_limit": qualification.result(tokens=cap),
                       **{name: qualification.result(status) for name, status in approved.items()},
                   }}
        return q.compile_contract(row, "fixture", receipt, self.build, runtime,
                                  output_cap=cap, structured_output=structured)

    def bind(self, *, row=None, **approved):
        row = row or self.row
        self.contract = self.compile_contract(row=row, **approved)
        self.scope["model"] = self.contract.session_model
        self.handler = gateway.handler({"candidate": row}, self.key, self.ledger, self.store,
                                       guarded_transport=self.open_fixture, guarded_contracts=[self.contract])

    def request(self, body=None, path="/v1/responses", scope=None):
        body = json.dumps(body).encode() if body is not None else b""
        encode = lambda value: base64.urlsafe_b64encode(value).decode().rstrip("=")
        payload = encode(json.dumps(scope or self.scope).encode())
        signature = encode(hmac.digest(self.key.encode(), payload.encode(), "sha256"))
        request = object.__new__(self.handler)
        request.path = path
        request.connection = SimpleNamespace(settimeout=lambda _seconds: None)
        request.headers = {"Authorization": f"Bearer {payload}.{signature}", "Content-Length": str(len(body))}
        request.rfile, request.wfile = io.BytesIO(body), io.BytesIO()
        request.statuses = []
        request.response_headers = {}
        request.send_response = request.statuses.append
        request.send_header = lambda name, value: request.response_headers.update({name: value})
        request.end_headers = lambda: None
        return request

    def post(self, stream=True, **fields):
        return self.request({"model": self.scope["model"], "input": "fixture", "stream": stream,
            "tools": [{"type": "function", "name": "rakazo__read_fixture"}], **fields})

    def terminal(self, request):
        path = "/v2/status/" + request.response_headers["X-Rost-Inference-Request-Id"]
        probe = self.request(path=path)
        probe.do_GET()
        self.assertEqual(probe.statuses, [200])
        return json.loads(probe.wfile.getvalue())

    @contextmanager
    def open_fixture(self, outbound, *, on_dispatch, **_kwargs):
        self.assertIsNotNone(self.wire, "an unexpected guarded transport was opened")
        self.upstream_body = json.loads(outbound.data)
        self.assertTrue(self.upstream_body["stream"])
        self.assertEqual(outbound.get_header("Accept"), "text/event-stream")
        on_dispatch()
        self.wire.check = lambda: None
        self.wire.progress = lambda **_flags: None
        yield self.wire

    def fake_upstream(self, request, wire):
        self.wire = wire
        with patch.object(gateway, "FAILURE_LOG", self.root / "failures.jsonl"):
            request.do_POST()
        self.wire = None

    def complete(self, request, *, text=None, **terminal):
        item, events = fixture.message_events(0, text) if text is not None else (None, [])
        output = [item] if item is not None else []
        with io.BytesIO(fixture.encode([
            ("response.created", {"response": fixture.response("in_progress")}),
            *events,
            ("response.completed", {"response": fixture.response("completed", output, **terminal)}),
        ])) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])

    def test_offline_probe_stays_out_of_qualified_sessions(self):
        routes = {"candidate": self.row}
        runtime = {**gateway.guarded_runtime_profile(), "budget": {}}
        probe = q.compile_offline_probe(self.row, runtime, output_cap=gateway.MAX_OUTPUT)
        self.assertRegex(probe.session_model, r"^candidate\.p[0-9a-f]{64}$")
        self.assertNotEqual(probe.session_model, self.contract.session_model)
        self.assertFalse(probe.user_images or probe.tool_images or probe.parallel_tools)
        for kwargs in ({}, {"offline_qualification": True}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                gateway.handler(routes, self.key, self.ledger, guarded_contracts=(probe,), **kwargs)
        options = {"offline_qualification": True, "guarded_transport": self.open_fixture}
        with self.assertRaisesRegex(ValueError, "cannot be interchanged"):
            gateway.handler(routes, self.key, self.ledger, guarded_contracts=(self.contract,), **options)
        with self.assertRaisesRegex(ValueError, "one route"):
            gateway.handler({**routes, "legacy": {"enabled": True}}, self.key, self.ledger,
                            guarded_contracts=(probe,), **options)
        with self.assertRaisesRegex(ValueError, "disabled route"):
            q.compile_offline_probe({**self.row, "enabled": True}, runtime, output_cap=gateway.MAX_OUTPUT)
        with self.assertRaisesRegex(ValueError, "conflicting"):
            gateway.handler({"candidate": {**self.row, "enabled": True}}, self.key, self.ledger,
                            guarded_contracts=(probe,), **options)
        with self.assertRaisesRegex(ValueError, "effective runtime"):
            changed = q.compile_offline_probe(self.row, {**runtime, "budget": {"changed": True}},
                                              output_cap=gateway.MAX_OUTPUT)
            gateway.handler(routes, self.key, self.ledger, guarded_contracts=(changed,), **options)

        original_handler = self.handler
        self.handler = gateway.handler(routes, self.key, self.ledger, guarded_contracts=(probe,), **options)
        look_up = self.request(path="/v2/status")
        look_up.do_GET()
        self.assertEqual(look_up.statuses, [403])
        self.scope["model"] = probe.session_model
        look_up = self.request(path="/v2/status")
        look_up.do_GET()
        self.assertEqual(look_up.statuses, [200])
        self.handler = original_handler
        look_up = self.request(path="/v2/status")
        look_up.do_GET()
        self.assertEqual(look_up.statuses, [403])

    def test_real_handler_flushes_text_then_releases_validated_tools_and_usage(self):
        request = self.post()
        text, prefix = fixture.message_events(0)
        call, suffix = fixture.call_events(1, name="rakazo__read_fixture")
        opening = [("response.created", {"response": fixture.response("in_progress")}), *prefix]
        terminal = fixture.response("completed", [text, call], usage={"input_tokens": 5, "output_tokens": 3, "total_tokens": 8})
        chunks = iter([fixture.encode(opening), fixture.encode(suffix, len(opening)),
                       fixture.sse_event("response.completed", len(opening) + len(suffix), response=terminal), b""])

        def read(_size):
            chunk = next(chunks)
            if b"function_call" in chunk or b"response.completed" in chunk or not chunk:
                self.assertIn(b"ordinary text", request.wfile.getvalue())
                self.assertNotIn(b"function_call", request.wfile.getvalue())
            return chunk

        with io.BytesIO() as wire:
            wire.headers, wire.read1 = {"Content-Type": "text/event-stream"}, read
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        self.assertIn(b"function_call", request.wfile.getvalue())
        self.assertEqual(self.terminal(request)["toolPublication"], "sent")
        self.assertEqual(self.terminal(request)["outcome"], "completed")
        self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["outputReserved"], 3)

    def test_wire_error_before_response_id_is_a_sanitized_http_failure(self):
        request = self.post()
        with io.BytesIO(fixture.sse_event("error", 0, code="rate_limit_exceeded",
                                          message="PRIVATE_PROVIDER_DETAILS", param=None)) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [429])
        self.assertEqual(json.loads(request.wfile.getvalue())["error"]["code"], "INFERENCE_COOLDOWN")
        self.assertNotIn(b"PRIVATE_PROVIDER_DETAILS", request.wfile.getvalue())
        terminal = self.terminal(request)
        self.assertEqual((terminal["outcome"], terminal["toolPublication"]), ("failed", "none"))
        self.assertTrue(terminal["dispatchAttempted"])
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["outputReserved"], usage["knownUsageCalls"]), (gateway.MAX_OUTPUT, 0))

    def test_disconnect_during_tool_publication_keeps_verified_usage_not_success(self):
        request = self.post()
        call, events = fixture.call_events(0, name="rakazo__read_fixture")
        events = [("response.created", {"response": fixture.response("in_progress")}), *events,
                  ("response.completed", {"response": fixture.response("completed", [call],
                    usage={"input_tokens": 5, "output_tokens": 3, "total_tokens": 8})})]

        class DisconnectOnTool(io.BytesIO):
            def write(self, data):
                if b'"type":"function_call"' in data and b'"type":"response.output_item.added"' in data:
                    raise BrokenPipeError("fixture lost client during publication")
                return super().write(data)

        request.wfile = DisconnectOnTool()
        with io.BytesIO(fixture.encode(events)) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        self.assertNotIn(b"response.completed", request.wfile.getvalue())
        receipt = self.terminal(request)
        self.assertEqual(receipt["outcome"], "outcome_unknown")
        self.assertEqual(receipt["toolPublication"], "possible")
        self.assertEqual(receipt["error"]["code"], "INFERENCE_DELIVERY_UNKNOWN")
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["calls"], usage["knownUsageCalls"], usage["outputReserved"],
                          usage["inputTokens"], usage["outputTokens"]), (1, 1, 3, 5, 3))

    def test_wire_error_after_held_tool_is_a_sanitized_failure_for_the_same_response(self):
        request = self.post()
        _, tools = fixture.call_events(0, name="rakazo__read_fixture")
        prefix = [("response.created", {"response": fixture.response("in_progress")}), *tools]
        wire_mem = fixture.encode(prefix + [("error", {"code": "server_error", "message": "PRIVATE_PROVIDER_DETAILS"})])
        with io.BytesIO(wire_mem) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        body = request.wfile.getvalue()
        self.assertNotIn(b"function_call", body)
        self.assertNotIn(b"PRIVATE_PROVIDER_DETAILS", body)
        events = [json.loads(payload) for _, payload in gateway.captured_sse_events(body)]
        self.assertEqual([entry["type"] for entry in events], ["response.created", "response.failed"])
        self.assertEqual(events[0]["response"]["id"], events[1]["response"]["id"])
        self.assertEqual(events[1]["response"]["error"]["code"], "INFERENCE_UNAVAILABLE")
        self.assertEqual(self.terminal(request)["toolPublication"], "none")

    def test_late_invalid_reply_closes_sent_headers_with_no_tools_or_usage(self):
        request = self.post()
        text, prefix = fixture.message_events(0)
        call, suffix = fixture.call_events(1, name="rakazo__read_fixture")
        bad = fixture.response("completed", [text, {**call, "arguments": "{}"}],
                               usage={"input_tokens": 5, "output_tokens": 1, "total_tokens": 6})
        events = [("response.created", {"response": fixture.response("in_progress")}), *prefix, *suffix,
                  ("response.completed", {"response": bad})]
        with io.BytesIO(fixture.encode(events)) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        self.assertIn(b"ordinary text", request.wfile.getvalue())
        self.assertNotIn(b"function_call", request.wfile.getvalue())
        self.assertNotIn(b"response.completed", request.wfile.getvalue())
        self.assertEqual(self.terminal(request)["outcome"], "outcome_unknown")
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["outputReserved"], usage["knownUsageCalls"]), (gateway.MAX_OUTPUT, 0))

    def test_non_utf8_terminal_does_not_publish_tools_or_settle_usage(self):
        request = self.post()
        call, events = fixture.call_events(0, name="rakazo__read_fixture")
        head = fixture.encode([("response.created", {"response": fixture.response("in_progress")}), *events])
        terminal = fixture.sse_event("response.completed", 5, response=fixture.response("completed", [call],
            usage={"input_tokens": 9, "output_tokens": 4, "total_tokens": 13}))
        with io.BytesIO(head + fixture.wrong_encoding(terminal, "utf-16le")) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        body = request.wfile.getvalue()
        self.assertIn(b"response.created", body)
        self.assertNotIn(b"function_call", body)
        self.assertNotIn(b"response.completed", body)
        receipt = self.terminal(request)
        self.assertEqual((receipt["outcome"], receipt["toolPublication"]), ("outcome_unknown", "none"))
        self.assertEqual(receipt["error"]["code"], "INFERENCE_TERMINAL_MISSING_OR_INVALID")
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["outputReserved"], usage["knownUsageCalls"]), (gateway.MAX_OUTPUT, 0))

    def test_interrupted_post_terminal_event_does_not_publish_tools_or_settle_usage(self):
        request = self.post()
        call, frames = fixture.call_events(0, name="rakazo__read_fixture")
        terminal = fixture.response("completed", [call], usage={
            "input_tokens": 9, "output_tokens": 4, "total_tokens": 13})
        events = [("response.created", {"response": fixture.response("in_progress")}), *frames,
                  ("response.completed", {"response": terminal})]
        payload = fixture.encode(events) + b"event: response.failed\r\n"
        with io.BytesIO(payload) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        body = request.wfile.getvalue()
        self.assertIn(b"response.created", body)
        self.assertNotIn(b"function_call", body)
        self.assertNotIn(b"response.completed", body)
        receipt = self.terminal(request)
        self.assertEqual((receipt["outcome"], receipt["toolPublication"]), ("outcome_unknown", "none"))
        self.assertEqual(receipt["error"]["code"], "INFERENCE_TERMINAL_MISSING_OR_INVALID")
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["outputReserved"], usage["knownUsageCalls"]), (gateway.MAX_OUTPUT, 0))

    def test_interrupted_http_after_complete_sse_keeps_the_outcome_unknown(self):
        self.assert_interrupted_body(gateway.IncompleteRead(b"fixture-private-partial"),
                                     {"Transfer-Encoding": "chunked"})

    def test_abrupt_tls_close_after_complete_sse_keeps_the_outcome_unknown(self):
        self.assert_interrupted_body(ssl.SSLEOFError("fixture-private-partial"), {"Connection": "close"})

    def assert_interrupted_body(self, error, headers):
        request = self.post()
        call, frames = fixture.call_events(0, name="rakazo__read_fixture")
        terminal = fixture.response("completed", [call], usage={
            "input_tokens": 9, "output_tokens": 4, "total_tokens": 13})
        events = [("response.created", {"response": fixture.response("in_progress")}), *frames,
                  ("response.completed", {"response": terminal})]
        with io.BytesIO() as wire:
            wire.headers = {"Content-Type": "text/event-stream", **headers}
            chunks = iter([fixture.encode(events)])
            def read(_length):
                chunk = next(chunks, None)
                if chunk is None: raise error
                return chunk
            wire.read1 = read
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        body = request.wfile.getvalue()
        self.assertIn(b"response.created", body)
        self.assertNotIn(b"function_call", body)
        self.assertNotIn(b"response.completed", body)
        self.assertNotIn(b"fixture-private-partial", body)
        receipt = self.terminal(request)
        self.assertEqual((receipt["outcome"], receipt["toolPublication"]), ("outcome_unknown", "none"))
        self.assertEqual(receipt["error"], {"source": "protocol", "stage": "provider_read",
                         "code": "INFERENCE_TERMINAL_MISSING_OR_INVALID"})
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["outputReserved"], usage["knownUsageCalls"]), (gateway.MAX_OUTPUT, 0))

    def test_conflicting_completion_metadata_does_not_publish_tools_or_settle_usage(self):
        call, frames = fixture.call_events(0, name="rakazo__read_fixture")
        opening = [("response.created", {"response": fixture.response("in_progress")}), *frames]
        for i, detail in enumerate(({"incomplete_details": {"reason": "max_output_tokens"}},
                                   {"incomplete_details": {"reason": "content_filter"}}, {"error": {}}), start=1):
            with self.subTest(detail=detail):
                request = self.post()
                terminal = {**fixture.response("completed", [call], usage={
                    "input_tokens": 9, "output_tokens": 4, "total_tokens": 13}), **detail}
                with io.BytesIO(fixture.encode([*opening, ("response.completed", {"response": terminal})])) as wire:
                    wire.headers = {"Content-Type": "text/event-stream"}
                    self.fake_upstream(request, wire)
                self.assertEqual(request.statuses, [200])
                body = request.wfile.getvalue()
                self.assertIn(b"response.created", body)
                self.assertNotIn(b"function_call", body)
                self.assertNotIn(b"response.completed", body)
                receipt = self.terminal(request)
                self.assertEqual((receipt["outcome"], receipt["toolPublication"]), ("outcome_unknown", "none"))
                self.assertEqual(receipt["error"]["code"], "INFERENCE_TERMINAL_MISSING_OR_INVALID")
                usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
                self.assertEqual((usage["calls"], usage["outputReserved"], usage["knownUsageCalls"]),
                                 (i, gateway.MAX_OUTPUT * i, 0))

    def test_completed_refusal_is_reported_without_private_text_or_false_success(self):
        request = self.post()
        refusal, frames = fixture.message_events(0, "PRIVATE_REFUSAL", "refusal")
        terminal = fixture.response("completed", [refusal],
            usage={"input_tokens": 9, "output_tokens": 4, "total_tokens": 13})
        events = [("response.created", {"response": fixture.response("in_progress")}), *frames,
                  ("response.completed", {"response": terminal})]
        with io.BytesIO(fixture.encode(events)) as wire:
            wire.headers = {"Content-Type": "text/event-stream"}
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        body = request.wfile.getvalue()
        self.assertNotIn(b"PRIVATE_REFUSAL", body)
        self.assertNotIn(b"response.completed", body)
        frames = [json.loads(payload) for _, payload in gateway.captured_sse_events(body)]
        self.assertEqual(frames[-1]["type"], "response.failed")
        self.assertEqual(frames[-1]["response"]["id"], frames[0]["response"]["id"])
        self.assertEqual(frames[-1]["response"]["error"]["code"], "INFERENCE_RESPONSE_FILTERED")
        receipt = self.terminal(request)
        self.assertEqual((receipt["outcome"], receipt["toolPublication"]), ("incomplete", "none"))
        self.assertEqual(receipt["error"]["code"], "INFERENCE_RESPONSE_FILTERED")
        usage = self.ledger.view(self.scope, ["candidate"])["models"][0]
        self.assertEqual((usage["calls"], usage["outputReserved"], usage["knownUsageCalls"]), (1, 4, 1))

    def test_continuation_receipt_restores_after_restart_only_on_exact_scope_and_mode(self):
        raw = {"id": "rs_x", "type": "reasoning", "encrypted_content": "provider-encrypted-fixture",
               "summary": [{"text": "private thought"}]}
        result = gateway.protect_guarded_continuation(raw, self.scope, self.row, self.key, self.store)
        token = result["encrypted_content"]
        self.assertTrue(token.startswith(gateway.GUARDED_REFERENCE_PREFIX))
        self.assertNotIn(raw["encrypted_content"], json.dumps(result))
        self.assertNotIn(b"private thought", self.store.get(token.split(".")[1]))
        reopened = gateway.Continuations(self.root / "continuations.db")
        body = {"input": [result]}
        restored = gateway.restore_reasoning(body, {**self.scope, "run": "new-run"}, self.row, self.key, reopened)
        self.assertEqual(restored["input"][0]["encrypted_content"], raw["encrypted_content"])
        for scope, row in (({**self.scope, "space": "foreign-space"}, self.row),
                           ({**self.scope, "model": self.compile_contract(user_images="passed").session_model}, self.row),
                           (self.scope, {**self.row, "guarded_responses": False, "opaque_reasoning_replay": True}),
                           (self.scope, {**self.row, "guarded_responses": False})):
            with self.subTest(scope=scope["space"], mode=row["guarded_responses"]), self.assertRaises(gateway.InferenceResponseError):
                gateway.restore_reasoning(body, scope, row, self.key, reopened)
        with self.assertRaises(gateway.InferenceResponseError):
            gateway.restore_reasoning({"input": [raw]}, self.scope, self.row, self.key, reopened)

    def test_guarded_registry_candidate_cannot_be_enabled_and_json_request_is_not_downgraded(self):
        path = self.root / "routes.json"
        row = {**self.row, "credential_file": "/run/secrets/provider_key", "enabled": False}
        path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [row]}))
        self.assertFalse(gateway.load_routes(path)["candidate"]["enabled"])
        path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [{**row, "enabled": True}]}))
        with self.assertRaisesRegex(ValueError, "pending qualification"):
            gateway.load_routes(path)
        request = self.post(stream=False)
        with patch.object(gateway.urllib.request, "build_opener") as opener:
            request.do_POST()
        opener.assert_not_called()
        self.assertEqual(request.statuses, [403])

    def test_guarded_selection_rejects_unversioned_or_withdrawn_route_without_fallback(self):
        for selected, offered in (("candidate", [self.contract]),
                                  (self.contract.session_model, []),
                                  (self.contract.session_model, [self.compile_contract(user_images="passed")])):
            with self.subTest(selected=selected, offered=offered):
                self.handler = gateway.handler({"candidate": self.row}, self.key, self.ledger, self.store,
                                               guarded_transport=self.open_fixture, guarded_contracts=offered)
                request = self.request({"model": selected, "stream": True}, scope={**self.scope, "model": selected})
                self.fake_upstream(request, None)
                self.assertEqual(request.statuses, [403])
                self.assertIsNone(request.inference_request_id)
        self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["calls"], 0)

    def test_typed_contract_binding_rejects_route_and_budget_drift(self):
        changed = [
            ({"candidate": {**self.row, "upstream_model": "another-upstream"}}, self.ledger, [self.contract]),
            ({"candidate": self.row}, self.ledger, [self.contract, self.contract]),
            ({"candidate": self.row}, self.ledger, [{"session_model": self.contract.session_model}]),
            ({"candidate": self.row}, gateway.Ledger(self.root / "budget.db",
                model_limits={"candidate": {"calls": 2, "output_tokens": 16384}}), [self.contract]),
        ]
        for routes, ledger, offered in changed:
            with self.subTest(offered=offered), self.assertRaises(ValueError):
                gateway.handler(routes, self.key, ledger, guarded_contracts=offered)

    def test_images_from_users_and_tools_are_admitted_independently(self):
        image = {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="}
        from_user = [{"role": "user", "content": [image]}]
        from_tool = [{"type": "function_call_output", "call_id": "call_history", "output": [image]}]
        for feature, allowed, denied in (("user_images", from_user, from_tool), ("tool_images", from_tool, from_user)):
            with self.subTest(feature=feature):
                self.bind(**{feature: "passed"})
                forbidden = self.post(input=denied)
                self.fake_upstream(forbidden, None)
                self.assertIsNone(forbidden.inference_request_id)
                self.assertIn(b"INFERENCE_IMAGE_UNSUPPORTED", forbidden.wfile.getvalue())
                self.complete(self.post(input=allowed))
                self.assertEqual(self.upstream_body["input"], allowed)

    def test_unqualified_features_stop_before_dispatch_and_cache_counts_stay_unknown(self):
        row = {**self.row, "reasoning_effort": "medium", "reasoning_efforts": ["medium", "high"]}
        self.bind(row=row, structured=True, efforts={"medium": qualification.result()},
                  cache_read="passed", cache_write="failed")
        for fields in ({"reasoning": {"effort": "high"}},
                       {"text": {"format": {"type": "json_schema", "schema": {"type": "object"}}}},
                       {"context_management": [{"type": "compaction", "compact_threshold": 2048}]},
                       {"input": [{"type": "compaction", "encrypted_content": "not-released"}]}):
            with self.subTest(fields=fields):
                request = self.post(**fields)
                self.fake_upstream(request, None)
                self.assertEqual(request.statuses, [403])
                self.assertIsNone(request.inference_request_id)
                self.assertIn(b"INFERENCE_REQUEST_INVALID", request.wfile.getvalue())
        self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["calls"], 0)
        request = self.post(parallel_tool_calls=True)
        self.complete(request, usage={"input_tokens": 5, "output_tokens": 2, "total_tokens": 7,
                     "input_tokens_details": {"cached_tokens": 3, "cache_creation_input_tokens": 1}})
        self.assertIs(self.upstream_body["parallel_tool_calls"], False)
        self.assertEqual(self.upstream_body["reasoning"]["effort"], "medium")
        self.assertIn(b'"cached_tokens":3', request.wfile.getvalue())
        self.assertNotIn(b"cache_creation_input_tokens", request.wfile.getvalue())
        self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["knownUsageCalls"], 1)

    def test_handler_timing_ignores_headers_heartbeats_and_created_event(self):
        self.bind(cache_read="passed")
        samples = metrics.TimingSamples(self.ledger.connect)
        self.handler = gateway.handler({"candidate": self.row}, self.key, self.ledger, self.store,
                                       guarded_transport=self.open_fixture, guarded_contracts=[self.contract],
                                       timing_samples=samples)
        secret = "synthetic-content-must-not-be-in-timing"
        message, events = fixture.message_events(0, secret)
        opening = b": a heartbeat\n\n" + fixture.sse_event("response.created", 0, response=fixture.response("in_progress"))
        ending = fixture.sse_event("response.completed", len(events) + 1, response=fixture.response(
            "completed", [message], usage={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                                          "input_tokens_details": {"cached_tokens": 0}}))
        chunks = iter([(105, opening), (110, fixture.encode(events, 1)), (115, ending), (116, b"")])
        now = 100

        def read(_limit):
            nonlocal now
            now, chunk = next(chunks)
            return chunk

        request = self.post(input=secret)
        with io.BytesIO() as wire, patch.object(gateway.time, "monotonic", lambda: now):
            wire.headers, wire.read1 = {"Content-Type": "text/event-stream"}, read
            self.fake_upstream(request, wire)
        self.assertEqual(request.statuses, [200])
        self.assertIn(secret.encode(), request.wfile.getvalue())
        ledger = Path(self.ledger.path)
        ledger.chmod(0o600)
        group, = metrics.summarize_backup(ledger)["groups"]
        self.assertEqual(group["timings"]["firstEventFromDispatchMs"]["p50"], 10000)
        self.assertEqual(group["timings"]["maxEventGapMs"]["p50"], 5000)
        self.assertEqual(group["timings"]["terminalDrainMs"]["p50"], 1000)
        self.assertEqual((group["usageReported"], group["cacheReadReported"], group["cacheWriteReported"]), (1, 1, 0))
        self.assertNotIn(secret.encode(), ledger.read_bytes())
        self.assertNotIn(b"api.openai.com", ledger.read_bytes())

    def test_qualified_inputs_are_not_rewritten_to_a_fallback_route(self):
        self.bind(structured=True, structured_output="passed", parallel_tools="passed", compaction="passed")
        fields = {"text": {"format": {"type": "json_schema", "schema": {"type": "object"}}},
                  "parallel_tool_calls": True,
                  "context_management": [{"type": "compaction", "compact_threshold": 2048}]}
        self.complete(self.post(**fields))
        self.assertEqual({key: self.upstream_body[key] for key in fields}, fields)
        self.assertEqual(self.upstream_body["model"], self.row["upstream_model"])

    def test_budget_projects_session_alias_but_counts_against_existing_route_counter(self):
        self.complete(self.post(), text="synthetic text before pin change")
        older = self.scope["model"]
        self.bind(user_images="passed")
        self.assertNotEqual(older, self.scope["model"])
        self.complete(self.post(), text="synthetic text after pin change")
        # Budget capability does not carry a native lane.
        scoped = {**self.scope, "purpose": "budget"}
        scoped.pop("nativeLane")
        budget = self.request({"view": True}, path="/v1/budget", scope=scoped)
        budget.do_POST()
        entry, = json.loads(budget.wfile.getvalue())["models"]
        self.assertEqual((entry["model"], entry["calls"]), (self.contract.session_model, 2))
        self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["calls"], 2)
        # Both replies were plain text: rollback must not depend on a private continuation item.
        ledger_file = Path(self.ledger.path)
        ledger_file.chmod(0o600)
        self.assertEqual(rollback.review_backup(ledger_file)["guardedSessionRevisions"], 2)

    def test_cancellation_does_not_report_provider_failure_or_replay(self):
        for dispatched in (False, True):
            with self.subTest(dispatched=dispatched):
                attempts = []
                def transport(_outbound, *, on_dispatch, **_kwargs):
                    attempts.append(True)
                    if dispatched: on_dispatch()
                    raise gateway.PeerClosed("fixture connection closed")
                self.handler = gateway.handler({"candidate": self.row}, self.key, self.ledger, self.store,
                                               guarded_transport=transport, guarded_contracts=[self.contract])
                request = self.post()
                with patch.object(gateway, "FAILURE_LOG", self.root / "failures.jsonl"):
                    request.do_POST()
                request.response_headers["X-Rost-Inference-Request-Id"] = request.inference_request_id
                terminal = self.terminal(request)
                self.assertEqual(attempts, [True])
                self.assertEqual(terminal["outcome"], "outcome_unknown" if dispatched else "cancelled")
                self.assertEqual(terminal["dispatchAttempted"], dispatched)
                self.assertEqual(terminal["error"]["source"], "delivery")
                self.assertEqual(request.statuses, [])
                self.assertEqual(self.ledger.view(self.scope, ["candidate"])["models"][0]["outputReserved"],
                                 gateway.MAX_OUTPUT if dispatched else 0)


if __name__ == "__main__":
    unittest.main()
