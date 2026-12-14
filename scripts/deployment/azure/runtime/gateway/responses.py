"""Wire framing for the guarded Responses adapter, independent of tool policy."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import math
import re


LINE_END = re.compile(rb"\r\n|[\r\n]")
UTF8_BOM = b"\xef\xbb\xbf"
LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")


class SSEDecoder:
    """Parse complete frames without assuming that an upstream read ends on a line."""

    def __init__(self, max_event_bytes, *, strict_utf8=True):
        if type(max_event_bytes) is not int or max_event_bytes < 1:
            raise ValueError("invalid SSE byte limit")
        self.max_event_bytes = max_event_bytes
        self.strict_utf8 = strict_utf8
        self.line = bytearray()
        self.data = bytearray()
        self.event = None
        self.event_bytes = 0
        self.first_line = True
        self.skip_lf = False

    def feed(self, chunk):
        if not chunk:
            return
        start = int(self.skip_lf and chunk.startswith(b"\n"))
        self.skip_lf = False
        for match in LINE_END.finditer(chunk, start):
            self.append(chunk, start, match.start())
            frame = self.end_line()
            start = match.end()
            self.skip_lf = start == len(chunk) and match.group() == b"\r"
            if frame is not None:
                yield frame
        self.append(chunk, start, len(chunk))

    def append(self, chunk, start, end):
        if self.event_bytes + len(self.line) + end - start > self.max_event_bytes:
            raise ValueError("SSE event exceeds its byte allowance")
        self.line.extend(memoryview(chunk)[start:end])

    def end_line(self):
        line = bytes(self.line)
        self.line.clear()
        if self.first_line:
            line = line.removeprefix(UTF8_BOM)
            self.first_line = False
        if not line:
            frame = (self.event or b"", bytes(self.data[:-1])) if self.data else None
            self.event = None
            self.data.clear()
            self.event_bytes = 0
            return frame
        self.event_bytes += len(line) + 1
        if self.event_bytes > self.max_event_bytes:
            raise ValueError("SSE event exceeds its byte allowance")
        if self.strict_utf8:
            line.decode("utf-8")
        name, _, value = line.partition(b":")
        value = value.removeprefix(b" ")
        if name == b"data":
            self.data.extend(value)
            self.data.append(10)
        elif name == b"event":
            self.event = value
        return None

    def finish(self):
        # SSE discards unfinished events at EOF. We also reject their terminal evidence.
        line = bytes(self.line)
        if self.first_line:
            line = line.removeprefix(UTF8_BOM)
        name, colon, _ = line.partition(b":")
        open_field = name and any(name == field or not colon and field.startswith(name)
                                  for field in (b"data", b"event"))
        if self.data or self.event is not None or open_field:
            raise ValueError("incomplete SSE frame")
        if self.strict_utf8:
            line.decode("utf-8")


class GuardedStreamError(ValueError):
    """No held item is publishable when the upstream stream fails validation."""


def check_unicode(value):
    if isinstance(value, str):
        if LONE_SURROGATE.search(value):
            raise ValueError("invalid Unicode in Responses JSON")
    elif isinstance(value, dict):
        for key, entry in value.items():
            check_unicode(key)
            check_unicode(entry)
    elif isinstance(value, list):
        for entry in value:
            check_unicode(entry)


def strict_object(raw: bytes | str):
    def unique(pairs):
        value = dict(pairs)
        if len(value) != len(pairs): raise ValueError("repeated key")
        return value

    def reject_constant(_value):
        raise ValueError("nonfinite JSON")

    def finite_float(raw_float):
        value = float(raw_float)
        if not math.isfinite(value): raise ValueError("nonfinite JSON")
        return value

    # json.loads(bytes) would also accept UTF-16/32, even inside an SSE data field.
    text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
    value = json.loads(text, object_pairs_hook=unique, parse_constant=reject_constant, parse_float=finite_float)
    if not isinstance(value, dict): raise ValueError("expected an object")
    check_unicode(value)
    return value


def require(condition):
    if not condition:
        raise GuardedStreamError("invalid guarded Responses event")


def identity(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value) is not None


def is_responses_error(value):
    return (isinstance(value.get("message"), str) and
            all(value.get(key) is None or isinstance(value[key], str) for key in ("code", "param")) and
            type(value.get("sequence_number")) is int and value["sequence_number"] >= 0)


def has_completion_blocker(response):
    return response.get("error") is not None or response.get("incomplete_details") is not None


def sse_event(kind, seq, **fields):
    payload = json.dumps({"type": kind, "sequence_number": seq, **fields}, allow_nan=False, separators=(",", ":"))
    return f"event: {kind}\ndata: {payload}\n\n".encode()


@dataclass
class Part:
    kind: str
    pieces: list = field(default_factory=list)
    text_done: bool = False
    part_done: bool = False

    def value(self):
        name = "text" if self.kind == "output_text" else "refusal"
        result = {"type": self.kind, name: "".join(self.pieces)}
        if self.kind == "output_text": result["annotations"] = []
        return result


@dataclass
class OutputItem:
    start: dict
    parts: list = field(default_factory=list)
    arguments: list = field(default_factory=list)
    arguments_done: bool = False
    final: dict | None = None
    wire: dict | None = None


@dataclass(frozen=True)
class GuardedTerminal:
    outcome: str
    usage: dict | None
    code: str | None
    has_tools: bool
    frames: tuple


class GuardedResponses:
    """Validate an append-only stream, retaining the suffix after the first tool event."""

    terminals = {f"response.{name}": name for name in ("completed", "failed", "incomplete", "cancelled")}
    private_events = {
        "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
        "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
        "response.reasoning_text.delta", "response.reasoning_text.done",
    }

    def __init__(self, *, model, allowed, parallel, protect, upstream_error_code, previous_calls=(),
                 allow_compaction=False, max_frame=1024**2, max_read=16 * 1024**2, max_hold=8 * 1024**2,
                 max_write=16 * 1024**2, on_progress=None,
                 cache_fields=("cached_tokens", "cache_creation_input_tokens")):
        self.decoder = SSEDecoder(max_frame)
        self.model, self.allowed, self.parallel = model, frozenset(allowed), parallel
        self.protect, self.upstream_error_code, self.allow_compaction = protect, upstream_error_code, allow_compaction
        self.on_progress = on_progress
        self.cache_fields = cache_fields
        self.calls = set(previous_calls)
        self.items, self.ids = [], set()
        self.seq = -1
        self.response_id = None
        self.state = None
        self.done = False
        self.finished = False
        self.rejected = False
        self.has_tools = False
        self.refused = False
        self.pending = []
        self.read_bytes = self.hold_bytes = self.write_bytes = 0
        self.max_read, self.max_hold, self.max_write = max_read, max_hold, max_write

    def feed(self, chunk):
        require(not self.finished and not self.rejected)
        try:
            self.read_bytes += len(chunk)
            require(self.read_bytes <= self.max_read)
            for event, payload in self.decoder.feed(chunk):
                require(not self.done)
                if event == b"" and payload == b"[DONE]":
                    require(self.state is not None)
                    self.done = True
                    continue
                require(self.state is None)
                document = strict_object(payload)
                kind, seq = document.get("type"), document.get("sequence_number")
                require(isinstance(kind, str) and (not event or event == kind.encode("utf-8")))
                require(type(seq) is int and self.seq < seq <= 2**31 - 1)
                self.seq = seq
                fields = self.accept(kind, document)
                if self.on_progress is not None and kind not in ("response.created", "response.in_progress"):
                    self.on_progress(terminal=kind == "error" or kind in self.terminals)
                if fields is not None and not self.refused:
                    frame = sse_event(kind, seq, **fields)
                    self.write_bytes += len(frame)
                    require(self.write_bytes <= self.max_write)
                    if self.has_tools:
                        self.hold_bytes += len(frame)
                        require(self.hold_bytes <= self.max_hold)
                        self.pending.append(frame)
                    else:
                        yield frame
        except (ValueError, RecursionError):
            self.rejected = True
            self.pending.clear()
            raise

    def response(self, value, status):
        require(isinstance(value, dict) and value.get("object") == "response" and
                identity(value.get("id")) and value.get("status") == status and value.get("model") == self.model)
        result = {"id": value["id"], "object": "response", "status": status, "model": self.model, "output": []}
        if type(value.get("created_at")) is int: result["created_at"] = value["created_at"]
        return result

    def accept(self, kind, value):
        if kind == "error":
            require(is_responses_error(value))
            if self.response_id is None:
                # No response identity was issued. The handler can still send a typed HTTP error.
                self.state = ("failed", None, self.upstream_error_code(value), None)
            else:
                require(value.get("response_id", self.response_id) == self.response_id)
                self.accept_terminal("response.failed", {"id": self.response_id, "model": self.model,
                    "status": "failed", "object": "response", "error": value})
            return None
        if kind == "response.created":
            require(self.response_id is None)
            response = self.response(value.get("response"), "in_progress")
            require(value["response"].get("output") == [] and not value["response"].get("error"))
            self.response_id = response["id"]
            return {"response": response}
        require(self.response_id is not None and value.get("response_id", self.response_id) == self.response_id)
        if kind == "response.in_progress":
            response = self.response(value.get("response"), "in_progress")
            require(response["id"] == self.response_id and value["response"].get("output") == [] and
                    not value["response"].get("error"))
            return {"response": response}
        if kind in self.terminals:
            self.accept_terminal(kind, value.get("response"))
            return None
        if kind == "response.output_item.added":
            return self.add_item(value)
        item, index = self.open_item(value)
        if kind == "response.output_item.done":
            return self.finish_item(item, index, value.get("item"))
        require(value.get("item_id") == item.start["id"])
        if item.start["type"] == "reasoning" and kind in self.private_events:
            return None
        indices = {"output_index": index, "item_id": item.start["id"]}
        if item.start["type"] == "function_call":
            return {**indices, **self.tool_arguments(kind, item, value)}
        require(item.start["type"] == "message")
        return {**indices, **self.content(kind, item, value)}

    def add_item(self, value):
        index, item = value.get("output_index"), value.get("item")
        require(type(index) is int and index == len(self.items) < 256 and isinstance(item, dict))
        kind, item_id = item.get("type"), item.get("id")
        require(identity(item_id) and item_id not in self.ids and item.get("status") in (None, "in_progress"))
        start = {"id": item_id, "type": kind}
        if kind == "message":
            require(item.get("role") == "assistant" and item.get("content") == [] and
                    item.get("phase") in (None, "commentary", "final_answer"))
            start.update(role="assistant", content=[], status="in_progress")
            if item.get("phase"): start["phase"] = item["phase"]
        elif kind == "function_call":
            name, call = item.get("name"), item.get("call_id")
            require(item.get("namespace") is None and identity(name) and name in self.allowed and identity(call) and call not in self.calls and
                    item.get("arguments") == "" and (self.parallel or not self.has_tools))
            self.calls.add(call)
            self.has_tools = True
            start.update(name=name, call_id=call, arguments="", status="in_progress")
        elif kind == "reasoning":
            start["summary"] = []
        else:
            require(kind == "compaction" and self.allow_compaction)
        self.ids.add(item_id)
        self.items.append(OutputItem(start))
        # For compaction, wait for the final opaque item instead of emitting an empty placeholder.
        return None if kind == "compaction" else {"output_index": index, "item": start}

    def open_item(self, value):
        index = value.get("output_index")
        require(type(index) is int and 0 <= index < len(self.items) and self.items[index].final is None)
        return self.items[index], index

    def tool_arguments(self, kind, item, value):
        require(not item.arguments_done)
        if kind == "response.function_call_arguments.delta":
            delta = value.get("delta")
            require(isinstance(delta, str))
            item.arguments.append(delta)
            return {"delta": delta}
        require(kind == "response.function_call_arguments.done" and value.get("arguments") == "".join(item.arguments))
        strict_object(value["arguments"])
        item.arguments_done = True
        return {"arguments": value["arguments"]}

    def content(self, kind, item, value):
        index, part = value.get("content_index"), value.get("part")
        require(type(index) is int and 0 <= index < 64)
        if kind == "response.content_part.added":
            require(index == len(item.parts) and isinstance(part, dict) and part.get("type") in ("output_text", "refusal"))
            state = Part(part["type"])
            self.check_part(state, part)
            item.parts.append(state)
            if state.kind == "refusal":
                # Codex treats a completed envelope with a refusal part as success.
                self.refused = True
            return {"content_index": index, "part": state.value()}
        require(index < len(item.parts))
        state = item.parts[index]
        require(not state.part_done)
        if kind == "response.content_part.done":
            self.check_part(state, part)
            state.part_done = True
            return {"content_index": index, "part": state.value()}
        require(not state.text_done)
        if kind == f"response.{state.kind}.delta":
            delta = value.get("delta")
            require(isinstance(delta, str))
            state.pieces.append(delta)
            return {"content_index": index, "delta": delta}
        key = "text" if state.kind == "output_text" else "refusal"
        require(kind == f"response.{state.kind}.done" and value.get(key) == state.value()[key])
        state.text_done = True
        return {"content_index": index, key: value[key]}

    def check_part(self, state, part):
        require(isinstance(part, dict) and all(part.get(key) == value for key, value in state.value().items()
                 if key != "annotations") and not part.get("annotations") and not part.get("logprobs"))

    def finish_item(self, state, index, item):
        start = state.start
        require(isinstance(item, dict) and all(item.get(key) == start[key] for key in ("id", "type")) and
                item.get("status") in (None, "completed"))
        kind = start["type"]
        if kind == "message":
            parts = item.get("content")
            require(item.get("role") == "assistant" and item.get("phase") == start.get("phase") and
                    isinstance(parts, list) and len(parts) == len(state.parts) and all(p.part_done for p in state.parts))
            for observed, part in zip(state.parts, parts): self.check_part(observed, part)
            wire = {**start, "status": "completed", "content": [part.value() for part in state.parts]}
        elif kind == "function_call":
            require(item.get("namespace") is None and state.arguments_done and item.get("name") == start["name"] and
                    item.get("call_id") == start["call_id"] and item.get("arguments") == "".join(state.arguments))
            wire = {**start, "status": "completed", "arguments": item["arguments"]}
        else:
            require(isinstance(item.get("encrypted_content"), str) and item["encrypted_content"])
            wire = self.protect(item)
            require(isinstance(wire, dict) and wire.get("id") == start["id"] and wire.get("type") == kind and
                    isinstance(wire.get("encrypted_content"), str) and wire["encrypted_content"] != item["encrypted_content"])
        state.final, state.wire = item, wire
        return {"output_index": index, "item": wire}

    def accept_terminal(self, kind, value):
        outcome = self.terminals[kind]
        response = self.response(value, outcome)
        require(response["id"] == self.response_id)
        code = usage = None
        if outcome == "completed":
            require(not has_completion_blocker(value) and value.get("output") == [item.final for item in self.items] and
                    all(item.final is not None for item in self.items) and
                    not (self.has_tools and self.refused))
            if self.refused:
                require(any(part.kind == "refusal" and "".join(part.pieces).strip()
                            for item in self.items for part in item.parts))
                outcome, kind, code = "incomplete", "response.failed", "INFERENCE_RESPONSE_FILTERED"
                response.update(status="failed", error={"code": code,
                    "message": f"{code}: The model service did not deliver a complete reply."})
            else:
                response["output"] = [item.wire for item in self.items]
                if type(value.get("end_turn")) is bool: response["end_turn"] = value["end_turn"]
        elif outcome == "failed":
            code = self.upstream_error_code(value.get("error"))
            response["error"] = {"code": code, "message": f"{code}: The upstream model request failed."}
        elif outcome == "incomplete":
            details = value.get("incomplete_details")
            reason = details.get("reason") if isinstance(details, dict) else None
            require(reason in ("max_output_tokens", "content_filter") and value.get("error") is None)
            code = "INFERENCE_OUTPUT_LIMIT" if reason == "max_output_tokens" else "INFERENCE_RESPONSE_FILTERED"
            response["incomplete_details"] = {"reason": reason}
        else:
            code = "INFERENCE_PROVIDER_CANCELLED"
        if outcome in ("completed", "incomplete"):
            usage = clean_usage(value.get("usage"), self.cache_fields)
            if usage is not None: response["usage"] = usage
        terminal = sse_event(kind, self.seq, response=response)
        require(len(terminal) <= self.max_hold - (self.hold_bytes if outcome == "completed" else 0))
        require(self.write_bytes + len(terminal) <= self.max_write)
        self.state = (outcome, usage, code, terminal)

    def finish(self):
        require(not self.finished and not self.rejected)
        self.finished = True
        self.decoder.finish()
        require(self.state is not None)
        outcome, usage, code, terminal = self.state
        complete = outcome == "completed"
        suffix = tuple(self.pending) if complete else ()
        self.pending.clear()
        return GuardedTerminal(outcome, usage, code, complete and self.has_tools,
                               (*suffix, terminal) if terminal is not None else ())


def clean_usage(value, cache_fields):
    if not isinstance(value, dict): return None
    def count(number): return type(number) is int and 0 <= number <= 1_000_000_000
    if not all(count(value.get(key)) for key in ("input_tokens", "output_tokens", "total_tokens")):
        return None
    if value["total_tokens"] != value["input_tokens"] + value["output_tokens"]: return None
    result = {key: value[key] for key in ("input_tokens", "output_tokens", "total_tokens")}
    for parent, fields in (("input", cache_fields), ("output", ("reasoning_tokens",))):
        key = f"{parent}_tokens_details"
        details = value.get(key)
        if isinstance(details, dict):
            selected = {name: details[name] for name in fields
                        if count(details.get(name)) and details[name] <= result[f"{parent}_tokens"]}
            if selected: result[key] = selected
    return result
