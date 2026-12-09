"""Probe one disabled Requesty route. Never produces activation or qualification evidence."""

import argparse
from http.client import HTTPException
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request


AZURE = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"
sys.path.insert(0, str(AZURE))
try:
    from configure_models import guarded_candidate, valid_key
    import inference_gateway as gateway
    from gateway.qualification import read_evidence, route_profile
finally:
    sys.path.pop(0)


ALIASES = ("azure/gpt-6.2-sol@eastus", "vertex/gemini-4-neon")
ENDPOINT = "https://router.requesty.ai/v1"
TOOL = {
    "type": "function", "name": "rakazo__qualification_lookup",
    "description": "Read the verification code for the synthetic blue tile.",
    "parameters": {"type": "object", "properties": {"tile": {"type": "string", "enum": ["blue"]}},
                   "required": ["tile"], "additionalProperties": False},
    "strict": True,
}


class ProbeFailure(Exception):
    def __init__(self, code):
        self.code = code


def credential(path):
    if not path.is_absolute():
        raise ValueError("the staging key file path must be absolute")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or not 1 <= info.st_size <= 16384):
            raise ValueError("the staging key must be a private, owner-readable regular file")
        key = stream.read(16385).removesuffix(b"\n").decode("ascii")
    if not valid_key(key):
        raise ValueError("invalid staging key")
    return key


def check_route(row, alias):
    if (alias not in ALIASES or row.get("upstream_model") != alias or row.get("base_url") != ENDPOINT
            or row.get("enabled") is not False or row.get("provider") != "requesty"
            or row.get("guarded_responses") is not True or row.get("upstream_api") != "responses"):
        raise ValueError("the disabled candidate does not match the selected Requesty Responses alias")


def user_message(text):
    return {"type": "message", "role": "user", "content": [{"type": "input_text", "text": text}]}


def terminal_response(frames):
    decoder = gateway.SSEDecoder(gateway.FRAMED_REPLY_LIMIT)
    response = None
    for frame in frames:
        for event, payload in decoder.feed(frame):
            if event in (
                    b"response.completed", b"response.incomplete", b"response.failed", b"response.cancelled"):
                response = json.loads(payload)["response"]
    decoder.finish()
    if response is None:
        raise ProbeFailure("missing_validated_terminal")
    return response


def exchange(body, row, scope, key, signing_key, store, *, transport, restore=None):
    cap = row.get("max_output_tokens", gateway.MAX_OUTPUT)
    body = gateway.upstream_request(gateway.checked_request(body, scope, output_cap=cap), row)
    body, allowed = gateway.native_tools({**body, "parallel_tool_calls": False}, scope)
    if restore is None:
        restore = gateway.restore_reasoning
    body = restore(body, scope, row, signing_key, store)
    previous = {item["call_id"] for item in body["input"] if item["type"] in ("function_call", "function_call_output")}
    request = Request(ENDPOINT + "/responses", json.dumps(body, allow_nan=False).encode(),
                      {"Authorization": f"Bearer {key}", "Content-Type": "application/json",
                       "Accept": "text/event-stream", "Accept-Encoding": "identity"}, method="POST")
    with transport(request, absolute=time.monotonic() + gateway.UPSTREAM_TIMEOUT,
                   limits=gateway.GUARDED_LIMITS, peer=None, on_dispatch=lambda: None) as reply:
        if (reply.headers.get("Content-Type", "").partition(";")[0].strip().lower() != "text/event-stream"
                or reply.headers.get("Content-Encoding", "identity").lower() != "identity"):
            raise ProbeFailure("not_identity_sse")
        length = gateway.declared_response_length(reply.headers)
        if length is not None and length > gateway.STREAM_REPLY_LIMIT:
            raise ProbeFailure("response_bytes_exceeded")
        adapter = gateway.GuardedResponses(
            model=body["model"], allowed=allowed, parallel=False, previous_calls=previous,
            protect=lambda item: gateway.protect_guarded_continuation(item, scope, row, signing_key, store),
            upstream_error_code=gateway_error_code, max_read=gateway.STREAM_REPLY_LIMIT,
            max_hold=gateway.FRAMED_REPLY_LIMIT, on_progress=reply.progress, cache_fields=(),
        )
        early_text = False
        while chunk := reply.read1(min(16384, gateway.STREAM_REPLY_LIMIT - adapter.read_bytes + 1)):
            for frame in adapter.feed(chunk):
                if frame.startswith(b"event: response.output_text.delta\n"):
                    early_text = True
        if length is not None and adapter.read_bytes != length:
            raise ProbeFailure("truncated_sse")
        terminal = adapter.finish()
        if terminal.usage is None or terminal.usage["output_tokens"] > body["max_output_tokens"]:
            raise ProbeFailure(terminal.code or "unverified_output_usage")
        return terminal, terminal_response(terminal.frames), early_text


def gateway_error_code(value):
    reason = gateway.upstream_failure(None, value)
    return gateway.UPSTREAM_ERRORS[reason][1] if reason else "INFERENCE_PROVIDER_FAILED"


def restore_in_fresh_process(body, scope, row, signing_key, store):
    # Never pass provider credentials or opaque items on the command line or to disk.
    payload = [body, scope, row, signing_key, str(store.path)]
    try:
        result = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                                 "--restore-local-fixture"], input=json.dumps(payload).encode(),
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ProbeFailure("private_replay_process_error") from error
    if result.returncode or len(result.stdout) > gateway.CONTINUATION_HISTORY_BYTES + gateway.MAX_BODY:
        raise ProbeFailure("private_replay_rejected")
    return json.loads(result.stdout)


def restore_local_fixture():
    try:
        raw = sys.stdin.buffer.read(gateway.MAX_BODY + 1)
        if len(raw) > gateway.MAX_BODY:
            return 1
        body, scope, row, signing_key, path = json.loads(raw)
        restored = gateway.restore_reasoning(body, scope, row, signing_key, gateway.Continuations(path))
        sys.stdout.write(json.dumps(restored, allow_nan=False))
    except (ValueError, TypeError, KeyError, OSError, sqlite3.Error):
        return 1
    return 0


def probe(row, key, *, transport=gateway.open_guarded, exercise_configured_cap=False):
    check_route(row, row["upstream_model"])
    signing_key = secrets.token_hex(32)
    scope = {"space": "synthetic", "user": "synthetic", "bot": "synthetic",
             "model": row["model"], "nativeLane": "execute"}
    cap = row.get("max_output_tokens", gateway.MAX_OUTPUT)
    limit = min(32, cap)
    base = {"model": row["model"], "stream": True, "max_output_tokens": min(2048, cap),
            "include": ["reasoning.encrypted_content"]}
    nonce = "BLUE-" + secrets.token_hex(8)
    initial = [user_message("Call the lookup tool exactly once for the blue tile. "
                            "After receiving its result, answer with only its verification code.")]
    checks = dict.fromkeys(("toolRoundTrip", "privateReplayInFreshProcess", "earlyText",
                           "statelessRequest", "smallOutputLimit", "configuredOutputLimit"), False)
    stage = "tool_call"
    try:
        with tempfile.TemporaryDirectory(prefix="rost-gw04-") as directory:
            path = Path(directory) / "continuations.sqlite"

            def send(document, store, *, restore=None):
                return exchange({**base, **document}, row, scope, key, signing_key, store,
                                transport=transport, restore=restore)

            def require_limit(tokens):
                terminal, _, _ = send({"input": [user_message(
                    "Output consecutive positive integers starting at 1, one number per line. "
                    f"Continue for {tokens * 4} lines without summarizing or using ellipses.")],
                    "max_output_tokens": tokens}, gateway.Continuations(path))
                if terminal.code != "INFERENCE_OUTPUT_LIMIT" or terminal.usage["output_tokens"] != tokens:
                    raise ProbeFailure(terminal.code or "output_limit_not_observed")

            spec = {"tools": [TOOL]}
            terminal, first, _ = send({**spec, "input": initial, "tool_choice": {
                "type": "function", "name": TOOL["name"]}}, gateway.Continuations(path))
            calls = [item for item in first["output"] if item["type"] == "function_call"]
            if terminal.outcome != "completed" or not terminal.has_tools or len(calls) != 1:
                raise ProbeFailure(terminal.code or "expected_one_validated_tool")
            call = calls[0]
            if json.loads(call["arguments"]) != {"tile": "blue"}:
                raise ProbeFailure("unexpected_synthetic_arguments")
            stage = "tool_replay"
            # Replay the published representation after reopening the store in a different process.
            history = json.loads(json.dumps([*initial, *first["output"], {
                "type": "function_call_output", "call_id": call["call_id"], "output": nonce}]))
            private = [item for item in first["output"] if item["type"] == "reasoning"]
            if any(not item["encrypted_content"].startswith(gateway.GUARDED_REFERENCE_PREFIX) for item in private):
                raise ProbeFailure("exposed_continuation")
            terminal, second, early = send({**spec, "input": history, "tool_choice": "none"},
                                           gateway.Continuations(path), restore=restore_in_fresh_process)
            answer = "".join(part["text"] for item in second["output"] if item["type"] == "message"
                             for part in item["content"] if part["type"] == "output_text")
            if terminal.outcome != "completed" or terminal.has_tools or answer.strip() != nonce:
                raise ProbeFailure(terminal.code or "tool_result_not_confirmed")
            checks.update(toolRoundTrip=True, privateReplayInFreshProcess=bool(private),
                          earlyText=early, statelessRequest=True)
            stage = "small_output_limit"
            require_limit(limit)
            checks["smallOutputLimit"] = True
            if cap != limit and exercise_configured_cap:
                stage = "configured_output_limit"
                require_limit(cap)
            checks["configuredOutputLimit"] = cap == limit or exercise_configured_cap
    except (HTTPException, OSError, ProbeFailure, ValueError, sqlite3.Error) as error:
        if isinstance(error, HTTPError):
            code = f"http_{error.code}"
            error.close()
        elif isinstance(error, gateway.DeadlineExpired):
            code = error.stage
        elif isinstance(error, ProbeFailure):
            code = error.code
        elif isinstance(error, sqlite3.Error):
            code = "private_store_error"
        else:
            code = "transport_error" if isinstance(error, (HTTPException, OSError)) else "invalid_wire_or_continuation"
        return {"checks": checks, "stoppedAt": stage, "code": code,
                "smallLimitTokens": limit, "configuredLimitTokens": cap}
    code = "private_continuation_not_observed" if not private else "early_text_not_observed" if not early else None
    return {"checks": checks, "stoppedAt": "summary" if code else None, "code": code,
            "smallLimitTokens": limit, "configuredLimitTokens": cap}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--config-sha256", required=True)
    parser.add_argument("--build", type=Path, required=True)
    parser.add_argument("--build-sha256", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--alias", choices=ALIASES, required=True)
    parser.add_argument("--approved-staging-key-file", type=Path, required=True)
    parser.add_argument("--exercise-configured-cap", action="store_true",
                        help="allow one extra request consuming up to the exact configured output cap")
    args = parser.parse_args()
    try:
        doc = read_evidence(args.config, args.config_sha256)
        row, _, _, pair, profile = guarded_candidate(doc, args.candidate, args.build, args.build_sha256)
        check_route(row, args.alias)
        result = probe(row, credential(args.approved_staging_key_file),
                       exercise_configured_cap=args.exercise_configured_cap)
    except (OSError, ValueError, TypeError, KeyError, UnicodeError):
        parser.exit(2, "GW04 preflight rejected the route configuration, build evidence, or staging key file.\n")
    print(json.dumps({"schema": "rost/gateway-live-route-preflight/v1", "alias": args.alias,
                      "pairRevision": pair, "routeProfile": route_profile(row, profile),
                      "qualified": False, "catalogChanged": False, **result}, indent=2))
    return 1 if result["code"] else 0


if __name__ == "__main__":
    if sys.argv[1:] == ["--restore-local-fixture"]:
        sys.exit(restore_local_fixture())
    sys.exit(main())
