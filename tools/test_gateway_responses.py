"""Fixture cases for incremental Responses event framing."""
from pathlib import Path
import json
import sys
import unittest


RUNTIME = Path(__file__).resolve().parents[1] / "scripts/deployment/azure/runtime"
sys.path.insert(0, str(RUNTIME))
try:
    from gateway.responses import GuardedResponses, SSEDecoder, sse_event
finally:
    sys.path.pop(0)


def frames(chunks, allowance=1024):
    parser = SSEDecoder(allowance)
    result = [frame for chunk in chunks for frame in parser.feed(chunk)]
    parser.finish()
    return result


class ResponsesFramingTests(unittest.TestCase):
    def test_every_split_preserves_bom_utf8_newlines_and_multiline_payload(self):
        payload = "\ufeff: keep alive\r\nevent: response.delta\rdata: first\r\ndata: \u20ac second\n\r\ndata: third\r\n\r\n".encode()
        expected = [(b"response.delta", "first\n\u20ac second".encode()), (b"", b"third")]
        self.assertEqual(frames(bytes([byte]) for byte in payload), expected)
        for offset in range(len(payload) + 1):
            with self.subTest(offset=offset):
                self.assertEqual(frames([payload[:offset], b"", payload[offset:]]), expected)

    def test_incomplete_frame_is_never_completed_by_eof(self):
        for payload in (b"d", b"dat", b"data", b"data: partial", b"data: partial\n", b"data: partial\r\n",
                        b"ev", b"event", b"event: response.failed", b"event: response.failed\n",
                        b"event:\r", b"event: response.failed\r\ndat"):
            with self.subTest(payload=payload), self.assertRaisesRegex(ValueError, "incomplete SSE frame"):
                frames([payload])
        self.assertEqual(frames([b": no data\r\n\r", b"\nretry: 1000"]), [])
        self.assertEqual(frames([b"event: ignored\n\n: heartbeat\ndata-extra: ignored"]), [])
        self.assertEqual(frames([b"data\n\n"]), [(b"", b"")])

    def test_enforces_byte_allowance_across_chunks_and_lines(self):
        for chunks in ([b"data: ", b"1234", b"5678"], [b"data:a\n", b"data:b\n", b"data:c\n"]):
            with self.subTest(chunks=chunks), self.assertRaisesRegex(ValueError, "byte allowance"):
                frames(chunks, allowance=13)
        self.assertEqual(frames([b"data:a\n\n" * 4], allowance=7), [(b"", b"a")] * 4)

    def test_invalid_utf8_cannot_be_a_valid_frame(self):
        with self.assertRaises(UnicodeDecodeError):
            frames([b"data: \xe2", b"x\r\n\r\n"])


MODEL = "fixture-model"


def response(status, output=None, **fields):
    return {"id": "resp_fixture", "object": "response", "model": MODEL, "status": status,
            "output": output if output is not None else [], **fields}


def call_events(index, *, call_id=None, arguments='{"path":"docs"}', name="read_fixture"):
    item = {"type": "function_call", "name": name, "call_id": call_id or f"call_{index}",
            "id": f"item_{index}", "arguments": arguments, "status": "completed"}
    return item, [
        ("response.output_item.added", {"output_index": index, "item": {**item, "arguments": "", "status": "in_progress"}}),
        ("response.function_call_arguments.delta", {"output_index": index, "item_id": item["id"], "delta": arguments}),
        ("response.function_call_arguments.done", {"output_index": index, "item_id": item["id"], "arguments": arguments}),
        ("response.output_item.done", {"output_index": index, "item": item}),
    ]


def message_events(index, text="ordinary text", kind="output_text"):
    key = "text" if kind == "output_text" else "refusal"
    part = {"type": kind, key: text}
    item = {"type": "message", "id": f"msg_{index}", "role": "assistant", "status": "completed", "content": [part]}
    scope = {"output_index": index, "item_id": item["id"], "content_index": 0}
    return item, [
        ("response.output_item.added", {"output_index": index, "item": {**item, "content": [], "status": "in_progress"}}),
        ("response.content_part.added", {**scope, "part": {**part, key: ""}}),
        (f"response.{kind}.delta", {**scope, "delta": text}),
        (f"response.{kind}.done", {**scope, key: text}),
        ("response.content_part.done", {**scope, "part": part}),
        ("response.output_item.done", {"output_index": index, "item": item}),
    ]


def encode(events, start=0):
    return b"".join(sse_event(kind, seq, **fields) for seq, (kind, fields) in enumerate(events, start))


def wrong_encoding(event, encoding):
    heading, delimiter, payload = event.partition(b"data: ")
    return heading + delimiter + payload.rstrip(b"\n").decode("utf-8").encode(encoding) + b"\n\n"


class GuardedResponsesTests(unittest.TestCase):
    def start(self, **options):
        adapter = GuardedResponses(**{"model": MODEL, "allowed": {"read_fixture"}, "parallel": True,
                    "protect": lambda item: {"type": item["type"], "id": item["id"], "encrypted_content": "scoped-ref"},
                    "upstream_error_code": lambda error: "INFERENCE_PROVIDER_FAILED", **options})
        emitted = list(adapter.feed(sse_event("response.created", 0, response=response("in_progress", instructions="not forwarded"))))
        self.assertNotIn(b"not forwarded", b"".join(emitted))
        return adapter

    def test_text_arrives_before_terminal_and_parallel_calls_stay_in_order(self):
        adapter = self.start()
        prefix, text = message_events(0)
        self.assertIn(b"ordinary text", b"".join(adapter.feed(encode(text, 1))))
        first, a = call_events(1)
        second, b = call_events(2)
        suffix_message, behind_tool = message_events(3, "held text")
        ordered = [a[0], b[0], a[1], b[1], *a[2:], *b[2:], *behind_tool]
        start = len(text) + 1
        self.assertEqual(list(adapter.feed(encode(ordered, start))), [])
        done = response("completed", [prefix, first, second, suffix_message], usage={"input_tokens": 4, "output_tokens": 7, "total_tokens": 11})
        self.assertEqual(list(adapter.feed(sse_event("response.completed", start + len(ordered), response=done))), [])
        terminal = adapter.finish()
        self.assertEqual((terminal.outcome, terminal.has_tools, terminal.usage), ("completed", True, done["usage"]))
        emitted = [json.loads(data) for _, data in frames(terminal.frames, allowance=4096)]
        self.assertEqual([event["type"] for event in emitted], [kind for kind, _ in ordered] + ["response.completed"])
        self.assertEqual([event["sequence_number"] for event in emitted], list(range(start, start + len(ordered) + 1)))

    def test_later_bad_item_or_terminal_cannot_release_a_previous_call(self):
        call, tool = call_events(0)
        done = response("completed", [call])
        cases = [
            encode(call_events(1, name="not_allowed")[1], 5),
            encode(call_events(1, call_id=call["call_id"])[1], 5),
            sse_event("response.completed", 5, response=response("completed", [{**call, "arguments": "{}"}])),
            sse_event("response.completed", 5, response=done) + sse_event("response.completed", 6, response=done),
            sse_event("response.completed", 5, response=done) + b"data: truncated",
        ]
        for payload in cases:
            with self.subTest(payload=payload):
                adapter = self.start()
                self.assertEqual(list(adapter.feed(encode(tool, 1))), [])
                emitted = []
                with self.assertRaises(ValueError):
                    emitted.extend(adapter.feed(payload))
                    adapter.finish()
                self.assertEqual(emitted, [])

    def test_only_validated_semantic_events_reset_deadlines(self):
        progress = []
        adapter = self.start(on_progress=lambda *, terminal: progress.append(terminal))
        list(adapter.feed(b": heartbeat\n\n" + sse_event(
            "response.in_progress", 1, response=response("in_progress"))))
        self.assertEqual(progress, [])
        call, tool = call_events(0)
        self.assertEqual(list(adapter.feed(encode(tool, 2))), [])
        self.assertEqual(progress, [False] * len(tool))
        bad = response("completed", [{**call, "arguments": "{}"}])
        with self.assertRaises(ValueError):
            list(adapter.feed(sse_event("response.completed", 6, response=bad)))
        self.assertEqual(progress, [False] * len(tool))

        adapter = self.start(on_progress=lambda *, terminal: progress.append(terminal))
        list(adapter.feed(sse_event("response.completed", 1, response=response("completed"))
                          + b"data: [DONE]\n\n"))
        self.assertEqual(adapter.finish().outcome, "completed")
        self.assertEqual(progress, [False] * len(tool) + [True])

    def test_bad_arguments_duplicate_history_and_disabled_parallel_fail_closed(self):
        for arguments in ('[1]', '{"x":1,"x":2}', '{"x":1e999}', '{"x":NaN}'):
            with self.subTest(arguments=arguments), self.assertRaises(ValueError):
                list(self.start().feed(encode(call_events(0, arguments=arguments)[1], 1)))
        with self.assertRaises(ValueError):
            list(self.start(previous_calls={"call_0"}).feed(encode(call_events(0)[1], 1)))
        adapter = self.start(parallel=False)
        list(adapter.feed(encode(call_events(0)[1], 1)))
        with self.assertRaises(ValueError):
            list(adapter.feed(encode(call_events(1)[1], 5)))

    def test_utf8_sse_cannot_switch_json_encoding_to_release_tools(self):
        for encoding in ("utf-16le", "utf-16be", "utf-32le"):
            with self.subTest(encoding=encoding):
                adapter = self.start()
                call, events = call_events(0)
                self.assertEqual(list(adapter.feed(encode(events, 1))), [])
                terminal = sse_event("response.completed", 5, response=response("completed", [call]))
                with self.assertRaises(ValueError):
                    list(adapter.feed(wrong_encoding(terminal, encoding)))
                with self.assertRaises(ValueError):
                    adapter.finish()

    def test_lone_surrogates_in_messages_or_nested_tool_arguments_cannot_release_tools(self):
        for content in (message_events(1, "bad \ud800 text"),
                        call_events(1, arguments=r'{"paths":[{"path":"bad \udc00 path"}]}'),
                        call_events(1, arguments=r'{"metadata":[{"\ud800":0}]}')):
            with self.subTest(kind=content[0]["type"]):
                adapter = self.start()
                _, first = call_events(0)
                self.assertEqual(list(adapter.feed(encode(first, 1))), [])
                with self.assertRaises(ValueError):
                    list(adapter.feed(encode(content[1], 5)))
                with self.assertRaises(ValueError):
                    adapter.finish()

    def test_valid_escaped_unicode_surrogate_pairs_preserve_tool_arguments(self):
        adapter = self.start()
        tool, events = call_events(0, arguments=r'{"path":"\u53f0\u5317\ud83d\ude80"}')
        self.assertEqual(list(adapter.feed(encode(events, 1))), [])
        self.assertEqual(list(adapter.feed(sse_event("response.completed", 5, response=response("completed", [tool])))), [])
        terminal = adapter.finish()
        self.assertEqual((terminal.outcome, terminal.has_tools), ("completed", True))
        payloads = [json.loads(payload) for _, payload in frames(terminal.frames)]
        arguments = payloads[-1]["response"]["output"][0]["arguments"]
        self.assertEqual(arguments, tool["arguments"])
        self.assertEqual(json.loads(arguments)["path"], "\u53f0\u5317\U0001f680")

    def test_tool_namespace_cannot_be_reinterpreted_as_an_allowed_flat_tool(self):
        for index in (0, 3):
            with self.subTest(event_index=index):
                adapter = self.start()
                _, events = call_events(0)
                kind, frame = events[index]
                events[index] = (kind, {**frame, "item": {**frame["item"], "namespace": "message_user"}})
                emitted = []
                with self.assertRaises(ValueError):
                    emitted.extend(adapter.feed(encode(events, 1)))
                self.assertEqual(emitted, [])

    def test_failure_incomplete_or_cancelled_discards_the_suffix_and_sanitizes_payload(self):
        for status, fields in (("failed", {"error": {"message": "private provider bytes"}}),
                               ("cancelled", {}), ("incomplete", {"incomplete_details": {"reason": "max_output_tokens"}})):
            with self.subTest(status=status):
                adapter = self.start()
                call, tool = call_events(0)
                self.assertEqual(list(adapter.feed(encode(tool, 1))), [])
                self.assertEqual(list(adapter.feed(sse_event(f"response.{status}", 5, response=response(status, [call], **fields)))), [])
                terminal = adapter.finish()
                self.assertEqual((terminal.outcome, terminal.has_tools, len(terminal.frames)), (status, False, 1))
                self.assertNotIn(b"private provider bytes", terminal.frames[0])
                self.assertNotIn(b"function_call", terminal.frames[0])

    def test_private_item_has_one_reference_in_both_done_and_terminal(self):
        stored = []
        def protect(item):
            stored.append(item["encrypted_content"])
            return {"id": item["id"], "type": item["type"], "encrypted_content": "scoped-ref"}

        adapter = self.start(protect=protect)
        item = {"id": "rs_a", "type": "reasoning", "encrypted_content": "private-token"}
        events = [("response.output_item.added", {"output_index": 0, "item": item}),
                  ("response.reasoning_text.delta", {"output_index": 0, "item_id": "rs_a", "delta": "private-thought"}),
                  ("response.output_item.done", {"output_index": 0, "item": item}),
                  ("response.completed", {"response": response("completed", [item])})]
        downstream = b"".join(adapter.feed(encode(events, 1))) + b"".join(adapter.finish().frames)
        self.assertEqual(stored, ["private-token"])
        self.assertEqual(downstream.count(b"scoped-ref"), 2)
        self.assertNotIn(b"private-", downstream)

    def test_refusal_does_not_authorize_tools_and_hold_bytes_are_bounded(self):
        adapter = self.start(max_hold=100)
        with self.assertRaises(ValueError):
            list(adapter.feed(encode(call_events(0)[1], 1)))
        adapter = self.start()
        refusal, text = message_events(0, "Declined", "refusal")
        visible = b"".join(adapter.feed(encode(text, 1)))
        self.assertNotIn(b"Declined", visible)
        call, tool = call_events(1)
        self.assertEqual(list(adapter.feed(encode(tool, 7))), [])
        with self.assertRaises(ValueError):
            list(adapter.feed(sse_event("response.completed", 11, response=response("completed", [refusal, call]))))

    def test_empty_refusal_parts_are_not_verified_refusals(self):
        adapter = self.start()
        refusal, frames = message_events(0, "", "refusal")
        list(adapter.feed(encode(frames, 1)))
        with self.assertRaises(ValueError):
            list(adapter.feed(sse_event("response.completed", 7, response=response("completed", [refusal]))))


if __name__ == "__main__":
    unittest.main()
