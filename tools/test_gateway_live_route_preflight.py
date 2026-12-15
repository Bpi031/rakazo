"""Exercising the live preflight with synthetic wire data and no network."""

from contextlib import contextmanager
import io
import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import HTTPError

from gateway_live_route_preflight import (ALIASES, ENDPOINT, TOOL, ProbeFailure, check_route, credential,
                                          gateway, probe, restore_in_fresh_process)
from test_gateway_responses import call_events, encode, message_events


def route(alias=ALIASES[0]):
    return {"upstream_model": alias, "model": "disabled-probe", "base_url": ENDPOINT,
            "provider": "requesty", "guarded_responses": True, "enabled": False,
            "upstream_api": "responses", "reasoning_effort": "medium", "max_output_tokens": 2048}


class Reply(io.BytesIO):
    headers = {"Content-Type": "text/event-stream"}

    def read1(self, count):
        return self.read(min(count, 37))

    def progress(self, **_):
        pass


class Fixture:
    def __init__(self, *, private=True, limit=True, cut_tool=False):
        self.private, self.limit, self.cut_tool = private, limit, cut_tool
        self.requests = []

    @contextmanager
    def send(self, request, **_):
        body = json.loads(request.data)
        self.requests.append(body)
        model = body["model"]
        if request.full_url != ENDPOINT + "/responses":
            raise AssertionError("unexpected fixture recipient")
        frames = []
        output = []
        opaque = "fixture-opaque-value"
        if len(self.requests) == 1:
            if self.private:
                reasoning = {"id": "rs_probe", "type": "reasoning", "summary": [], "encrypted_content": opaque}
                frames.extend([
                    ("response.output_item.added", {"output_index": 0, "item": {
                        k: v for k, v in reasoning.items() if k != "encrypted_content"}}),
                    ("response.output_item.done", {"output_index": 0, "item": reasoning}),
                ])
                output.append(reasoning)
            item, events = call_events(len(output), name=TOOL["name"], arguments='{"tile":"blue"}')
            frames.extend(events)
            output.append(item)
        elif len(self.requests) == 2:
            if self.private and body["input"][1]["encrypted_content"] != opaque:
                raise AssertionError("private state not restored")
            call, result = body["input"][-2:]
            if call["call_id"] != result["call_id"]:
                raise AssertionError("tool result not paired with its call")
            message, events = message_events(0, result["output"])
            output.append(message)
            frames.extend(events)
        capped = self.limit is True or self.limit == body["max_output_tokens"]
        status = "incomplete" if len(self.requests) >= 3 and capped else "completed"
        tokens = body["max_output_tokens"] if status == "incomplete" else 8
        base = {"id": "resp_fixture", "object": "response", "model": model, "output": []}
        complete = {**base, "output": output, "status": status,
                    "usage": {"input_tokens": 7, "output_tokens": tokens, "total_tokens": 7 + tokens}}
        if status == "incomplete":
            complete["incomplete_details"] = {"reason": "max_output_tokens"}
        events = [("response.created", {"response": {**base, "status": "in_progress"}}), *frames]
        if not (len(self.requests) == 1 and self.cut_tool):
            events.append(("response." + status, {"response": complete}))
        with Reply(encode(events)) as reply:
            yield reply


class LiveRoutePreflightTests(unittest.TestCase):
    def test_both_exact_aliases_are_tested_independently(self):
        for alias in ALIASES:
            with self.subTest(alias=alias):
                fixture = Fixture()
                result = probe(route(alias), "non-secret-fixture", transport=fixture.send,
                               exercise_configured_cap=True)
                self.assertIsNone(result["code"])
                self.assertTrue(all(result["checks"].values()))
                self.assertEqual(len(fixture.requests), 4)
                for body in fixture.requests:
                    self.assertEqual(body["model"], alias)
                    self.assertEqual(body["reasoning"], {"effort": "medium"})
                    self.assertIs(body["stream"], True)
                    self.assertIs(body["store"], False)
                    self.assertIs(body["background"], False)
                    self.assertNotIn("previous_response_id", body)
                self.assertEqual([body["max_output_tokens"] for body in fixture.requests[2:]], [32, 2048])
                self.assertNotIn("fixture-opaque-value", json.dumps(result))

    def test_no_opaque_material_or_no_output_limit_never_passes(self):
        for fixture, code in ((Fixture(private=False), "private_continuation_not_observed"),
                              (Fixture(limit=False), "output_limit_not_observed")):
            with self.subTest(code=code):
                result = probe(route(), "fixture", transport=fixture.send)
                self.assertTrue(result["checks"]["toolRoundTrip"])
                self.assertFalse(all(result["checks"].values()))
                self.assertEqual(result["code"], code)

    def test_small_cap_never_counts_as_evidence_for_the_configured_cap(self):
        fixture = Fixture(limit=32)
        checks = probe(route(), "fixture", transport=fixture.send)["checks"]
        self.assertTrue(checks["smallOutputLimit"])
        self.assertFalse(checks["configuredOutputLimit"])
        self.assertEqual(len(fixture.requests), 3)

        fixture = Fixture(limit=32)
        result = probe(route(), "fixture", transport=fixture.send, exercise_configured_cap=True)
        self.assertEqual(result["stoppedAt"], "configured_output_limit")
        self.assertFalse(result["checks"]["configuredOutputLimit"])
        self.assertEqual(len(fixture.requests), 4)

    def test_fresh_process_rejects_wrong_scope_and_tampered_references(self):
        with tempfile.TemporaryDirectory() as directory:
            store = gateway.Continuations(Path(directory) / "continuations.sqlite")
            row = route()
            scope = {"space": "synthetic", "user": "synthetic", "bot": "synthetic", "model": row["model"]}
            original = {"type": "reasoning", "id": "rs_example", "encrypted_content": "fixture-opaque", "summary": []}
            item = gateway.protect_guarded_continuation(original, scope, row, "fixture-key", store)
            self.assertEqual(restore_in_fresh_process({"input": [item]}, scope, row, "fixture-key", store),
                             {"input": [original]})
            for caller, token in (({**scope, "bot": "other"}, item), (scope, {
                **item, "encrypted_content": item["encrypted_content"][:-1] +
                ("0" if item["encrypted_content"][-1] != "0" else "1"),
            })):
                with self.assertRaises(ProbeFailure):
                    restore_in_fresh_process({"input": [token]}, caller, row, "fixture-key", store)

    def test_invalid_terminal_or_http_error_stops_without_retry(self):
        fixture = Fixture(cut_tool=True)
        result = probe(route(), "fixture", transport=fixture.send)
        self.assertEqual(result["stoppedAt"], "tool_call")
        self.assertEqual(len(fixture.requests), 1)

        attempts = []

        def rejected(request, **_):
            attempts.append(request.full_url)
            raise HTTPError(request.full_url, 404, "private upstream data", {}, io.BytesIO())

        self.assertEqual(probe(route(), "fixture", transport=rejected)["code"], "http_404")
        self.assertEqual(attempts, [ENDPOINT + "/responses"])

    def test_guarded_routes_must_be_disabled_and_match_alias(self):
        for changed in ({"enabled": True}, {"base_url": "https://elsewhere.invalid/v1"},
                        {"upstream_api": "chat_completions"}, {"upstream_model": ALIASES[1]}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                check_route({**route(), **changed}, ALIASES[0])

    def test_credential_requires_owner_only_regular_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "staging-key"
            path.write_bytes(b"fixture-key\n")
            path.chmod(0o600)
            self.assertEqual(credential(path), "fixture-key")
            link = path.with_suffix(".link")
            link.symlink_to(path)
            with self.assertRaises(OSError):
                credential(link)
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                credential(path)


if __name__ == "__main__":
    unittest.main()
