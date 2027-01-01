"""Finite, route-pinned Responses relay. Never a solver proxy or open URL proxy."""
from __future__ import annotations

import base64
from dataclasses import asdict
from email.utils import parsedate_to_datetime
import hashlib
import hmac
from http.client import HTTPException, IncompleteRead
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid

# Direct-file callers use Python isolated mode, which does not add this directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from gateway import resources
    from gateway.activation import configured_activation
    from gateway.errors import InferenceImageError, InferenceResponseError
    from gateway.images import inline_image
    from gateway.lifecycle import RequestActivity, TerminalReceipts
    from gateway.metrics import RequestTiming, TimingSamples
    from gateway.qualification import GuardedContract
    from gateway.requesty_chat import (chat_usage, requesty_chat_request as convert_chat_request,
                                      requesty_chat_response as convert_chat_response)
    from gateway.responses import GuardedResponses, SSEDecoder, has_completion_blocker, is_responses_error, strict_object
    from gateway.routes import EFFORTS, MAX_ROUTE_OUTPUT, load_routes
    from gateway.settings import MAX_OUTPUT, bounded_setting
    from gateway.state import Continuations, InferenceQuotaDenied, Ledger, PacingDenied
    from gateway.upstream import (ERROR_BODY_STATUSES, MAX_ERROR_BODY, DeadlineExpired, Limits,
                                  PeerClosed, open_guarded, open_legacy, peer_closed, wait_queue)
finally:
    sys.path.pop(0)

MAX_BODY = resources.buffer_bytes(bounded_setting("ROST_INFERENCE_MAX_BODY_BYTES", 1024 * 1024, 64 * 1024, 2 * 1024 * 1024))
MIN_INTERVAL = bounded_setting("ROST_INFERENCE_MIN_INTERVAL_SECONDS", 0, 0, 120)
UPSTREAM_TIMEOUT = bounded_setting("ROST_INFERENCE_UPSTREAM_TIMEOUT_SECONDS", 300, 5, 300)
GUARDED_LIMITS = Limits(
    bounded_setting("ROST_INFERENCE_GUARDED_CONNECT_SECONDS", UPSTREAM_TIMEOUT, 1, 300),
    bounded_setting("ROST_INFERENCE_GUARDED_FIRST_EVENT_SECONDS", UPSTREAM_TIMEOUT, 1, 300),
    bounded_setting("ROST_INFERENCE_GUARDED_IDLE_SECONDS", UPSTREAM_TIMEOUT, 1, 300),
    bounded_setting("ROST_INFERENCE_GUARDED_DRAIN_SECONDS", 10, 1, 60),
)
BUFFERED_REPLY_LIMIT = resources.buffer_bytes(1024**2)
STREAM_REPLY_LIMIT = resources.buffer_bytes(16 * 1024**2)
FRAMED_REPLY_LIMIT = resources.buffer_bytes(8 * 1024**2)
ERROR_DIAGNOSTICS = bounded_setting("ROST_INFERENCE_ERROR_DIAGNOSTICS", 0, 0, 1)
TIMING_DIAGNOSTICS = bounded_setting("ROST_INFERENCE_TIMING_DIAGNOSTICS", 0, 0, 1)
ERROR_LOG = Path("/state/inference-errors-private.jsonl")
FAILURE_LOG = Path("/state/inference-failures.jsonl")
ERROR_LOG_LOCK = threading.Lock()
REASONING_REPLAY_PREFIX = 'rost-requesty-reasoning-v1.'
REASONING_REFERENCE_PREFIX = 'rost-requesty-reasoning-ref-v2.'
GUARDED_REFERENCE_PREFIX = 'rost-guarded-responses-ref-v1.'
INLINE_REPLAY_BYTES = 65536
INLINE_TOKEN_CHARS = 90000
CONTINUATION_HISTORY_BYTES = resources.buffer_bytes(8 * 1024**2)
# Bound the whole JSON document, including base64. Ordinary context limits still
# apply to everything except validated inline media on a qualified route.
SESSION_WIRE_BYTES = resources.buffer_bytes(32 * 1024**2)
OVERLOAD_DRAIN_SECONDS = 0.5


def discard_busy_upload(request):
    # Closing a socket with unread POST data can reset the connection before
    # the client receives the 429. Don't parse the upload or wait for a slot.
    lengths = request.headers.get_all("Content-Length", [])
    if ("Transfer-Encoding" in request.headers or "Expect" in request.headers
            or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0])):
        return
    remaining = int(lengths[0])
    if not 0 < remaining <= SESSION_WIRE_BYTES:
        return
    previous = request.connection.gettimeout()
    deadline = time.monotonic() + OVERLOAD_DRAIN_SECONDS
    try:
        while remaining:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            request.connection.settimeout(left)
            # One underlying read per iteration keeps the absolute deadline
            # effective even if the client sends a few bytes at a time.
            chunk = request.rfile.read1(min(remaining, 64 * 1024))
            if not chunk:
                break
            remaining -= len(chunk)
    except TimeoutError:
        pass
    finally:
        request.connection.settimeout(previous)


def guarded_runtime_profile():
    return {"deadlines": asdict(GUARDED_LIMITS), "totalSeconds": UPSTREAM_TIMEOUT,
            "pacingSeconds": MIN_INTERVAL, "bodyBytes": MAX_BODY, "wireBytes": SESSION_WIRE_BYTES,
            "defaultOutputTokens": MAX_OUTPUT, "streamBytes": STREAM_REPLY_LIMIT,
            "heldBytes": FRAMED_REPLY_LIMIT, "continuationHistoryBytes": CONTINUATION_HISTORY_BYTES}


UPSTREAM_ERRORS = {
    'context_limit': (413, 'INFERENCE_CONTEXT_LIMIT', 'The model service rejected this request because its context is too large.'),
    'payload_limit': (413, 'INFERENCE_CONTEXT_BYTES', 'The request exceeds the model service request size limit.'),
    'credits': (402, 'INFERENCE_CREDITS', 'The model service rejected this request because of credits or spending limits.'),
    'authorization': (403, 'INFERENCE_REQUEST_AUTH', 'The model service did not authorize this connection.'),
    'model_missing': (404, 'INFERENCE_MODEL_NOT_FOUND', 'The model service could not find the configured model or endpoint.'),
    'rate_limit': (429, 'INFERENCE_COOLDOWN', 'The model service reported a rate or capacity limit.'),
    'timeout': (504, 'INFERENCE_MODEL_WAIT_EXPIRED', 'The model request did not finish in time.'),
    'unavailable': (503, 'INFERENCE_UNAVAILABLE', 'The model service is temporarily unavailable.'),
    'request_rejected': (422, 'INFERENCE_UPSTREAM_REQUEST_INVALID', 'The model service rejected this request after it was sent.'),
}


class InferenceContextBytes(ValueError):
    def __init__(self, size, limit=None):
        super().__init__("input allowance exceeds cap")
        self.size = size
        self.limit = MAX_BODY if limit is None else limit


class InferenceRequestError(ValueError):
    reasons = frozenset({
        "request_encoding", "request_length", "request_truncated", "request_json",
        "capability_rejected", "route_unavailable", "request_scope", "reasoning_history",
        "native_tools", "chat_history", "request_serialization", "credential_unavailable",
        "ledger_unavailable",
    })
    authorization = frozenset({"capability_rejected", "route_unavailable"})
    unavailable = frozenset({"credential_unavailable", "ledger_unavailable"})

    def __init__(self, reason):
        if reason not in self.reasons: raise ValueError("invalid request diagnostic code")
        super().__init__(reason)
        self.reason = reason


class UnqualifiedFeature(ValueError):
    pass


def capture_request_failure(error, phase, receipt, started, http_status=None, *, run_id=None, upstream_reason=None):
    # Always retain payload-free correlation, even when raw diagnostics are off.
    timeout = isinstance(error, TimeoutError) or (
        isinstance(error, urllib.error.URLError) and isinstance(error.reason, TimeoutError))
    category = "http_rejection" if http_status is not None else "timeout" if timeout else (
        "transport" if isinstance(error, (OSError, HTTPException)) else "request_or_response_invalid")
    phases = {"request", "dispatch", "provider_wait", "provider_read", "response_check", "publish", "receipt_store", "usage_store",
              "upstream_connect", "first_event", "stream_idle", "terminal_drain", "upstream_total"}
    record = {"at_unix_s": time.time(), "category": category,
              "phase": phase if phase in phases else "unknown",
              "elapsed_s": round(max(0, time.monotonic() - started), 3),
              "reservation": receipt if isinstance(receipt, str) and re.fullmatch(r"[a-f0-9-]{36}", receipt) else None}
    if isinstance(run_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", run_id): record["run"] = run_id
    if type(http_status) is int and 400 <= http_status <= 599: record["http_status"] = http_status
    if upstream_reason in UPSTREAM_ERRORS:
        record['reason'] = upstream_reason
        if error is None: record['category'] = 'provider_response_rejected'
    if isinstance(error, InferenceContextBytes):
        record.update(reason="context_bytes", limit_bytes=error.limit)
        if 0 < error.size <= 2**31 - 1: record["declared_bytes"] = error.size
    if isinstance(error, InferenceQuotaDenied):
        record.update(category="budget_rejected", reason=error.reason, used=error.used,
                      limit=error.limit, requested=error.requested)
    if isinstance(error, (InferenceRequestError, InferenceImageError)):
        record.update(category="request_rejected", reason=error.reason)
    if isinstance(error, InferenceResponseError):
        record.update(category="provider_response_rejected", reason=error.reason)
        if phase == "request":
            record["category"] = "history_rejected"
        if error.size is not None: record["payload_bytes"] = error.size
        if error.limit is not None: record["limit_bytes"] = error.limit
    try:
        line = json.dumps(record) + "\n"
        with ERROR_LOG_LOCK:
            if FAILURE_LOG.exists() and FAILURE_LOG.stat().st_size + len(line.encode()) > 1024**2: return
            fd = os.open(FAILURE_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "a") as stream: stream.write(line)
    except OSError: pass


def upstream_failure(status, error):
    codes = {error[key] for key in ('code', 'type')
             if isinstance(error, dict) and isinstance(error.get(key), str)}
    if status in (None, 400, 413, 422) and 'context_length_exceeded' in codes:
        return 'context_limit'
    if status == 413: return 'payload_limit'
    if status == 402 or status in (None, 429) and codes & {
        'insufficient_quota', 'api_key_spend_limit_exceeded', 'project_spend_limit_exceeded',
        'organization_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'credit_balance_exhausted',
    }:
        return 'credits'
    if status in (401, 403): return 'authorization'
    if status == 404 or status in (None, 400) and 'model_not_found' in codes: return 'model_missing'
    if status == 429 or status is None and 'rate_limit_exceeded' in codes: return 'rate_limit'
    if status in (408, 504) or status is None and 'deadline_exceeded' in codes: return 'timeout'
    if (status is not None and (500 <= status < 600 or 300 <= status < 400)
            or status is None and codes & {'server_error', 'server_is_overloaded', 'server_overloaded'}):
        return 'unavailable'
    if status is not None or codes & {'invalid_request_error', 'invalid_prompt'}:
        return 'request_rejected'
    return None


def read_upstream_error(error):
    """Inspect only a bounded envelope; do not retain its arbitrary text."""
    try:
        raw = error.read(MAX_ERROR_BODY + 1)
        document = json.loads(raw) if len(raw) <= MAX_ERROR_BODY else None
        return document.get('error') if isinstance(document, dict) else None
    except (ValueError, OSError, HTTPException, RecursionError):
        return None


def retry_after_seconds(headers):
    value = headers.get('Retry-After', '').strip() if headers else ''
    if not value or len(value) > 64: return None
    if value.isascii() and value.isdecimal():
        seconds = int(value)
    else:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None: return None
            seconds = math.ceil(date.timestamp() - time.time())
        except (ValueError, OSError, OverflowError): return None
    return max(1, min(3600, seconds))


def declared_response_length(headers):
    if headers.get('Transfer-Encoding'): return None
    length = headers.get('Content-Length')
    if length is None: return None
    if len(length) > 12 or not length.isascii() or not length.isdecimal():
        raise HTTPException('invalid upstream Content-Length')
    return int(length)


def read_reply_chunk(response, deadline, remaining, peer):
    if peer_closed(peer): raise PeerClosed("client disconnected during a legacy response")
    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
    chunk = response.read1(min(16384, remaining + 1))
    if peer_closed(peer): raise PeerClosed("client disconnected during a legacy response")
    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
    return chunk


def capture_local_error(error):
    if not ERROR_DIAGNOSTICS: return
    reasons = {"invalid signature", "expired capability", "invalid scope", "route disabled",
               "model scope mismatch", "reasoning scope mismatch", "output allowance exceeds cap",
               "provider persistence not enabled", "unqualified provider history reference",
               "Native lane requires flat dispatched functions", "credential unavailable",
               "parallel tool calls disabled", "invalid opaque reasoning replay",
               "reasoning replay scope mismatch", "Invalid Chat response", "Incomplete or unsupported Chat response",
               "Invalid Chat tool batch", "Inconsistent Chat finish reason", "Invalid Chat response call",
               "Undeclared native tool response", "Undeclared native response item", "Invalid native response",
               "buffered response cap", "buffered event cap", "upstream allowance exhausted"}
    reason = str(error)
    record = {"kind": "local_rejection", "error_type": type(error).__name__,
              "reason": reason if reason in reasons else "unclassified local rejection"}
    try:
        line = json.dumps(record) + "\n"
        with ERROR_LOG_LOCK:
            if ERROR_LOG.exists() and ERROR_LOG.stat().st_size + len(line.encode()) > 1024**2: return
            fd = os.open(ERROR_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "a") as stream: stream.write(line)
    except OSError: pass


def capability(token, key, now=None, purpose=None):
    if len(token) > 4096 or len(key) < 32: raise ValueError("invalid capability")
    payload, signature = token.split(".")
    expected = base64.urlsafe_b64encode(hmac.digest(key.encode(), payload.encode(), "sha256")).decode().rstrip("=")
    if not hmac.compare_digest(signature, expected): raise ValueError("invalid signature")
    value = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    if not isinstance(value, dict): raise ValueError("invalid capability object")
    fields = {"space", "user", "bot", "run", "model", "exp"}
    if "nativeLane" in value:
        fields.add("nativeLane")
        if value['nativeLane'] not in ('plan', 'execute', 'helper'): raise ValueError('invalid native lane')
    if "effort" in value:
        fields.add("effort")
        if not isinstance(value["effort"], str) or value["effort"] not in EFFORTS: raise ValueError("invalid effort scope")
    if purpose is not None: fields.add("purpose")
    if set(value) != fields or purpose is not None and value["purpose"] != purpose: raise ValueError("invalid scope")
    now = int(time.time()) if now is None else now
    if type(value["exp"]) is not int or not now < value["exp"] <= now + 1800: raise ValueError("expired capability")
    for field in ("space", "user", "bot", "run", "model"):
        if not isinstance(value[field], str) or not 1 <= len(value[field]) <= 256: raise ValueError("invalid scope field")
    return value


def native_tools(body, scope, *, meter_only=False):
    """Only host-dispatched tools; native builtins cannot bypass workspace gates."""
    if 'nativeLane' not in scope: return body, None
    allowed = {'update_plan', 'request_user_input'}
    if scope['nativeLane'] != 'execute':
        allowed |= {'rakazo__workspace_read', 'rakazo__workspace_list', 'rakazo__ask_user', 'rakazo__ask_form'}
    tools = []
    for tool in body.get('tools', []):
        if tool.get('type') == 'namespace' and tool.get('name') == 'message_user':
            # New Codex model catalogs may always expose these built-ins. Rakazo owns
            # user prompts and messages, so this namespace must never go upstream.
            children = tool.get('tools')
            if isinstance(children, list) and 1 <= len(children) <= 3 and all(
                    isinstance(item, dict) and item.get('type') == 'function' and item.get('name') in
                    ('request_user_input', 'request_user_input_async', 'send_message_to_user_async') for item in children):
                continue
        if tool.get('type') != 'function': raise ValueError('Native lane requires flat dispatched functions')
        name = tool.get('name', '')
        if name in allowed or scope['nativeLane'] == 'execute' and name.startswith('rakazo__'):
            tools.append(tool)
    result={**body, 'tools': tools}
    if scope['nativeLane']=='helper' and not meter_only:
        result['max_output_tokens']=min(result.get('max_output_tokens',1024),1024)
    return result, {t['name'] for t in tools}


def native_output(document, allowed, parallel_tool_calls=True):
    if allowed is None: return
    if not isinstance(document, dict) or not isinstance(document.get('output'), list): raise ValueError('Invalid native response')
    if parallel_tool_calls is False and sum(item.get('type') == 'function_call' for item in document['output']) > 1:
        raise ValueError('parallel tool calls disabled')
    for item in document['output']:
        if item.get('type') == 'function_call':
            if item.get('namespace') is not None or item.get('name') not in allowed:
                raise ValueError('Undeclared native tool response')
        elif item.get('type') not in ('message', 'reasoning', 'compaction'):
            raise ValueError('Undeclared native response item')


def reasoning_owner(scope, row):
    owner = [scope[field] for field in ('space', 'user', 'bot', 'model')] + [
        row['base_url'], row['upstream_model'], row.get('upstream_api', 'responses')]
    if row.get('guarded_responses'): owner.append('guarded-responses-v1')
    return owner


def continuation_signature(key, owner, reference, prefix=REASONING_REFERENCE_PREFIX):
    signed = prefix + json.dumps([owner, reference], separators=(',', ':'))
    return hmac.digest(key.encode(), signed.encode(), 'sha256').hex()


def protect_guarded_continuation(item, scope, row, key, continuations):
    if continuations is None: raise InferenceResponseError('continuation_unavailable')
    owner = reasoning_owner(scope, row)
    canonical = {name: item[name] for name in ('type', 'id', 'encrypted_content')}
    if item['type'] == 'reasoning': canonical['summary'] = []
    payload = json.dumps({'owner': owner, 'wire_id': item['id'], 'item': canonical},
                         separators=(',', ':'), allow_nan=False).encode()
    reference = continuations.put(owner, payload) + '.' + hashlib.sha256(payload).hexdigest()
    token = GUARDED_REFERENCE_PREFIX + reference + '.' + continuation_signature(key, owner, reference, GUARDED_REFERENCE_PREFIX)
    return {**canonical, 'encrypted_content': token}


def wrap_reasoning(document, scope, row, key, continuations=None):
    if not row.get('opaque_reasoning_replay'): return document
    output = []
    for item in document['output']:
        if item.get('type') != 'reasoning':
            output.append(item)
            continue
        wire_id = item.get('id') or 'rost_reasoning_' + uuid.uuid4().hex
        owner = reasoning_owner(scope, row)
        record = {'owner': owner, 'wire_id': wire_id, 'item': item}
        try:
            payload = json.dumps(record, separators=(',', ':'), allow_nan=False).encode()
        except (ValueError, TypeError, RecursionError) as exc:
            raise InferenceResponseError('continuation_encoding') from exc
        # Keep Gemini's tool signatures private even when the batch would fit inline.
        chat_message = item.get('chat_message')
        signed_tools = isinstance(chat_message, dict) and any(
            'extra_content' in call for call in chat_message.get('tool_calls') or [])
        if signed_tools or len(payload) > INLINE_REPLAY_BYTES:
            if continuations is None:
                raise InferenceResponseError('continuation_unavailable')
            reference = continuations.put(owner, payload) + '.' + hashlib.sha256(payload).hexdigest()
            token = REASONING_REFERENCE_PREFIX + reference + '.' + continuation_signature(key, owner, reference)
        else:
            encoded = base64.urlsafe_b64encode(payload).decode().rstrip('=')
            signature = hmac.digest(key.encode(), (REASONING_REPLAY_PREFIX + encoded).encode(), 'sha256').hex()
            token = REASONING_REPLAY_PREFIX + encoded + '.' + signature
        # The inline format authenticates its contents; it does not encrypt them.
        output.append({'type': 'reasoning', 'id': wire_id, 'summary': [], 'status': 'completed',
                       'encrypted_content': token})
    return {**document, 'output': output}


def restore_reasoning(body, scope, row, key, continuations=None, *, lease=None):
    guarded = row.get('guarded_responses', False)
    history = body.get('input')
    if not isinstance(history, list): return body
    if not (row.get('opaque_reasoning_replay') or guarded):
        for item in history:
            token = item.get('encrypted_content') if isinstance(item, dict) else None
            if isinstance(token, str) and token.startswith(GUARDED_REFERENCE_PREFIX):
                raise InferenceResponseError('continuation_invalid')
        return body
    restored = []
    owner = reasoning_owner(scope, row)
    resolved_bytes = 0
    private_kinds = ('reasoning', 'compaction') if guarded else ('reasoning',)
    prefix = GUARDED_REFERENCE_PREFIX if guarded else REASONING_REFERENCE_PREFIX
    for item in history:
        token = item.get('encrypted_content') if isinstance(item, dict) else None
        kind = item.get('type') if isinstance(item, dict) else None
        if not guarded and isinstance(token, str) and token.startswith(GUARDED_REFERENCE_PREFIX):
            raise InferenceResponseError('continuation_invalid')
        if isinstance(token, str) and token.startswith(prefix):
            match = re.fullmatch(r'([a-f0-9]{32})\.([a-f0-9]{64})\.([a-f0-9]{64})',
                                 token[len(prefix):])
            if kind not in private_kinds or not match:
                raise InferenceResponseError('continuation_invalid')
            record_id, digest, signature = match.groups()
            expected = continuation_signature(key, owner, record_id + '.' + digest, prefix)
            if not hmac.compare_digest(signature, expected):
                raise InferenceResponseError('continuation_invalid')
            if continuations is None:
                raise InferenceResponseError('continuation_unavailable')
            payload = continuations.get(record_id)
            if lease is not None:
                lease.take(len(payload) * resources.COPIES)
                lease.document(payload)
            resolved_bytes += len(payload)
            if resolved_bytes > CONTINUATION_HISTORY_BYTES:
                raise InferenceResponseError('continuation_history_limit', size=resolved_bytes,
                                             limit=CONTINUATION_HISTORY_BYTES)
            if not hmac.compare_digest(hashlib.sha256(payload).hexdigest(), digest):
                raise InferenceResponseError('continuation_invalid')
            try:
                value = json.loads(payload)
            except (ValueError, RecursionError) as exc:
                raise InferenceResponseError('continuation_invalid') from exc
            if (not isinstance(value, dict) or set(value) != {'owner', 'wire_id', 'item'}
                    or value['owner'] != owner or not isinstance(value['item'], dict)
                    or value['item'].get('type') != kind
                    or item.get('id') not in (None, '', value['wire_id'])):
                raise InferenceResponseError('continuation_invalid')
            restored.append(value['item'])
            continue
        if guarded and kind in private_kinds:
            raise InferenceResponseError('continuation_invalid')
        if not isinstance(token, str) or not token.startswith(REASONING_REPLAY_PREFIX):
            if row.get('upstream_api') == 'chat_completions' and isinstance(item, dict) and item.get('type') == 'reasoning':
                raise ValueError('Chat continuation requires signed reasoning replay')
            restored.append(item)
            continue
        if item.get('type') != 'reasoning' or len(token) > INLINE_TOKEN_CHARS:
            raise ValueError('invalid opaque reasoning replay')
        parts = token[len(REASONING_REPLAY_PREFIX):].split('.')
        if len(parts) != 2: raise ValueError('invalid opaque reasoning replay')
        encoded, signature = parts
        if not re.fullmatch(r'[0-9a-f]{64}', signature): raise ValueError('invalid opaque reasoning replay')
        expected = hmac.digest(key.encode(), (REASONING_REPLAY_PREFIX + encoded).encode(), 'sha256').hex()
        if not hmac.compare_digest(signature, expected): raise ValueError('invalid opaque reasoning replay')
        try:
            value = json.loads(base64.b64decode(encoded + '=' * (-len(encoded) % 4), altchars=b'-_', validate=True))
        except (ValueError, UnicodeError) as error:
            raise ValueError('invalid opaque reasoning replay') from error
        if (not isinstance(value, dict) or set(value) != {'owner', 'wire_id', 'item'}
                or not isinstance(value['item'], dict) or value['item'].get('type') != 'reasoning'
                or item.get('id') not in (None, '', value['wire_id'])):
            raise ValueError('invalid opaque reasoning replay')
        if value['owner'] != owner: raise ValueError('reasoning replay scope mismatch')
        restored.append(value['item'])
    return {**body, 'input': restored}


def capture_history_shape(body):
    if not ERROR_DIAGNOSTICS: return
    inputs = body.get('input', [])
    if not isinstance(inputs, list): return
    kinds = {'message', 'reasoning', 'function_call', 'function_call_output'}
    roles = {'system', 'developer', 'user', 'assistant'}
    rows = []
    for item in inputs[:100]:
        if not isinstance(item, dict):
            rows.append({'type': 'other'})
            continue
        summary = item.get('summary', [])
        rows.append({'type': item.get('type') if item.get('type') in kinds else 'other',
                     'role': item.get('role') if item.get('role') in roles else None,
                     'summary_parts': len(summary) if isinstance(summary, list) else None,
                     'encrypted': isinstance(item.get('encrypted_content'), str),
                     'call': hashlib.sha256(item['call_id'].encode()).hexdigest()[:12]
                     if isinstance(item.get('call_id'), str) else None})
    try:
        line = json.dumps({'kind': 'history_shape', 'items': rows}) + '\n'
        with ERROR_LOG_LOCK:
            if ERROR_LOG.exists() and ERROR_LOG.stat().st_size + len(line.encode()) > 1024**2: return
            fd = os.open(ERROR_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, 'a') as stream: stream.write(line)
    except OSError: pass


def check_responses_images(body, accepts_images, *, accepts_tool_images=None):
    items = body.get('input')
    if not isinstance(items, list): return 0
    media_bytes = 0
    for item in items:
        # Inspect protocol content, not JSON inside tool arguments or opaque continuations.
        kind = item.get('type', 'message')
        tool_output = kind in ('function_call_output', 'custom_tool_call_output', 'computer_call_output')
        content = item.get('output' if tool_output else 'content')
        if kind in ('input_image', 'computer_screenshot'):
            parts = [item]
        else:
            parts = content if isinstance(content, list) else [content]
        for part in parts:
            if not isinstance(part, dict) or part.get('type') not in ('input_image', 'computer_screenshot'):
                continue
            permitted = accepts_tool_images if tool_output and accepts_tool_images is not None else accepts_images
            if not permitted:
                reason = 'tool_image_route' if tool_output and accepts_tool_images is not None else 'image_route'
                raise InferenceImageError(reason, 'Images are not approved for this route')
            if not tool_output and (kind != 'message' or item.get('role') != 'user'):
                raise InferenceImageError('image_input', 'Only users and tool results can supply images')
            inline_image(part, responses=True)
            media_bytes += len(part['image_url'])
    return media_bytes


def requesty_chat_request(body, *, accepts_images=False):
    return convert_chat_request(body, accepts_images=accepts_images)


def chat_media_bytes(translated):
    # Count only URLs emitted by the validating translator, never substrings in text or tool JSON.
    return sum(len(part['image_url']['url']) for message in translated['messages']
               if message['role'] == 'user' and isinstance(message.get('content'), list)
               for part in message['content'] if part.get('type') == 'image_url')


def capture_chat_shape(document):
    if not ERROR_DIAGNOSTICS or not isinstance(document, dict): return
    choices = document.get('choices')
    choice = choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {}
    message = choice.get('message') if isinstance(choice.get('message'), dict) else {}
    known = {'role', 'content', 'tool_calls', 'reasoning_content', 'reasoning_details', 'reasoning_signature', 'refusal', 'annotations', 'function_call'}
    record = {'kind': 'chat_response_shape', 'finish_reason': choice.get('finish_reason')
              if choice.get('finish_reason') in ('stop', 'tool_calls', 'length', 'content_filter', 'function_call') else 'unknown',
              'message_fields': sorted(set(message) & known), 'unexpected_fields': len(set(message) - known),
              'text_characters': len(message['content']) if isinstance(message.get('content'), str) else None,
              'reasoning_characters': len(message['reasoning_content']) if isinstance(message.get('reasoning_content'), str) else None,
              'tool_calls': len(message['tool_calls']) if isinstance(message.get('tool_calls'), list) else None}
    try:
        line = json.dumps(record) + '\n'
        with ERROR_LOG_LOCK:
            if ERROR_LOG.exists() and ERROR_LOG.stat().st_size + len(line.encode()) > 1024**2: return
            fd = os.open(ERROR_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, 'a') as stream: stream.write(line)
    except OSError: pass


def requesty_chat_response(document, *, upstream_model=''):
    capture_chat_shape(document)
    return convert_chat_response(document, upstream_model=upstream_model)


def checked_request(body, scope, *, output_cap=None, meter_only=False):
    if not isinstance(body, dict) or body.get("model") != scope["model"]: raise ValueError("model scope mismatch")
    if "effort" in scope and (not isinstance(body.get("reasoning"), dict)
                              or body["reasoning"].get("effort") != scope["effort"]):
        raise ValueError("reasoning scope mismatch")
    if any(body.get(field) is not None for field in ('previous_response_id', 'conversation', 'prompt')):
        raise ValueError("unqualified provider history reference")
    if any((value := body.get(field)) is not None and value is not False for field in ('background', 'store')):
        raise ValueError("provider persistence not enabled")
    if body.get('truncation') not in (None, 'disabled'):
        raise ValueError('automatic history truncation is not enabled')
    history = body.get('input')
    if isinstance(history, list):
        for item in history:
            if not isinstance(item, dict): raise ValueError('invalid Responses history item')
            kind = item.get('type')
            if kind == 'item_reference' or (kind is None and 'id' in item and set(item) <= {'type', 'id'}):
                raise ValueError("unqualified provider history reference")
            if kind in ('additional_tools', 'configuration_update'):
                # These input items can change signed reasoning settings or the reviewed tool catalog.
                raise ValueError('inline provider configuration is not enabled')
    elif history is not None and not isinstance(history, str):
        raise ValueError('invalid Responses history')
    # With no operator cap, let the provider choose unless the client explicitly
    # requested a positive token count. Never turn an omitted limit into null.
    limit = MAX_OUTPUT if output_cap is None else output_cap
    if "max_output_tokens" in body:
        maximum = body["max_output_tokens"]
        if type(maximum) is not int or maximum < 1 or (not meter_only and maximum > limit):
            raise ValueError("output allowance exceeds cap")
    elif not meter_only:
        body = {**body, "max_output_tokens": limit}
    def tool(row, depth=0):
        if not resources.ADAPTIVE and depth > 2: raise ValueError("nested tool namespaces exceed cap")
        if not isinstance(row, dict) or row.get("type") not in ("function", "custom", "namespace"):
            raise ValueError("provider-hosted tools are disabled")
        if row["type"] == "namespace":
            if not isinstance(row.get("tools"), list): raise ValueError("invalid namespace")
            if resources.too_many(len(row["tools"])): raise ValueError("namespace tool cap")
            for child in row["tools"]: tool(child, depth + 1)
    if not isinstance(body.get("tools", []), list) or resources.too_many(len(body.get("tools", []))): raise ValueError("invalid tools")
    for row in body.get("tools", []): tool(row)
    return {**body, "store": False, "background": False}


def upstream_request(body, row):
    # Routing is operator-owned; preserve opaque Responses history items unchanged.
    if any(field in body for field in ("provider", "models", "route", "transforms", "requesty")):
        raise ValueError("request cannot override operator routing")
    result = {**body, "model": row.get("upstream_model", row["model"])}
    if 'parallel_tool_calls' in row:
        result['parallel_tool_calls'] = row['parallel_tool_calls']
    if row.get("reasoning_effort") is not None:
        reasoning = body.get("reasoning") or {}
        if not isinstance(reasoning, dict): raise ValueError("invalid reasoning request")
        effort = row["reasoning_effort"]
        if "reasoning_efforts" in row:
            effort = reasoning.get("effort", effort)
            if effort not in row["reasoning_efforts"]: raise ValueError("reasoning effort is not approved for this route")
        result["reasoning"] = {**reasoning, "effort": effort}
    if row.get("provider") == "openrouter":
        result["provider"] = {"allow_fallbacks": row.get("endpoint_fallbacks", False), "require_parameters": True}
    return result


def scoped_upstream_request(body, scope, row, *, contract=None, meter_only=False):
    cap = contract.output_tokens if contract else row.get("max_output_tokens")
    result = upstream_request(checked_request(body, scope, output_cap=cap, meter_only=meter_only), row)
    if "effort" in scope and result.get("reasoning", {}).get("effort") != scope["effort"]:
        raise ValueError("route cannot preserve signed reasoning effort")
    if contract:
        result = checked_guarded_features(result, body, contract)
    return result


def checked_guarded_features(body, original, contract):
    reasoning = body.get("reasoning")
    if reasoning is not None and (not isinstance(reasoning, dict) or
            reasoning.get("effort") is not None and reasoning["effort"] not in contract.effort_levels):
        raise UnqualifiedFeature("reasoning_effort")
    text = body.get("text")
    if text is not None:
        fmt = text.get("format") if isinstance(text, dict) else text
        if fmt is not None and (not isinstance(fmt, dict)
                or fmt.get("type") != "text" and (fmt.get("type") != "json_schema" or not contract.structured_output)):
            raise UnqualifiedFeature("structured_output")
    context = body.get("context_management")
    history = body.get("input")
    if context not in (None, []) and (not contract.compaction or not isinstance(context, list)
            or len(context) != 1 or not isinstance(context[0], dict)
            or set(context[0]) != {"type", "compact_threshold"} or context[0]["type"] != "compaction"
            or type(context[0]["compact_threshold"]) is not int or context[0]["compact_threshold"] <= 0):
        raise UnqualifiedFeature("compaction")
    if not contract.compaction and isinstance(history, list) and any(item.get("type") == "compaction" for item in history):
        raise UnqualifiedFeature("compaction")
    parallel = original.get("parallel_tool_calls", True)
    if type(parallel) is not bool:
        raise ValueError("invalid Responses parallel tool setting")
    # Codex sends a transport default; the contract remains authoritative.
    return {**body, "parallel_tool_calls": contract.parallel_tools and parallel}


def incomplete_response_reason(document):
    if (document.get('object') != 'response' or document.get('status') != 'incomplete'
            or document.get('error') is not None or not isinstance(document.get('id'), str) or not document['id']):
        return None
    details = document.get('incomplete_details')
    reason = details.get('reason') if isinstance(details, dict) else None
    if reason == 'max_output_tokens': return 'output_limit'
    if reason == 'content_filter': return 'content_filter'
    return None


def completed_response_stream(document):
    """Frame a complete Responses object as SSE; never synthesize missing tool results."""
    if (not isinstance(document, dict) or document.get("object") != "response"
            or document.get("status") != "completed" or has_completion_blocker(document)
            or not isinstance(document.get("id"), str) or not document["id"]
            or not isinstance(document.get("output"), list) or resources.too_many(len(document["output"]))):
        raise ValueError("incomplete buffered response")
    items = []; ids = set(); calls = set(); nonce = uuid.uuid4().hex
    for index, original in enumerate(document["output"]):
        if not isinstance(original, dict): raise ValueError("invalid buffered item")
        # Requesty leaves reasoning-item status empty even in a completed reply.
        empty_reasoning = original.get("type") == "reasoning" and original.get("status") == ""
        if ((original.get("status") not in (None, "completed") and not empty_reasoning)
                or original.get("id") is not None and not isinstance(original["id"], str)):
            raise ValueError("incomplete buffered item")
        kind = original.get("type")
        if kind == 'compaction':
            content = original.get('encrypted_content')
            if not original.get('id') or not isinstance(content, str) or not content:
                raise ValueError('invalid buffered compaction item')
            item = original
        else:
            item = {**original, "id": original.get("id") or f"rost_item_{nonce}_{index}"}
        if not isinstance(item["id"], str) or item["id"] in ids: raise ValueError("duplicate buffered item")
        ids.add(item["id"])
        if item.get("type") == "message":
            parts = item.get("content")
            if item.get("role") == "assistant" and isinstance(parts, list) and any(
                    isinstance(part, dict) and part.get("type") == "refusal"
                    and isinstance(part.get("refusal"), str) and part["refusal"] for part in parts):
                usage = document.get('usage') if all(isinstance(output, dict)
                         and output.get('type') in ('message', 'reasoning') for output in document['output']) else None
                raise InferenceResponseError('response_refusal', terminal_usage=usage)
            if (item.get("role") != "assistant" or not isinstance(item.get("content"), list)
                    or any(not isinstance(part, dict) or part.get("type") != "output_text"
                           or not isinstance(part.get("text"), str) for part in item["content"])):
                raise ValueError("unsupported buffered message")
        elif item.get("type") == "function_call":
            if (not isinstance(item.get("call_id"), str) or not item["call_id"] or item["call_id"] in calls
                    or not isinstance(item.get("name"), str) or not item["name"]
                    or not isinstance(item.get("arguments"), str)):
                raise ValueError("invalid buffered function call")
            strict_object(item["arguments"])
            calls.add(item["call_id"])
        elif kind not in ('reasoning', 'compaction'): raise ValueError("unsupported buffered output")
        items.append(item)
    final = {**document, "output": items}; frames = []
    def event(kind, **fields):
        value = {"type": kind, "sequence_number": len(frames), **fields}
        frames.append((f"event: {kind}\ndata: " + json.dumps(value, allow_nan=False) + "\n\n").encode())
    event("response.created", response={**final, "status": "in_progress", "output": []})
    for index, item in enumerate(items):
        if item["type"] == "compaction":
            # The provider returned a complete opaque item, not an incremental payload.
            event("response.output_item.done", output_index=index, item=item)
            continue
        added = {**item, "status": "in_progress"}
        if item["type"] == "message": added["content"] = []
        if item["type"] == "function_call": added["arguments"] = ""
        event("response.output_item.added", output_index=index, item=added)
        if item["type"] == "message":
            for content_index, part in enumerate(item["content"]):
                event("response.output_text.delta", item_id=item["id"], output_index=index,
                      content_index=content_index, delta=part["text"])
        event("response.output_item.done", output_index=index, item=item)
    event("response.completed", response=final)
    size = sum(map(len, frames))
    if size > FRAMED_REPLY_LIMIT:
        raise InferenceResponseError('response_event_limit', size=size, limit=FRAMED_REPLY_LIMIT)
    return b"".join(frames)


def captured_sse_events(capture):
    """Yield only blank-line-terminated SSE frames without modifying the forwarded stream."""
    decoder = SSEDecoder(STREAM_REPLY_LIMIT)
    yield from decoder.feed(capture)
    decoder.finish()


def passthrough_terminal(capture, streaming):
    """Observe one validated terminal without changing the legacy forwarded bytes."""
    refusal_seen = other_item_seen = False
    refusal_done = {}

    def is_refusal(part):
        return isinstance(part, dict) and part.get('type') == 'refusal'

    def content_parts(item):
        content = item.get('content') if isinstance(item, dict) else None
        return content if isinstance(content, list) else ()

    def completed(document):
        output = document.get('output')
        output = output if isinstance(output, list) else []
        parts = {(i, j): (item.get('id'), part.get('refusal'))
                 for i, item in enumerate(output) for j, part in enumerate(content_parts(item)) if is_refusal(part)}
        if not parts:
            return None if refusal_seen else ('completed', document.get('usage'), None)
        if (other_item_seen or any(parts.get(key) != value for key, value in refusal_done.items())
                or any(output[i].get('type') != 'message' or not isinstance(item_id, str) or not item_id
                       or not isinstance(text, str) or not text.strip() for (i, _), (item_id, text) in parts.items())
                or any(not isinstance(item, dict) or item.get('type') not in ('reasoning', 'message')
                       or item.get('type') == 'message' and item.get('role') != 'assistant' for item in output)):
            return None
        return 'incomplete', document.get('usage'), response_error_details('content_filter')[0]

    def terminal(document, expected=None):
        if (not isinstance(document, dict) or document.get('object') != 'response'
                or not isinstance(document.get('id'), str) or not document['id']):
            return None
        status = document.get('status')
        if expected is not None and status != expected: return None
        if status == 'failed':
            reason = upstream_failure(None, document.get('error'))
            return 'failed', None, UPSTREAM_ERRORS[reason][1] if reason else 'INFERENCE_PROVIDER_FAILED'
        if document.get('error') is not None: return None
        if status == 'cancelled':
            return 'cancelled', None, 'INFERENCE_PROVIDER_CANCELLED'
        if status == 'completed':
            if has_completion_blocker(document): return None
            return completed(document)
        reason = incomplete_response_reason(document)
        if reason:
            return 'incomplete', document.get('usage'), response_error_details(reason)[0]
        return None

    try:
        # Preserve tolerance of a leading UTF-8 BOM, but not other encodings.
        if not streaming: return terminal(strict_object(capture.decode('utf-8-sig')))
        receipt = None
        response_id = None
        done = False
        for event_type, payload in captured_sse_events(capture):
            if done: return None
            if not event_type and payload == b'[DONE]':
                done = True
                continue
            if receipt is not None: return None
            event = strict_object(payload)
            kind = event.get('type')
            if not isinstance(kind, str) or event_type and event_type != kind.encode('utf-8'):
                return None
            if kind == 'error':
                if not is_responses_error(event): return None
                reason = upstream_failure(None, event)
                receipt = 'failed', None, UPSTREAM_ERRORS[reason][1] if reason else 'INFERENCE_PROVIDER_FAILED'
                continue
            if not kind.startswith('response.'):
                return None
            if kind in ('response.refusal.delta', 'response.refusal.done'):
                refusal_seen = True
                if kind == 'response.refusal.done':
                    position = (event.get('output_index'), event.get('content_index'))
                    item_id, text = event.get('item_id'), event.get('refusal')
                    if (any(type(index) is not int or index < 0 for index in position) or position in refusal_done
                            or not isinstance(item_id, str) or not item_id or not isinstance(text, str)):
                        return None
                    refusal_done[position] = (item_id, text)
            elif kind in ('response.content_part.added', 'response.content_part.done'):
                refusal_seen |= is_refusal(event.get('part'))
            elif kind in ('response.output_item.added', 'response.output_item.done'):
                item = event.get('item')
                refusal_seen |= any(is_refusal(part) for part in content_parts(item))
                other_item_seen |= not isinstance(item, dict) or item.get('type') not in ('reasoning', 'message')
            if kind in ('response.created', 'response.completed', 'response.incomplete', 'response.failed', 'response.cancelled'):
                response = event.get('response')
                identifier = response.get('id') if isinstance(response, dict) else None
                if not isinstance(identifier, str) or not identifier: return None
                if kind == 'response.created':
                    if response_id is not None: return None
                    response_id = identifier
                else:
                    if response_id is not None and identifier != response_id: return None
                    receipt = terminal(response, expected=kind.removeprefix('response.'))
                    if receipt is None: return None
        return receipt
    except (ValueError, RecursionError):
        return None


def passthrough_receipt(capture, streaming):
    terminal = passthrough_terminal(capture, streaming)
    if terminal is None: return None
    outcome, usage, _ = terminal
    if outcome == 'completed': return 'transport_completed', usage
    if outcome == 'incomplete': return 'provider_terminal_rejected', usage
    return None


def passthrough_usage(capture, streaming):
    receipt = passthrough_receipt(capture, streaming)
    return receipt[1] if receipt is not None else None


def response_error_details(reason):
    return {
        'output_limit': ('INFERENCE_OUTPUT_LIMIT', 'The model reached its output limit before completing its reply.'),
        'content_filter': ('INFERENCE_RESPONSE_FILTERED', 'The model service did not deliver a complete reply.'),
        'chat_refusal': ('INFERENCE_RESPONSE_FILTERED', 'The model service did not deliver a complete reply.'),
        'response_refusal': ('INFERENCE_RESPONSE_FILTERED', 'The model service did not deliver a complete reply.'),
        'response_body_limit': ('INFERENCE_REPLY_BYTES', 'The model reply exceeded the gateway response size limit.'),
        'response_event_limit': ('INFERENCE_REPLY_BYTES', 'The model reply exceeded the gateway response size limit.'),
        'continuation_encoding': ('INFERENCE_RESPONSE_INVALID', 'The model reply could not be saved for continuation.'),
        'continuation_record_limit': ('INFERENCE_RESPONSE_INVALID', 'The model reply exceeds the continuation size limit.'),
        'continuation_history_limit': ('INFERENCE_CONTEXT_BYTES', 'The restored chat history exceeds the continuation limit.'),
        'continuation_capacity': ('INFERENCE_RESPONSE_INVALID', 'Private continuation storage is full. Contact the operator before retrying.'),
        'continuation_unavailable': ('INFERENCE_RESPONSE_INVALID', 'Private continuation storage is unavailable.'),
        'continuation_missing': ('INFERENCE_RESPONSE_INVALID', 'A saved chat continuation could not be found. Contact the operator before retrying.'),
        'continuation_invalid': ('INFERENCE_RESPONSE_INVALID', 'A saved chat continuation could not be verified.'),
    }.get(reason, ('INFERENCE_RESPONSE_INVALID', 'The model service returned an unusable reply.'))


def handler(routes, key, ledger, continuations=None, *, guarded_transport=open_guarded, guarded_contracts=(),
            timing_samples=None, offline_qualification=False):
    meter_only = ledger is not None and ledger.meter_only
    if (meter_only or resources.ADAPTIVE) and guarded_contracts:
        raise ValueError("guarded routes require their qualified output and budget settings")
    # A private, explicitly bound contract is the only way to expose a guarded session alias.
    if offline_qualification and (len(routes) != 1 or len(guarded_contracts) != 1
                                  or guarded_transport is open_guarded):
        raise ValueError("offline qualification requires one route and an injected fixture transport")
    active = {name: (row, None) for name, row in routes.items() if row["enabled"] and not row.get("guarded_responses")}
    bound = set()
    for contract in guarded_contracts:
        if not isinstance(contract, GuardedContract) or ledger is None:
            raise ValueError("guarded route contract and ledger required")
        if contract.probe_only != offline_qualification:
            raise ValueError("offline probe and qualified route contracts cannot be interchanged")
        row = routes.get(contract.model)
        if (row is None or contract.model in bound or contract.session_model in routes
                or contract.session_model in active or (offline_qualification and row["enabled"] is not False)
                or contract.output_tokens != row.get("max_output_tokens", MAX_OUTPUT)):
            raise ValueError("missing or conflicting guarded session route")
        contract.check_binding(row, {**guarded_runtime_profile(), "budget": ledger.model_limits.get(contract.model, {})})
        active[contract.session_model] = (row, contract)
        bound.add(contract.model)
    slots = threading.BoundedSemaphore(8)
    terminals = TerminalReceipts(ledger.connect, lambda: time.time()) if ledger is not None else None
    activity = RequestActivity(lambda: time.monotonic(), terminals)
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        def log_message(self, *_args): pass
        def error(self, status, retry_after=None, response_reason=None, public_error=None):
            if public_error:
                code, message = public_error
                body = json.dumps({"error": {"message": f"{code}: {message}",
                                             "type": "gateway_error", "code": code}}).encode()
            elif response_reason in InferenceResponseError.reasons:
                code, message = response_error_details(response_reason)
                # Codex forwards this message but can discard the separate error code.
                body = json.dumps({"error": {"message": f"{code}: {message}", "type": "invalid_response_error",
                                             "code": code}}).encode()
            elif status == 429:
                body = b'{"error":{"message":"Inference quota cooldown; wait before retrying.","type":"rate_limit_error","code":"INFERENCE_COOLDOWN"}}'
            elif status == 503:
                body = b'{"error":{"message":"Inference service temporarily unavailable; check owned jobs before retrying.","type":"server_error","code":"INFERENCE_UNAVAILABLE"}}'
            elif status == 402:
                body = b'{"error":{"message":"Inference credits or spending limits rejected this request; operator review required. No job retry was made.","type":"billing_error","code":"INFERENCE_CREDITS"}}'
            elif status == 413:
                body = b'{"error":{"message":"Inference context length exceeds the request byte limit. Use a shorter follow-up and check any existing Rost job before retrying.","type":"invalid_request_error","code":"INFERENCE_CONTEXT_BYTES"}}'
            else: body = b'{"error":"Inference route unavailable or allowance denied"}'
            self.send_response(status); self.send_header("Content-Type", "application/json")
            if getattr(self, "inference_request_id", None):
                # Keep receipt-bearing errors EOF-delimited: the terminal
                # receipt is persisted in do_POST's finally block before close.
                self.send_header("X-Rost-Inference-Request-Id", self.inference_request_id)
            else:
                self.send_header("Content-Length", str(len(body)))
            if retry_after is not None: self.send_header("Retry-After", str(retry_after))
            self.end_headers()
            self.wfile.write(body)
        def upstream_error(self, reason, headers=None):
            status, code, message = UPSTREAM_ERRORS[reason]
            retry = retry_after_seconds(headers) if reason in ('rate_limit', 'unavailable', 'timeout') else None
            self.error(status, retry, public_error=(code, message))
        def do_GET(self):
            exact = re.fullmatch(r"/v2/status/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})", self.path)
            if self.path in ("/v1/status", "/v2/status") or exact:
                self.connection.settimeout(3)
                token = self.headers.get("Authorization", "")
                try:
                    if not token.startswith("Bearer "): raise ValueError("missing capability")
                    token = token[7:]
                    scope = capability(token, key)
                    if scope["model"] not in active:
                        raise ValueError("route disabled")
                    code = 200
                    result = (activity.status(token) if self.path == "/v1/status"
                              else activity.status_v2(token, exact[1] if exact else None))
                except (ValueError, TypeError, RecursionError):
                    code, result = 403, {"error": "Inference status is not authorized"}
                except sqlite3.Error:
                    code, result = 503, {"error": "Inference status is temporarily unavailable"}
                self.send_response(code); self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                if code == 200 and self.path == "/v1/status":
                    self.send_header("X-Rost-Inference-Status-Version", "2")
                self.end_headers(); self.wfile.write(json.dumps(result).encode())
                return
            if self.path != "/health": return self.error(404)
            self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok":true}')
        def do_POST(self):
            if self.path not in ("/v1/responses", "/v1/budget"): return self.error(404)
            if not slots.acquire(blocking=False):
                self.close_connection = True
                try:
                    discard_busy_upload(self)
                    self.error(429)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            sent = False; receipt = None; scope = {}; phase = "request"; started = time.monotonic()
            outcome, terminal_error = "outcome_unknown", None
            usage_settlement = None
            guarded = dispatched = False
            timing = None
            self.inference_request_id = None
            lease = resources.Lease()
            unread = False
            request_reason = "request_encoding"
            try:
                self.connection.settimeout(15)
                if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Encoding"): raise ValueError("unqualified encoding")
                request_reason = "request_length"
                size = int(self.headers.get("Content-Length", "0"))
                unread = True
                if size > SESSION_WIRE_BYTES: raise InferenceContextBytes(size, SESSION_WIRE_BYTES)
                if size <= 0: raise ValueError("invalid request body length")
                request_reason = "capability_rejected"
                token = self.headers.get("Authorization", "")
                if not token.startswith("Bearer "): raise ValueError("missing capability")
                if self.path == "/v1/budget":
                    if size > MAX_BODY: raise InferenceContextBytes(size)
                    scope = capability(token[7:], key, purpose="budget")
                    request_reason = "ledger_unavailable"
                    value = ledger.view(scope, [contract.model if contract else name
                                                for name, (_, contract) in active.items()])
                    for name, entry in zip(active, value["models"]):
                        entry["model"] = name
                    self.send_response(200); self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store"); self.end_headers()
                    self.wfile.write(json.dumps(value).encode()); return
                scope = capability(token[7:], key)
                request_reason = "route_unavailable"
                row, contract = active[scope["model"]]
                guarded = contract is not None
                accepts_images = 'image' in row.get('input_modalities', ['text'])
                media_enabled = (contract.user_images or contract.tool_images) if guarded else accepts_images
                if size > MAX_BODY and not media_enabled:
                    raise InferenceContextBytes(size)
                request_reason = "request_truncated"
                lease.take(size * resources.COPIES)
                unread = False
                raw = self.rfile.read(size)
                if len(raw) != size: raise ValueError("incomplete body")
                request_reason = "request_json"
                lease.document(raw)
                document = json.loads(raw)
                request_reason = "request_scope"
                body = scoped_upstream_request(document, scope, row, contract=contract, meter_only=meter_only)
                capture_history_shape(body)
                request_reason = "reasoning_history"
                body = restore_reasoning(body, scope, row, key, continuations, lease=lease)
                request_reason = "native_tools"
                body, native_allowed = native_tools(body, scope, meter_only=meter_only)
                if guarded and (native_allowed is None or body.get('stream') is not True
                        or type(body.get('parallel_tool_calls', True)) is not bool):
                    raise ValueError('guarded Responses requires a managed native stream')
                chat = row.get('upstream_api') == 'chat_completions'
                buffered = not guarded and (chat or native_allowed is not None or
                    row.get("buffered_responses", False) and body.get("stream") is True)
                if buffered: body = {**body, "stream": False}
                if chat:
                    request_reason = "chat_history"
                    request_body = requesty_chat_request(body, accepts_images=accepts_images)
                    media_bytes = chat_media_bytes(request_body)
                else:
                    request_reason = "responses_images"
                    if contract:
                        media_bytes = check_responses_images(body, contract.user_images, accepts_tool_images=contract.tool_images)
                    else:
                        media_bytes = check_responses_images(body, accepts_images)
                    request_body = body
                if size - media_bytes > MAX_BODY:
                    raise InferenceContextBytes(size - media_bytes)
                request_reason = "request_serialization"
                upstream_bytes = json.dumps(request_body, allow_nan=False).encode()
                lease.take(max(0, len(upstream_bytes) - size) * 2)
                if len(upstream_bytes) > SESSION_WIRE_BYTES:
                    raise InferenceContextBytes(len(upstream_bytes), SESSION_WIRE_BYTES)
                if chat and len(upstream_bytes) - media_bytes > CONTINUATION_HISTORY_BYTES:
                    raise InferenceResponseError('continuation_history_limit', size=len(upstream_bytes) - media_bytes,
                                                 limit=CONTINUATION_HISTORY_BYTES)
                request_reason = "ledger_unavailable"
                if contract:
                    receipt = ledger.reserve({**scope, "model": row["model"]}, output_tokens=body["max_output_tokens"],
                                             guarded_session_model=contract.session_model)
                else:
                    # Keep the legacy hold for ambiguous outcomes if enforcement
                    # resumes. It is not a wire limit; known usage settles as usual.
                    hold = row.get("max_output_tokens", MAX_OUTPUT) if meter_only else body["max_output_tokens"]
                    receipt = ledger.reserve(scope, output_tokens=hold)
                self.inference_request_id = receipt
                phase = "dispatch"
                route_id = hashlib.sha256(json.dumps([row["base_url"], row["credential_file"], row["model"]]).encode()).hexdigest()
                if timing_samples is not None:
                    mode = ("guarded_responses" if guarded else "legacy_chat" if chat else
                            "legacy_buffered_responses" if buffered else "legacy_direct_responses")
                    bucket = json.dumps([row["base_url"], row.get("upstream_model"), scope["model"]])
                    timing = RequestTiming(time.monotonic, started, hmac.digest(key.encode(), bucket.encode(), "sha256").hex(), mode)
                    timing.mark("queue")
                delay = ledger.pace(route_id, MIN_INTERVAL)
                deadline = time.monotonic() + delay + UPSTREAM_TIMEOUT
                activity.begin(token[7:], receipt, "queued" if delay else "connecting", deadline)
                wait_queue(delay, self.connection)
                if timing: timing.mark("queue_end")
                request_reason = "capability_rejected"
                capability(token[7:], key)
                request_reason = "credential_unavailable"
                secret = Path(row["credential_file"]).read_text().strip()
                if not secret or "\r" in secret or "\n" in secret: raise ValueError("credential unavailable")
                value = f"Bearer {secret}" if row["auth_header"] == "Authorization" else secret
                endpoint = '/chat/completions' if chat else '/responses'
                headers = {"Content-Type": "application/json", row["auth_header"]: value}
                if guarded: headers.update(Accept="text/event-stream", **{"Accept-Encoding": "identity"})
                request = urllib.request.Request(row["base_url"] + endpoint, upstream_bytes,
                    headers=headers, method="POST")
                phase = "provider_wait"
                remaining = min(UPSTREAM_TIMEOUT, deadline - time.monotonic())
                if remaining <= 0: raise TimeoutError("upstream allowance exhausted")
                def dispatch():
                    nonlocal dispatched
                    dispatched = True
                    if timing: timing.mark("dispatch")
                    activity.advance(receipt, "awaiting_event" if guarded else "connecting", dispatched=True)
                if guarded:
                    if timing: timing.mark("connect")
                    upstream = guarded_transport(request, absolute=deadline, limits=GUARDED_LIMITS,
                                                 peer=self.connection, on_dispatch=dispatch)
                else:
                    if peer_closed(self.connection): raise PeerClosed("client disconnected before dispatch")
                    dispatch()
                    upstream = open_legacy(request, absolute=deadline, timeout=remaining,
                                           peer=self.connection, opener_factory=urllib.request.build_opener)
                with upstream as response:
                    if timing: timing.mark("headers")
                    phase = "provider_read"
                    activity.advance(receipt, "awaiting_event")
                    length = declared_response_length(response.headers)
                    limit = BUFFERED_REPLY_LIMIT if buffered else STREAM_REPLY_LIMIT
                    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
                    if length is not None and length > limit:
                        raise InferenceResponseError('response_body_limit', size=length, limit=limit)
                    if length is not None:
                        lease.grow_reply(length)
                    if guarded:
                        content_type = response.headers.get('Content-Type', '').partition(';')[0].strip().lower()
                        if content_type != 'text/event-stream' or response.headers.get('Content-Encoding', 'identity').lower() != 'identity':
                            raise InferenceResponseError('response_stream')
                        def protect(item):
                            return protect_guarded_continuation(item, scope, row, key, continuations)
                        def error_code(error):
                            reason = upstream_failure(None, error)
                            return UPSTREAM_ERRORS[reason][1] if reason else 'INFERENCE_PROVIDER_FAILED'
                        def forward(frame):
                            nonlocal sent, phase
                            response.check()
                            phase = "publish"
                            if not sent:
                                self.send_response(200); self.send_header("Content-Type", "text/event-stream")
                                self.send_header("X-Rost-Inference-Request-Id", receipt)
                                self.send_header("Cache-Control", "no-store"); self.end_headers(); sent = True
                            self.wfile.write(frame); self.wfile.flush()
                        def provider_event(*, terminal):
                            response.progress(terminal=terminal)
                            if timing: timing.event(terminal=terminal)
                        history = body.get('input')
                        previous_calls = {item['call_id'] for item in history
                            if isinstance(item, dict) and item.get('type') in ('function_call', 'function_call_output')
                            and isinstance(item.get('call_id'), str)} if isinstance(history, list) else ()
                        adapter = GuardedResponses(model=request_body['model'], allowed=native_allowed,
                            parallel=body.get('parallel_tool_calls', True), protect=protect, upstream_error_code=error_code,
                            previous_calls=previous_calls, max_read=limit, max_hold=FRAMED_REPLY_LIMIT,
                            on_progress=provider_event, allow_compaction=contract.compaction,
                            cache_fields=tuple(field for field, approved in (
                                ("cached_tokens", contract.cache_reads),
                                ("cache_creation_input_tokens", contract.cache_writes)) if approved))
                        try:
                            while True:
                                phase = "provider_read"
                                chunk = response.read1(min(16384, limit - adapter.read_bytes + 1))
                                if not chunk: break
                                if adapter.read_bytes + len(chunk) > limit:
                                    raise InferenceResponseError('response_body_limit', size=adapter.read_bytes + len(chunk), limit=limit)
                                phase = "response_check"
                                for frame in adapter.feed(chunk):
                                    activity.advance(receipt, "streaming")
                                    forward(frame)
                                    phase = "response_check"
                            if length is not None and adapter.read_bytes != length: raise IncompleteRead(b'')
                            phase = "response_check"
                            terminal = adapter.finish()
                            if timing: timing.terminal = True
                        except InferenceResponseError:
                            raise
                        except (ValueError, RecursionError) as exc:
                            raise InferenceResponseError('response_stream') from exc
                        if terminal.outcome in ('completed', 'incomplete'):
                            status = 'transport_completed' if terminal.outcome == 'completed' else 'provider_terminal_rejected'
                            usage_settlement = (status, terminal.usage)
                        activity.advance(receipt, "publishing", publication="possible" if terminal.has_tools else "none")
                        if terminal.frames:
                            for frame in terminal.frames: forward(frame)
                        else:
                            if sent or terminal.outcome != "failed" or not terminal.code:
                                raise InferenceResponseError('response_stream')
                            status, code, message = next((detail for detail in UPSTREAM_ERRORS.values()
                                if detail[1] == terminal.code),
                                (502, 'INFERENCE_PROVIDER_FAILED', 'The upstream model request failed.'))
                            phase = "publish"
                            self.error(status, public_error=(code, message))
                        if terminal.has_tools: activity.advance(receipt, "publishing", publication="sent")
                        outcome = terminal.outcome
                        if terminal.code: terminal_error = ("upstream", "response_check", terminal.code)
                    elif buffered:
                        chunks = []; total = 0
                        while True:
                            chunk = read_reply_chunk(response, deadline, limit - total, self.connection)
                            if not chunk: break
                            total += len(chunk)
                            if total > limit:
                                raise InferenceResponseError('response_body_limit', size=total, limit=limit)
                            lease.grow_reply(total)
                            chunks.append(chunk)
                        if length is not None and total != length: raise IncompleteRead(b'')
                        phase = "response_check"
                        activity.advance(receipt, "checking_reply")
                        try:
                            raw_reply = b"".join(chunks)
                            lease.document(raw_reply)
                            document = strict_object(raw_reply.decode('utf-8-sig'))
                        except (ValueError, RecursionError) as exc:
                            raise InferenceResponseError('response_json') from exc
                        if chat or document.get('object') == 'response' and document.get('status') == 'failed':
                            reason = upstream_failure(None, document.get('error'))
                            if reason:
                                outcome = "failed" if reason in ('timeout', 'unavailable') else "rejected"
                                terminal_error = ("upstream", phase, UPSTREAM_ERRORS[reason][1])
                                capture_request_failure(None, phase, receipt, started, run_id=scope['run'],
                                                        upstream_reason=reason)
                                self.upstream_error(reason)
                                return
                        if chat: document = requesty_chat_response(document, upstream_model=row['upstream_model'])
                        elif document.get('object') == 'response' and document.get('status') == 'incomplete':
                            reason = incomplete_response_reason(document)
                            if reason:
                                if timing: timing.terminal = True
                                raise InferenceResponseError(reason, terminal_usage=document.get('usage'))
                            raise InferenceResponseError('response_stream')
                        if document.get('status') == 'completed' and has_completion_blocker(document):
                            raise InferenceResponseError('response_stream')
                        try:
                            native_output(document, native_allowed, row.get('parallel_tool_calls', True))
                        except (ValueError, AttributeError, TypeError) as exc:
                            raise InferenceResponseError('native_output') from exc
                        try:
                            document = wrap_reasoning(document, scope, row, key, continuations)
                        except InferenceResponseError:
                            raise
                        except (ValueError, KeyError, TypeError, RecursionError) as exc:
                            raise InferenceResponseError('reasoning_replay') from exc
                        try:
                            framed = completed_response_stream(document)
                        except InferenceResponseError:
                            raise
                        except (ValueError, TypeError, RecursionError) as exc:
                            raise InferenceResponseError('response_stream') from exc
                        if timing: timing.terminal = True
                        usage_settlement = ('transport_completed', document.get('usage'))
                        phase = "publish"
                        has_tools = any(item.get('type') == 'function_call' for item in document['output'])
                        activity.advance(receipt, "publishing", publication="possible" if has_tools else "none")
                        self.send_response(200); self.send_header("Content-Type", "text/event-stream")
                        self.send_header("X-Rost-Inference-Request-Id", receipt)
                        self.send_header("Cache-Control", "no-store"); self.end_headers(); sent = True
                        self.wfile.write(framed); self.wfile.flush()
                        activity.advance(receipt, "publishing", publication="sent" if has_tools else "none")
                        outcome = "completed"
                    else:
                        phase = "publish"
                        content_type = response.headers.get("Content-Type", "application/json")
                        self.send_response(200); self.send_header("Content-Type", content_type)
                        self.send_header("X-Rost-Inference-Request-Id", receipt)
                        self.send_header("Cache-Control", "no-store"); self.end_headers(); sent = True
                        total = 0; capture = bytearray()
                        while True:
                            phase = "provider_read"
                            chunk = read_reply_chunk(response, deadline, limit - total, self.connection)
                            if not chunk: break
                            total += len(chunk)
                            if total > limit:
                                raise InferenceResponseError('response_body_limit', size=total, limit=limit)
                            lease.grow_reply(total)
                            capture.extend(chunk)
                            phase = "publish"
                            if total == len(chunk): activity.advance(receipt, "streaming", publication="possible")
                            self.wfile.write(chunk); self.wfile.flush()
                        phase = "provider_read"
                        if length is not None and total != length: raise IncompleteRead(b'')
                        activity.advance(receipt, "checking_reply")
                        phase = "response_check"
                        parsed = passthrough_terminal(capture, content_type.partition(';')[0].strip().lower() == 'text/event-stream')
                        if parsed is not None:
                            if timing: timing.terminal = True
                            outcome, usage, code = parsed
                            if outcome in ('completed', 'incomplete'):
                                status = 'transport_completed' if outcome == 'completed' else 'provider_terminal_rejected'
                                usage_settlement = (status, usage)
                            if code: terminal_error = ("upstream", phase, code)
                        else:
                            terminal_error = ("protocol", "response_check", "INFERENCE_TERMINAL_MISSING_OR_INVALID")
            except resources.CapacityError:
                outcome = "outcome_unknown" if dispatched else "rejected"
                terminal_error = ("gateway", phase, "INFERENCE_UNAVAILABLE")
                if unread: discard_busy_upload(self)
                if not sent:
                    self.error(503, public_error=("INFERENCE_UNAVAILABLE", "Gateway capacity is temporarily unavailable."))
            except InferenceContextBytes as exc:
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                if unread and resources.ADAPTIVE: discard_busy_upload(self)
                self.error(413)
            except InferenceImageError as exc:
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                status, code, message = exc.public[exc.reason]
                self.error(status, public_error=(code, message))
            except UnqualifiedFeature as exc:
                capture_request_failure(InferenceRequestError("request_scope"), phase, receipt, started,
                                        run_id=scope.get("run"))
                message = {"reasoning_effort": "This reasoning level is not approved for the model route.",
                           "structured_output": "Structured output is not approved for the model route.",
                           "compaction": "Model-side compaction is not approved for the model route."}[str(exc)]
                self.error(403, public_error=("INFERENCE_REQUEST_INVALID", message))
            except InferenceQuotaDenied as exc:
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                self.error(422, public_error=("INFERENCE_BUDGET_LIMIT",
                           "This request exceeds the configured Rost inference usage allowance."))
            except InferenceResponseError as exc:
                outcome = "incomplete" if exc.reason in ('output_limit', 'content_filter') else "failed"
                terminal_error = ("protocol", phase, response_error_details(exc.reason)[0])
                if guarded and sent and exc.reason == 'response_stream':
                    outcome, terminal_error = "outcome_unknown", ("protocol", phase, "INFERENCE_TERMINAL_MISSING_OR_INVALID")
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                if exc.terminal_usage is not None:
                    usage_settlement = ('provider_terminal_rejected', exc.terminal_usage)
                if not sent:
                    if phase == "request" and exc.reason in {"continuation_invalid", "continuation_missing", "continuation_unavailable"}:
                        self.error(422, public_error=("INFERENCE_REQUEST_INVALID",
                                   "The gateway could not restore the saved model continuation."))
                    else: self.error(422, response_reason=exc.reason)
            except PacingDenied as exc:
                outcome, terminal_error = "rejected", ("gateway", phase, "INFERENCE_COOLDOWN")
                if receipt: ledger.settle(receipt, "pacing_denied_not_sent")
                if not sent: self.error(429, exc.retry_after)
            except PeerClosed as exc:
                outcome = "outcome_unknown" if dispatched else "cancelled"
                terminal_error = ("delivery", phase, "INFERENCE_DELIVERY_UNKNOWN" if dispatched else "INFERENCE_CLIENT_DISCONNECTED")
                if receipt and not dispatched: ledger.settle(receipt, "dispatch_rejected_not_sent")
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
            except DeadlineExpired as exc:
                outcome, terminal_error = "failed", ("upstream", exc.stage, UPSTREAM_ERRORS['timeout'][1])
                if receipt and not dispatched: ledger.settle(receipt, "dispatch_rejected_not_sent")
                capture_request_failure(exc, exc.stage, receipt, started, run_id=scope.get("run"), upstream_reason="timeout")
                if not sent: self.upstream_error("timeout")
            except (IncompleteRead, ssl.SSLEOFError) as exc:
                if isinstance(exc, IncompleteRead) or phase == "provider_read":
                    outcome, terminal_error = "outcome_unknown", ("protocol", phase, "INFERENCE_TERMINAL_MISSING_OR_INVALID")
                else:
                    outcome, terminal_error = "failed", ("upstream", phase, UPSTREAM_ERRORS['unavailable'][1])
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                if not sent: self.upstream_error("unavailable")
            except urllib.error.HTTPError as exc:
                with exc:
                    reason = upstream_failure(exc.code, read_upstream_error(exc) if exc.code in ERROR_BODY_STATUSES else None)
                outcome = "failed" if reason in ('timeout', 'unavailable') else "rejected"
                terminal_error = ("upstream", phase, UPSTREAM_ERRORS[reason][1])
                capture_request_failure(exc, phase, receipt, started, exc.code, run_id=scope.get('run'),
                                        upstream_reason=reason)
                if receipt: ledger.settle(receipt, f"http_{exc.code}_rejected_no_retry")
                if not sent: self.upstream_error(reason, exc.headers)
            except (ValueError, TypeError, KeyError, OSError, HTTPException, RecursionError, sqlite3.Error) as exc:
                if phase in {"request", "dispatch"} and (
                        not isinstance(exc, OSError) or request_reason == "credential_unavailable"):
                    diagnostic = InferenceRequestError(request_reason)
                    code = ("INFERENCE_REQUEST_AUTH" if request_reason in diagnostic.authorization else
                            "INFERENCE_UNAVAILABLE" if request_reason in diagnostic.unavailable else
                            "INFERENCE_REQUEST_INVALID")
                    outcome, terminal_error = "rejected", ("gateway", phase, code)
                    capture_request_failure(diagnostic, phase, receipt, started, run_id=scope.get("run"))
                    if receipt and phase == "dispatch":
                        try: ledger.settle(receipt, "dispatch_rejected_not_sent")
                        except sqlite3.Error: pass
                    if not sent:
                        if request_reason in diagnostic.authorization:
                            self.error(403, public_error=("INFERENCE_REQUEST_AUTH",
                                       "The inference request is not authorized for this connection."))
                        elif request_reason in diagnostic.unavailable:
                            self.error(503, public_error=("INFERENCE_UNAVAILABLE",
                                       "The inference service could not prepare the request."))
                        else:
                            # A valid session can receive an actionable classification, not its inputs.
                            self.error(403, public_error=("INFERENCE_REQUEST_INVALID",
                                       "The gateway rejected the model request before sending it."))
                    return
                if phase in ('provider_wait', 'provider_read') and isinstance(exc, (OSError, HTTPException)):
                    timeout = isinstance(exc, TimeoutError) or (
                        isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, TimeoutError))
                    reason = 'timeout' if timeout else 'unavailable'
                    outcome, terminal_error = "failed", ("upstream", phase, UPSTREAM_ERRORS[reason][1])
                    capture_request_failure(exc, phase, receipt, started, run_id=scope.get('run'), upstream_reason=reason)
                    if not sent: self.upstream_error(reason)
                    return
                if phase == "publish" and isinstance(exc, OSError):
                    outcome, terminal_error = "outcome_unknown", ("delivery", phase, "INFERENCE_DELIVERY_UNKNOWN")
                elif outcome == "outcome_unknown":
                    terminal_error = ("gateway", phase, "INFERENCE_UNAVAILABLE")
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get('run'))
                capture_local_error(exc)
                if not sent: self.error(503 if isinstance(exc, (OSError, sqlite3.Error)) else 403)
                # Never retry model/tool effects here.
            finally:
                try:
                    # Verified provider usage is independent of whether the client received the reply.
                    if receipt and usage_settlement is not None:
                        status, usage = usage_settlement
                        try:
                            measured = ledger.settle(receipt, status, usage)
                            if timing: timing.account(measured, usage)
                        except sqlite3.Error as exc:
                            capture_request_failure(exc, "usage_store", receipt, started, run_id=scope.get("run"))
                    if receipt: activity.finish(token[7:], receipt, outcome, terminal_error)
                except sqlite3.Error as exc:
                    capture_request_failure(exc, "receipt_store", receipt, started, run_id=scope.get("run"))
                finally:
                    try:
                        if timing is not None:
                            timing_samples.record(timing.done(outcome, terminal_error[1] if terminal_error else None))
                    finally:
                        lease.close()
                        slots.release(); self.close_connection = True
    return Handler


def main():
    os.umask(0o077)
    routes = load_routes(os.environ.get("ROST_ROUTES_FILE", "/etc/rost/routes.json"))
    budgets = json.loads(os.environ.get("ROST_MODEL_BUDGETS", "{}"))
    activation = configured_activation(os.environ, routes, budgets, guarded_runtime_profile(),
                                       default_output=MAX_OUTPUT)
    key = Path("/run/secrets/capability_key").read_text().strip()
    if len(key.encode()) < 32: raise ValueError("short signing key")
    ledger = Ledger("/state/inference.sqlite3", model_limits=budgets,
                    usage_mode=os.environ.get("ROST_INFERENCE_USAGE_MODE", "enforced"))
    continuations = Continuations("/state/continuations.sqlite3")
    contracts = activation.contracts if activation is not None else ()
    metrics = None
    if TIMING_DIAGNOSTICS:
        try:
            metrics = TimingSamples(lambda: sqlite3.connect(ledger.path, timeout=0.05, isolation_level=None))
        except sqlite3.Error:
            pass
    BoundedServer(("0.0.0.0", 8080),
                  handler(routes, key, ledger, continuations, guarded_contracts=contracts, timing_samples=metrics)).serve_forever()


class BoundedServer(ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self, *args, **kwargs):
        self.slots = threading.BoundedSemaphore(16)
        super().__init__(*args, **kwargs)
    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        request.settimeout(15)
        try: super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise
    def process_request_thread(self, request, client_address):
        try: super().process_request_thread(request, client_address)
        finally: self.slots.release()


if __name__ == "__main__": main()
