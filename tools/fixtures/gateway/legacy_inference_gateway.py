"""Finite, route-pinned Responses relay. Never a solver proxy or open URL proxy."""
from __future__ import annotations

import base64
from contextlib import closing
from email.utils import parsedate_to_datetime
import hashlib
import hmac
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import uuid

EFFORTS = frozenset(("minimal", "low", "medium", "high", "xhigh", "max", "ultra"))


def bounded_setting(name, default, minimum, maximum):
    value = os.environ.get(name, str(default))
    if not re.fullmatch(r"[0-9]+", value): raise ValueError("invalid inference limit")
    value = int(value)
    if not minimum <= value <= maximum: raise ValueError("inference limit out of range")
    return value


MAX_BODY = bounded_setting("ROST_INFERENCE_MAX_BODY_BYTES", 1024 * 1024, 64 * 1024, 2 * 1024 * 1024)
MAX_OUTPUT = bounded_setting("ROST_INFERENCE_MAX_OUTPUT_TOKENS", 8192, 16, 8192)
MAX_ROUTE_OUTPUT = 32_768
MIN_INTERVAL = bounded_setting("ROST_INFERENCE_MIN_INTERVAL_SECONDS", 0, 0, 120)
UPSTREAM_TIMEOUT = bounded_setting("ROST_INFERENCE_UPSTREAM_TIMEOUT_SECONDS", 300, 5, 300)
BUFFERED_REPLY_LIMIT = 1024**2
STREAM_REPLY_LIMIT = 16 * 1024**2
FRAMED_REPLY_LIMIT = 8 * 1024**2
ERROR_DIAGNOSTICS = bounded_setting("ROST_INFERENCE_ERROR_DIAGNOSTICS", 0, 0, 1)
ERROR_LOG = Path("/state/inference-errors-private.jsonl")
FAILURE_LOG = Path("/state/inference-failures.jsonl")
ERROR_LOG_LOCK = threading.Lock()
REASONING_REPLAY_PREFIX = 'rost-requesty-reasoning-v1.'
REASONING_REFERENCE_PREFIX = 'rost-requesty-reasoning-ref-v2.'
INLINE_REPLAY_BYTES = 65536
INLINE_TOKEN_CHARS = 90000
CONTINUATION_RECORD_BYTES = 4 * 1024**2
CONTINUATION_HISTORY_BYTES = 8 * 1024**2
CONTINUATION_BOT_BYTES = 128 * 1024**2
CONTINUATION_STORE_BYTES = 512 * 1024**2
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
    def __init__(self, size):
        super().__init__("input allowance exceeds cap")
        self.size = size


class InferenceQuotaDenied(ValueError):
    reasons = frozenset({"run_calls", "space_daily_calls", "model_daily_calls", "model_daily_output"})

    def __init__(self, reason, used, limit, requested=1):
        if reason not in self.reasons: raise ValueError("invalid quota diagnostic code")
        super().__init__(reason)
        self.reason = reason
        self.used = used
        self.limit = limit
        self.requested = requested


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


class InferenceResponseError(ValueError):
    reasons = frozenset({
        'response_json', 'chat_envelope', 'chat_choice', 'output_limit', 'content_filter',
        'chat_finish', 'chat_message', 'chat_refusal', 'response_refusal', 'chat_tool_batch', 'chat_tool_call',
        'chat_tool_arguments', 'native_output', 'reasoning_replay', 'response_stream',
        'response_body_limit', 'response_event_limit',
        'continuation_encoding', 'continuation_record_limit', 'continuation_history_limit',
        'continuation_capacity', 'continuation_unavailable', 'continuation_missing',
        'continuation_invalid',
    })

    def __init__(self, reason, *, size=None, limit=None, terminal_usage=None):
        if reason not in self.reasons: raise ValueError('invalid response diagnostic code')
        super().__init__(reason)
        self.reason = reason
        self.size = size
        self.limit = limit
        self.terminal_usage = terminal_usage


def capture_request_failure(error, phase, receipt, started, http_status=None, *, run_id=None, upstream_reason=None):
    # Always retain payload-free correlation, even when raw diagnostics are off.
    timeout = isinstance(error, TimeoutError) or (
        isinstance(error, urllib.error.URLError) and isinstance(error.reason, TimeoutError))
    category = "http_rejection" if http_status is not None else "timeout" if timeout else (
        "transport" if isinstance(error, (OSError, HTTPException)) else "request_or_response_invalid")
    phases = {"request", "dispatch", "provider_wait", "provider_read", "response_check", "publish"}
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
        record.update(reason="context_bytes", limit_bytes=MAX_BODY)
        if 0 < error.size <= 2**31 - 1: record["declared_bytes"] = error.size
    if isinstance(error, InferenceQuotaDenied):
        record.update(category="budget_rejected", reason=error.reason, used=error.used,
                      limit=error.limit, requested=error.requested)
    if isinstance(error, InferenceRequestError):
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
        raw = error.read(16385)
        document = json.loads(raw) if len(raw) <= 16384 else None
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


def read_reply_chunk(response, deadline, remaining):
    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
    chunk = response.read1(min(16384, remaining + 1))
    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
    return chunk


class PacingDenied(ValueError):
    def __init__(self, retry_after):
        self.retry_after = max(1, min(3600, math.ceil(retry_after)))
        super().__init__("inference quota queue is full")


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


def native_tools(body, scope):
    """Only host-dispatched tools; native builtins cannot bypass workspace gates."""
    if 'nativeLane' not in scope: return body, None
    allowed = {'update_plan', 'request_user_input'}
    if scope['nativeLane'] != 'execute':
        allowed |= {'rakazo__workspace_read', 'rakazo__workspace_list', 'rakazo__ask_user', 'rakazo__ask_form'}
    tools = []
    for tool in body.get('tools', []):
        if tool.get('type') != 'function': raise ValueError('Native lane requires flat dispatched functions')
        name = tool.get('name', '')
        if name in allowed or scope['nativeLane'] == 'execute' and name.startswith('rakazo__'):
            tools.append(tool)
    result={**body, 'tools': tools}
    if scope['nativeLane']=='helper':result['max_output_tokens']=min(result.get('max_output_tokens',1024),1024)
    return result, {t['name'] for t in tools}


def native_output(document, allowed, parallel_tool_calls=True):
    if allowed is None: return
    if not isinstance(document, dict) or not isinstance(document.get('output'), list): raise ValueError('Invalid native response')
    if parallel_tool_calls is False and sum(item.get('type') == 'function_call' for item in document['output']) > 1:
        raise ValueError('parallel tool calls disabled')
    for item in document['output']:
        if item.get('type') == 'function_call':
            if item.get('name') not in allowed: raise ValueError('Undeclared native tool response')
        elif item.get('type') not in ('message', 'reasoning', 'compaction'):
            raise ValueError('Undeclared native response item')


def reasoning_owner(scope, row):
    return [scope[field] for field in ('space', 'user', 'bot', 'model')] + [
        row['base_url'], row['upstream_model'], row.get('upstream_api', 'responses')]


class Continuations:
    """Private gateway state; checkpoint references are never automatically evicted."""

    def __init__(self, path):
        self.path = Path(path).absolute()
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(fd)
        mode = self.path.lstat()
        if (not stat.S_ISREG(mode.st_mode) or mode.st_uid != os.getuid()
                or mode.st_nlink != 1 or mode.st_mode & 0o077):
            raise ValueError('unsafe private continuation database')
        with closing(self.connect()) as db:
            db.executescript(
                "CREATE TABLE IF NOT EXISTS continuations ("
                "id TEXT PRIMARY KEY, bot TEXT NOT NULL, size INTEGER NOT NULL CHECK(size=length(payload)), "
                "payload BLOB NOT NULL);"
                "CREATE INDEX IF NOT EXISTS continuations_by_bot ON continuations(bot);"
            )

    def connect(self):
        return sqlite3.connect(self.path.as_uri() + '?mode=rw', uri=True, timeout=5, isolation_level=None)

    def put(self, owner, payload):
        size = len(payload)
        if size > CONTINUATION_RECORD_BYTES:
            raise InferenceResponseError('continuation_record_limit', size=size, limit=CONTINUATION_RECORD_BYTES)
        record_id = uuid.uuid4().hex
        bot = hashlib.sha256(json.dumps([owner[0], owner[2]], separators=(',', ':')).encode()).hexdigest()
        try:
            with closing(self.connect()) as db:
                db.execute("BEGIN IMMEDIATE")
                for query, params, limit in (
                    ("SELECT coalesce(sum(size),0) FROM continuations WHERE bot=?", (bot,), CONTINUATION_BOT_BYTES),
                    ("SELECT coalesce(sum(size),0) FROM continuations", (), CONTINUATION_STORE_BYTES),
                ):
                    occupied = db.execute(query, params).fetchone()[0]
                    if occupied + size > limit:
                        raise InferenceResponseError('continuation_capacity', size=size, limit=limit)
                db.execute("INSERT INTO continuations VALUES(?,?,?,?)", (record_id, bot, size, payload))
                db.commit()
        except sqlite3.Error as exc:
            raise InferenceResponseError('continuation_unavailable') from exc
        return record_id

    def get(self, record_id):
        try:
            with closing(self.connect()) as db:
                row = db.execute("SELECT payload FROM continuations WHERE id=? AND size BETWEEN 1 AND ?",
                                 (record_id, CONTINUATION_RECORD_BYTES)).fetchone()
        except sqlite3.Error as exc:
            raise InferenceResponseError('continuation_unavailable') from exc
        if row is None:
            raise InferenceResponseError('continuation_missing')
        if not isinstance(row[0], bytes):
            raise InferenceResponseError('continuation_invalid')
        return row[0]


def continuation_signature(key, owner, reference):
    signed = REASONING_REFERENCE_PREFIX + json.dumps([owner, reference], separators=(',', ':'))
    return hmac.digest(key.encode(), signed.encode(), 'sha256').hex()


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


def restore_reasoning(body, scope, row, key, continuations=None):
    if not row.get('opaque_reasoning_replay') or not isinstance(body.get('input'), list): return body
    restored = []
    owner = reasoning_owner(scope, row)
    resolved_bytes = 0
    for item in body['input']:
        token = item.get('encrypted_content') if isinstance(item, dict) else None
        if isinstance(token, str) and token.startswith(REASONING_REFERENCE_PREFIX):
            match = re.fullmatch(r'([a-f0-9]{32})\.([a-f0-9]{64})\.([a-f0-9]{64})',
                                 token[len(REASONING_REFERENCE_PREFIX):])
            if item.get('type') != 'reasoning' or not match:
                raise InferenceResponseError('continuation_invalid')
            record_id, digest, signature = match.groups()
            expected = continuation_signature(key, owner, record_id + '.' + digest)
            if not hmac.compare_digest(signature, expected):
                raise InferenceResponseError('continuation_invalid')
            if continuations is None:
                raise InferenceResponseError('continuation_unavailable')
            payload = continuations.get(record_id)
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
                    or value['item'].get('type') != 'reasoning'
                    or item.get('id') not in (None, '', value['wire_id'])):
                raise InferenceResponseError('continuation_invalid')
            restored.append(value['item'])
            continue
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


def chat_text(value, kinds=('input_text', 'output_text', 'text')):
    if value is None: return ''
    if isinstance(value, str): return value
    if (not isinstance(value, list) or any(not isinstance(part, dict)
            or part.get('type') not in kinds or not isinstance(part.get('text'), str) for part in value)):
        raise ValueError('Chat adapter requires text-only content')
    return ''.join(part['text'] for part in value)


def gemini_chat_model(model):
    return model.startswith(('vertex/gemini-', 'google/gemini-'))


def requesty_chat_request(body):
    """Translate explicit text/function Responses traffic, retaining complete assistant batches."""
    text = body.get('text')
    if text is not None and not isinstance(text, dict):
        raise ValueError('Invalid Chat text settings')
    format_settings = text.get('format') if text is not None else None
    if format_settings is not None and (not isinstance(format_settings, dict) or format_settings.get('type', 'text') != 'text'):
        raise ValueError('Chat adapter structured output is not qualified')
    reasoning = body.get('reasoning')
    if reasoning is not None and not isinstance(reasoning, dict):
        raise ValueError('Invalid Chat reasoning settings')
    if any(body.get(field) for field in ('conversation', 'prompt', 'context_management', 'max_tool_calls')):
        raise ValueError('Unsupported Chat adapter request feature')
    inputs = body.get('input', [])
    if isinstance(inputs, str): inputs = [{'role': 'user', 'content': inputs}]
    if not isinstance(inputs, list): raise ValueError('Invalid Chat adapter history')
    messages = []
    if body.get('instructions'):
        if not isinstance(body['instructions'], str): raise ValueError('Invalid Chat instructions')
        messages.append({'role': 'system', 'content': body['instructions']})
    gemini = gemini_chat_model(body['model'])
    pending = set(); seen_calls = set(); calls = []; texts = []; original = None
    tool_order = []; tool_results = {}

    def flush():
        nonlocal calls, texts, original, tool_order
        if not calls and not texts and original is None: return
        if pending: raise ValueError('Missing Chat tool results')
        text = ''.join(texts)
        if original is not None:
            expected = original.get('tool_calls') or []
            projected = {c['id']: {k: c[k] for k in ('id', 'type', 'function')} for c in expected}
            if ({c['id']: c for c in calls} != projected
                    or text != (original.get('content') or '')):
                raise ValueError('Chat assistant replay differs from signed original')
            message = original
        else:
            if calls: raise ValueError('Chat calls require their signed assistant batch')
            message = {'role': 'assistant', 'content': text}
        messages.append(message)
        batch = message.get('tool_calls') or []
        for call in batch:
            if call['id'] in seen_calls: raise ValueError('Duplicate Chat call ID')
            pending.add(call['id']); seen_calls.add(call['id'])
        if gemini: tool_order = [call['id'] for call in batch]
        calls = []; texts = []; original = None

    for item in inputs:
        if not isinstance(item, dict): raise ValueError('Invalid Chat history item')
        kind = item.get('type', 'message')
        if kind == 'reasoning':
            flush()
            if not isinstance(item.get('chat_message'), dict):
                raise ValueError('Chat continuation requires a fresh native session')
            original = item['chat_message']
        elif kind == 'function_call':
            arguments = item.get('arguments')
            if (not isinstance(item.get('call_id'), str) or not item['call_id']
                    or not isinstance(item.get('name'), str) or not item['name']
                    or not isinstance(arguments, str) or not isinstance(json.loads(arguments), dict)
                    or any(c['id'] == item['call_id'] for c in calls)):
                raise ValueError('Invalid Chat function call')
            calls.append({'id': item['call_id'], 'type': 'function',
                          'function': {'name': item['name'], 'arguments': arguments}})
        elif kind == 'function_call_output':
            flush()
            call_id = item.get('call_id')
            if not isinstance(call_id, str) or call_id not in pending:
                raise ValueError('Unmatched Chat tool result')
            pending.remove(call_id)
            message = {'role': 'tool', 'tool_call_id': call_id, 'content': chat_text(item.get('output'))}
            if gemini:
                # Tool execution may complete in a different order than the signed calls.
                tool_results[call_id] = message
                if not pending:
                    messages.extend(tool_results.pop(key) for key in tool_order)
            else: messages.append(message)
        elif kind == 'message' and item.get('role') == 'assistant':
            texts.append(chat_text(item.get('content')))
        elif kind == 'message' and item.get('role') in ('system', 'developer', 'user'):
            flush()
            if pending: raise ValueError('Missing Chat tool results')
            messages.append({'role': 'system' if item['role'] == 'developer' else item['role'],
                             'content': chat_text(item.get('content'))})
        else: raise ValueError('Unsupported Chat history item')
    flush()
    if pending: raise ValueError('Missing Chat tool results')
    tools = []
    for tool in body.get('tools', []):
        if tool.get('type') != 'function': raise ValueError('Chat adapter requires flat functions')
        tools.append({'type': 'function', 'function': {
            field: tool[field] for field in ('name', 'description', 'parameters', 'strict') if field in tool}})
    result = {'model': body['model'], 'messages': messages, 'stream': False,
              'max_tokens': body['max_output_tokens']}
    if tools: result['tools'] = tools
    for field in ('temperature', 'top_p', 'parallel_tool_calls'):
        if field in body: result[field] = body[field]
    if reasoning is not None and reasoning.get('effort') is not None:
        result['reasoning_effort'] = reasoning['effort']
    choice = body.get('tool_choice')
    if choice is not None:
        if choice in ('auto', 'none', 'required'): result['tool_choice'] = choice
        elif isinstance(choice, dict) and choice.get('type') == 'function' and isinstance(choice.get('name'), str):
            result['tool_choice'] = {'type': 'function', 'function': {'name': choice['name']}}
        else: raise ValueError('Unsupported Chat tool choice')
    return result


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


def chat_usage(usage, *, gemini):
    def count(value):
        return type(value) is int and 0 <= value <= 1_000_000_000

    if not isinstance(usage, dict): return None
    input_tokens, output_tokens = usage.get('prompt_tokens'), usage.get('completion_tokens')
    if not count(input_tokens) or not count(output_tokens): return None
    details = usage.get('completion_tokens_details')
    reasoning = details.get('reasoning_tokens') if isinstance(details, dict) else None
    if reasoning is not None and not count(reasoning): return None
    total = usage.get('total_tokens')
    if total is not None:
        if type(total) is not int: return None
        if gemini and reasoning and total == input_tokens + output_tokens + reasoning:
            # Google may report thought tokens outside Chat completion_tokens.
            output_tokens += reasoning
        elif total != input_tokens + output_tokens:
            return None
    elif gemini and reasoning:
        return None  # Without the total we cannot tell which convention the router used.
    if not count(output_tokens) or reasoning is not None and reasoning > output_tokens: return None

    result = {'input_tokens': input_tokens, 'output_tokens': output_tokens,
              'total_tokens': input_tokens + output_tokens}
    if reasoning is not None: result['output_tokens_details'] = {'reasoning_tokens': reasoning}
    details = usage.get('prompt_tokens_details')
    cached = details.get('cached_tokens') if isinstance(details, dict) else None
    if count(cached) and cached <= input_tokens: result['input_tokens_details'] = {'cached_tokens': cached}
    return result


def requesty_chat_response(document, *, upstream_model=''):
    gemini = gemini_chat_model(upstream_model)
    capture_chat_shape(document)
    if (not isinstance(document, dict) or document.get('error') or not isinstance(document.get('choices'), list)
            or len(document['choices']) != 1 or not isinstance(document.get('id'), str) or not document['id']):
        raise InferenceResponseError('chat_envelope')
    choice = document['choices'][0]
    if not isinstance(choice, dict): raise InferenceResponseError('chat_choice')
    finish = choice.get('finish_reason')
    usage = chat_usage(document.get('usage'), gemini=gemini)
    if finish == 'length': raise InferenceResponseError('output_limit', terminal_usage=usage)
    if finish == 'content_filter': raise InferenceResponseError('content_filter', terminal_usage=usage)
    if finish not in ('stop', 'tool_calls'): raise InferenceResponseError('chat_finish')
    message = choice.get('message')
    if not isinstance(message, dict): raise InferenceResponseError('chat_message')
    refusal = message.get('refusal')
    if refusal is not None and not isinstance(refusal, str): raise InferenceResponseError('chat_message')
    if refusal and finish == 'stop' and message.get('role') == 'assistant' and not message.get('tool_calls'):
        raise InferenceResponseError('chat_refusal', terminal_usage=usage)
    if refusal: raise InferenceResponseError('chat_refusal')
    # Null deprecated calls and empty annotations carry no replay or execution semantics.
    message = {k: v for k, v in message.items() if not (
        k == 'annotations' and (v is None or v == []) or k == 'function_call' and v is None)}
    if (message.get('role') != 'assistant'
            or set(message) - {'role', 'content', 'tool_calls', 'reasoning_content', 'reasoning_details', 'reasoning_signature', 'refusal'}
            or message.get('content') is not None and not isinstance(message['content'], str)
            or message.get('reasoning_content') is not None and not isinstance(message['reasoning_content'], str)
            or message.get('reasoning_details') is not None and not isinstance(message['reasoning_details'], list)
            or message.get('reasoning_signature') is not None and not isinstance(message['reasoning_signature'], str)):
        raise InferenceResponseError('chat_message')
    calls = message.get('tool_calls')
    if calls is None: calls = []
    if not isinstance(calls, list) or len(calls) > 256 or bool(calls) != (finish == 'tool_calls'):
        raise InferenceResponseError('chat_tool_batch')
    output = [{'type': 'reasoning', 'id': 'rost_chat_history_' + uuid.uuid4().hex,
               'summary': [], 'status': 'completed', 'chat_message': message}]
    ids = set()
    for call in calls:
        if (not isinstance(call, dict) or call.get('type') != 'function'
                or not isinstance(call.get('id'), str) or not call['id'] or call['id'] in ids
                or not {'id', 'type', 'function'} <= set(call)
                or set(call) - {'id', 'type', 'function', 'index', 'extra_content'}
                or 'index' in call and (type(call['index']) is not int or call['index'] < 0)
                or not isinstance(call.get('function'), dict)
                or set(call['function']) != {'name', 'arguments'}
                or not isinstance(call['function']['name'], str) or not call['function']['name']
                or not isinstance(call['function']['arguments'], str)):
            raise InferenceResponseError('chat_tool_call')
        if 'extra_content' in call:
            extra = call['extra_content']
            google = extra.get('google') if isinstance(extra, dict) and set(extra) == {'google'} else None
            signature = google.get('thought_signature') if isinstance(google, dict) and set(google) == {'thought_signature'} else None
            if (not gemini or not isinstance(signature, str) or not signature or not signature.isascii()
                    or not all('!' <= char <= '~' for char in signature)):
                raise InferenceResponseError('chat_tool_call')
        try:
            if not isinstance(json.loads(call['function']['arguments']), dict): raise ValueError()
        except (ValueError, RecursionError) as exc:
            raise InferenceResponseError('chat_tool_arguments') from exc
        ids.add(call['id'])
        output.append({'type': 'function_call', 'id': 'rost_chat_call_' + uuid.uuid4().hex,
                       'call_id': call['id'], **call['function'], 'status': 'completed'})
    if message.get('content'):
        output.append({'type': 'message', 'id': 'rost_chat_message_' + uuid.uuid4().hex,
                       'role': 'assistant', 'status': 'completed',
                       'content': [{'type': 'output_text', 'text': message['content'], 'annotations': []}]})
    return {'id': 'rost_chat_' + uuid.uuid4().hex, 'object': 'response', 'status': 'completed',
            'output': output, 'usage': usage,
            'error': None, 'model': document.get('model')}


def load_routes(path):
    document = json.loads(Path(path).read_text())
    if (not isinstance(document, dict) or set(document) != {"schema", "routes"}
            or document["schema"] not in ("rost/foundry-routes/v1", "rost/inference-routes/v2")
            or not isinstance(document["routes"], list) or not 1 <= len(document["routes"]) <= 4):
        raise ValueError("invalid route registry")
    extended = document["schema"] == "rost/inference-routes/v2"
    result = {}
    for row in document["routes"]:
        fields = {"model", "base_url", "credential_file", "auth_header", "enabled"}
        if extended: fields |= {"provider", "upstream_model", "reasoning_effort"}
        optional = {"endpoint_fallbacks", "buffered_responses", "reasoning_efforts", "input_modalities", "parallel_tool_calls", "opaque_reasoning_replay", "upstream_api", "max_output_tokens"} if extended else set()
        if not isinstance(row, dict) or not fields <= set(row) or set(row) - fields - optional: raise ValueError("invalid route")
        if "max_output_tokens" in row and (type(row["max_output_tokens"]) is not int
                or not 16 <= row["max_output_tokens"] <= MAX_ROUTE_OUTPUT):
            raise ValueError("invalid route output token budget")
        if "input_modalities" in row and row["input_modalities"] not in (["text"], ["text", "image"]):
            raise ValueError("invalid input modalities")
        if "endpoint_fallbacks" in row and type(row["endpoint_fallbacks"]) is not bool:
            raise ValueError("invalid endpoint failover setting")
        if any(not isinstance(row[field], str) for field in fields - {"enabled", "reasoning_effort"}):
            raise ValueError("invalid route field")
        url = urlsplit(row["base_url"])
        if (url.scheme != "https" or url.username or url.password or url.query or url.fragment
                or url.port not in (None, 443) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["model"])
                or row["model"] in result or type(row["enabled"]) is not bool
                or row["auth_header"] not in ("api-key", "Authorization")
                or not re.fullmatch(r"/run/secrets/[a-z0-9_-]+", row["credential_file"])):
            raise ValueError("unapproved route configuration")
        provider = row.get("provider", "azure")
        if 'upstream_api' in row and (row['upstream_api'] not in ('responses', 'chat_completions')
                or provider != 'requesty' or row.get('buffered_responses') is not True
                or row['upstream_api'] == 'chat_completions' and (row.get('opaque_reasoning_replay') is not True
                    or row.get('input_modalities', ['text']) != ['text'])):
            raise ValueError('Chat compatibility requires an explicit text-only buffered Requesty route with signed replay')
        if 'parallel_tool_calls' in row and (type(row['parallel_tool_calls']) is not bool
                or provider != 'requesty' or row.get('buffered_responses') is not True):
            raise ValueError('tool-call serialization requires an explicit buffered Requesty route')
        if 'opaque_reasoning_replay' in row and (type(row['opaque_reasoning_replay']) is not bool
                or provider != 'requesty' or row.get('buffered_responses') is not True):
            raise ValueError('opaque reasoning replay requires an explicit buffered Requesty route')
        if "buffered_responses" in row and (type(row["buffered_responses"]) is not bool
                or provider != "requesty"):
            raise ValueError("buffered Responses requires an explicit Requesty route")
        if row.get("endpoint_fallbacks") and provider != "openrouter":
            raise ValueError("endpoint failover requires an explicit OpenRouter route")
        if provider == "azure":
            if (not re.fullmatch(r"[a-z0-9-]+\.(?:openai|services\.ai)\.azure\.com", url.hostname or "")
                    or url.path != "/openai/v1"
                    or (extended and not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["upstream_model"]))):
                raise ValueError("unapproved Azure route")
        elif provider == "openrouter":
            if (url.hostname != "openrouter.ai" or url.path != "/api/v1" or row["auth_header"] != "Authorization"
                    or not re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]{1,128}", row["upstream_model"])):
                raise ValueError("unapproved OpenRouter route")
        elif provider == "requesty":
            if (url.hostname != "router.requesty.ai" or url.path != "/v1" or row["auth_header"] != "Authorization"
                    or not (re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_.-]{1,128}(?::flex)?", row["upstream_model"])
                            or row["upstream_model"] in ("gpt-6.1-sol", "azure/gpt-6.2-sol@eastus"))):
                raise ValueError("unapproved Requesty route")
        elif provider == "openai":
            if (url.hostname != "api.openai.com" or url.path != "/v1" or row["auth_header"] != "Authorization"
                    or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", row["upstream_model"])):
                raise ValueError("unapproved OpenAI route")
        else: raise ValueError("unapproved provider")
        if extended and row["reasoning_effort"] is not None and (not isinstance(row["reasoning_effort"], str) or row["reasoning_effort"] not in EFFORTS):
            raise ValueError("unapproved reasoning effort")
        selectable = row.get("reasoning_efforts")
        if "reasoning_efforts" in row and (not isinstance(selectable, list) or not 1 <= len(selectable) <= 7
                or any(not isinstance(level, str) or level not in EFFORTS for level in selectable)
                or len(set(selectable)) != len(selectable) or row.get("reasoning_effort") not in selectable):
            raise ValueError("invalid route reasoning capabilities")
        if selectable is None and provider != "openai" and row.get("reasoning_effort") in ("xhigh", "max", "ultra"):
            raise ValueError("reasoning effort is not qualified for this provider")
        if provider == "openai" and row["upstream_model"] == "gpt-6.1-sol" and (row["reasoning_effort"] == "minimal" or "minimal" in (selectable or [])):
            raise ValueError("GPT-6.1 Sol does not support minimal reasoning")
        result[row["model"]] = row
    if not result: raise ValueError("empty routes")
    return result


def checked_request(body, scope, *, output_cap=None):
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
    limit = MAX_OUTPUT if output_cap is None else output_cap
    maximum = body.get("max_output_tokens", limit)
    if type(maximum) is not int or not 1 <= maximum <= limit: raise ValueError("output allowance exceeds cap")
    def tool(row, depth=0):
        if depth > 2: raise ValueError("nested tool namespaces exceed cap")
        if not isinstance(row, dict) or row.get("type") not in ("function", "custom", "namespace"):
            raise ValueError("provider-hosted tools are disabled")
        if row["type"] == "namespace":
            if not isinstance(row.get("tools"), list): raise ValueError("invalid namespace")
            if len(row["tools"]) > 256: raise ValueError("namespace tool cap")
            for child in row["tools"]: tool(child, depth + 1)
    if not isinstance(body.get("tools", []), list) or len(body.get("tools", [])) > 256: raise ValueError("invalid tools")
    for row in body.get("tools", []): tool(row)
    return {**body, "max_output_tokens": maximum, "store": False, "background": False}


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


def scoped_upstream_request(body, scope, row):
    result = upstream_request(checked_request(body, scope, output_cap=row.get("max_output_tokens")), row)
    if "effort" in scope and result.get("reasoning", {}).get("effort") != scope["effort"]:
        raise ValueError("route cannot preserve signed reasoning effort")
    return result


def incomplete_response_reason(document):
    if (document.get('object') != 'response' or document.get('status') != 'incomplete'
            or document.get('error') or not isinstance(document.get('id'), str) or not document['id']):
        return None
    details = document.get('incomplete_details')
    reason = details.get('reason') if isinstance(details, dict) else None
    if reason == 'max_output_tokens': return 'output_limit'
    if reason == 'content_filter': return 'content_filter'
    return None


def completed_response_stream(document):
    """Frame a complete Responses object as SSE; never synthesize missing tool results."""
    if (not isinstance(document, dict) or document.get("object") != "response"
            or document.get("status") != "completed" or document.get("error")
            or not isinstance(document.get("id"), str) or not document["id"]
            or not isinstance(document.get("output"), list) or len(document["output"]) > 256):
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
                    or not isinstance(item.get("arguments"), str)
                    or not isinstance(json.loads(item["arguments"]), dict)):
                raise ValueError("invalid buffered function call")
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
    offset = 3 if capture.startswith(b'\xef\xbb\xbf') else 0
    data = bytearray()
    event_type = b''
    for ending in re.finditer(rb'\r\n|[\r\n]', capture):
        line = capture[offset:ending.start()]
        offset = ending.end()
        if not line:
            if data: yield event_type, data[:-1]
            data.clear()
            event_type = b''
        else:
            field, _, value = line.partition(b':')
            if value.startswith(b' '): value = value[1:]
            if field == b'data':
                data.extend(value)
                data.append(10)
            elif field == b'event': event_type = value
    if data or capture[offset:].partition(b':')[0] == b'data':
        raise ValueError('incomplete SSE frame')


def passthrough_receipt(capture, streaming):
    """Bill a single verified terminal reply without treating a rejected turn as successful."""
    def terminal(document, expected=None):
        if (not isinstance(document, dict) or document.get('object') != 'response' or document.get('error')
                or expected is not None and document.get('status') != expected):
            return None
        if document.get('status') == 'completed':
            return 'transport_completed', document.get('usage')
        if incomplete_response_reason(document):
            return 'provider_terminal_rejected', document.get('usage')
        return None

    try:
        if not streaming: return terminal(json.loads(capture))
        receipt = None
        response_id = None
        done = False
        for event_type, payload in captured_sse_events(capture):
            if done: return None
            if not event_type and payload == b'[DONE]':
                done = True
                continue
            if receipt is not None: return None
            event = json.loads(payload.decode('utf-8'))
            if not isinstance(event, dict): return None
            kind = event.get('type')
            if (not isinstance(kind, str) or not kind.startswith('response.')
                    or event_type and event_type != kind.encode('utf-8')):
                return None
            if kind in ('response.failed', 'response.cancelled'):
                return None
            if kind in ('response.created', 'response.completed', 'response.incomplete'):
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


def passthrough_usage(capture, streaming):
    receipt = passthrough_receipt(capture, streaming)
    return receipt[1] if receipt is not None else None


class Ledger:
    # Definitive terminal replies charge reported usage; unresolved or ambiguous
    # requests retain their full hold, regardless of whether tools were published.
    OUTPUT_CHARGE = """CASE
        WHEN status IN ('transport_completed','provider_terminal_rejected')
            AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
            THEN output_tokens
        WHEN status IN ('pacing_denied_not_sent','dispatch_rejected_not_sent') THEN 0
        ELSE output_reserved END"""
    def __init__(self, path, run_limit=128, daily_limit=1000, model_limits=None):
        self.path = str(path); self.run_limit = run_limit; self.daily_limit = daily_limit
        self.model_limits = model_limits or {}
        for model, limits in self.model_limits.items():
            if (not isinstance(model, str) or not isinstance(limits, dict) or set(limits) != {"calls", "output_tokens"}
                    or any(type(v) is not int or not 1 <= v <= 1_000_000_000 for v in limits.values())):
                raise ValueError("invalid per-user/model budget")
        with closing(self.connect()) as db:
            db.executescript("CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, space TEXT, user TEXT, run TEXT, day INTEGER, status TEXT);"
                             "CREATE INDEX IF NOT EXISTS by_run ON reservations(space,user,run);"
                             "CREATE INDEX IF NOT EXISTS by_day ON reservations(space,day);"
                             "CREATE TABLE IF NOT EXISTS pacing(route TEXT PRIMARY KEY, next_start REAL NOT NULL);")
            columns = {row[1] for row in db.execute("PRAGMA table_info(reservations)")}
            for name, kind in {"model": "TEXT", "output_reserved": "INTEGER NOT NULL DEFAULT 0",
                               "input_tokens": "INTEGER", "output_tokens": "INTEGER"}.items():
                if name not in columns: db.execute(f"ALTER TABLE reservations ADD COLUMN {name} {kind}")
            db.execute("CREATE INDEX IF NOT EXISTS by_user_model ON reservations(space,user,model,day)")
    def connect(self):
        return sqlite3.connect(self.path, timeout=5, isolation_level=None)
    def limits(self, model):
        return self.model_limits.get(model, {"calls": 1000, "output_tokens": 8_192_000})
    def reserve(self, scope, now=None, output_tokens=MAX_OUTPUT):
        if type(output_tokens) is not int or not 1 <= output_tokens <= MAX_ROUTE_OUTPUT: raise ValueError("invalid reservation")
        day = int(time.time() if now is None else now) // 86400
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            run = db.execute("SELECT count(*) FROM reservations WHERE space=? AND user=? AND run=?",
                             (scope["space"], scope["user"], scope["run"])).fetchone()[0]
            daily = db.execute("SELECT count(*) FROM reservations WHERE space=? AND day=?", (scope["space"], day)).fetchone()[0]
            if run >= self.run_limit: raise InferenceQuotaDenied("run_calls", run, self.run_limit)
            if daily >= self.daily_limit: raise InferenceQuotaDenied("space_daily_calls", daily, self.daily_limit)
            used = db.execute(f"SELECT count(*),coalesce(sum({self.OUTPUT_CHARGE}),0) FROM reservations WHERE space=? AND user=? AND model=? AND day=?",
                              (scope["space"], scope["user"], scope["model"], day)).fetchone()
            limits = self.limits(scope["model"])
            if used[0] >= limits["calls"]:
                raise InferenceQuotaDenied("model_daily_calls", used[0], limits["calls"])
            if used[1] + output_tokens > limits["output_tokens"]:
                raise InferenceQuotaDenied("model_daily_output", used[1], limits["output_tokens"], output_tokens)
            receipt = str(uuid.uuid4())
            db.execute("INSERT INTO reservations(id,space,user,run,day,status,model,output_reserved) VALUES(?,?,?,?,?,?,?,?)",
                       (receipt, scope["space"], scope["user"], scope["run"], day, "unknown", scope["model"], output_tokens))
            db.commit(); return receipt
    def settle(self, receipt, status, usage=None):
        known = (status in ('transport_completed', 'provider_terminal_rejected') and isinstance(usage, dict)
                 and all(type(usage.get(k)) is int and 0 <= usage[k] <= 1_000_000_000
                                               for k in ("input_tokens", "output_tokens")))
        if known and usage.get('total_tokens') is not None:
            known = (type(usage['total_tokens']) is int
                     and usage['total_tokens'] == usage['input_tokens'] + usage['output_tokens'])
        with closing(self.connect()) as db:
            output = usage["output_tokens"] if known else None
            db.execute("UPDATE reservations SET status=?,input_tokens=?,output_tokens=?,"
                       "output_reserved=max(output_reserved,coalesce(?,0)) WHERE id=? AND status='unknown'",
                       (status, usage["input_tokens"] if known else None, output, output, receipt))
    def view(self, scope, models, now=None):
        day = int(time.time() if now is None else now) // 86400
        result = []
        with closing(self.connect()) as db:
            for model in models:
                calls, reserved, known, inputs, outputs = db.execute(
                    f"SELECT count(*),coalesce(sum({self.OUTPUT_CHARGE}),0),count(input_tokens),sum(input_tokens),sum(output_tokens) "
                    "FROM reservations WHERE space=? AND user=? AND model=? AND day=?",
                    (scope["space"], scope["user"], model, day)).fetchone()
                result.append({"model": model, "calls": calls, "outputReserved": reserved,
                               "knownUsageCalls": known, "inputTokens": inputs, "outputTokens": outputs,
                               "limits": self.limits(model)})
        return {"day": day, "resetsAt": (day + 1) * 86400, "models": result}

    def pace(self, route, interval, now=None, max_wait=75):
        if type(interval) is not int or not 0 <= interval <= 120: raise ValueError("invalid pacing interval")
        now = time.time() if now is None else now
        if not math.isfinite(now) or not math.isfinite(max_wait) or not 0 <= max_wait <= 75:
            raise ValueError("invalid pacing clock or queue cap")
        if interval == 0: return 0
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("SELECT next_start FROM pacing WHERE route=?", (route,)).fetchone()
            start = max(now, previous[0] if previous else now)
            if not math.isfinite(start): raise ValueError("invalid persisted pacing state")
            if start - now > max_wait:
                db.rollback(); raise PacingDenied(start - now)
            db.execute("INSERT INTO pacing VALUES(?,?) ON CONFLICT(route) DO UPDATE SET next_start=excluded.next_start",
                       (route, start + interval))
            db.commit()
        return max(0, start - now)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs): return None


def handler(routes, key, ledger, continuations=None):
    slots = threading.BoundedSemaphore(8)
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"
        def log_message(self, *_args): pass
        def error(self, status, retry_after=None, response_reason=None, public_error=None):
            self.send_response(status); self.send_header("Content-Type", "application/json")
            if retry_after is not None: self.send_header("Retry-After", str(retry_after))
            self.end_headers()
            if public_error:
                code, message = public_error
                self.wfile.write(json.dumps({"error": {"message": f"{code}: {message}",
                                                       "type": "gateway_error", "code": code}}).encode())
            elif response_reason in InferenceResponseError.reasons:
                code, message = {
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
                }.get(response_reason, ('INFERENCE_RESPONSE_INVALID', 'The model service returned an unusable reply.'))
                # Codex forwards this message but can discard the separate error code.
                self.wfile.write(json.dumps({"error": {"message": f"{code}: {message}", "type": "invalid_response_error",
                                                       "code": code}}).encode())
            elif status == 429:
                self.wfile.write(b'{"error":{"message":"Inference quota cooldown; wait before retrying.","type":"rate_limit_error","code":"INFERENCE_COOLDOWN"}}')
            elif status == 503:
                self.wfile.write(b'{"error":{"message":"Inference service temporarily unavailable; check owned jobs before retrying.","type":"server_error","code":"INFERENCE_UNAVAILABLE"}}')
            elif status == 402:
                self.wfile.write(b'{"error":{"message":"Inference credits or spending limits rejected this request; operator review required. No job retry was made.","type":"billing_error","code":"INFERENCE_CREDITS"}}')
            elif status == 413:
                self.wfile.write(b'{"error":{"message":"Inference context length exceeds the request byte limit. Use a shorter follow-up and check any existing Rost job before retrying.","type":"invalid_request_error","code":"INFERENCE_CONTEXT_BYTES"}}')
            else: self.wfile.write(b'{"error":"Inference route unavailable or allowance denied"}')
        def upstream_error(self, reason, headers=None):
            status, code, message = UPSTREAM_ERRORS[reason]
            retry = retry_after_seconds(headers) if reason in ('rate_limit', 'unavailable', 'timeout') else None
            self.error(status, retry, public_error=(code, message))
        def do_GET(self):
            if self.path != "/health": return self.error(404)
            self.send_response(200); self.end_headers(); self.wfile.write(b'{"ok":true}')
        def do_POST(self):
            if self.path not in ("/v1/responses", "/v1/budget"): return self.error(404)
            if not slots.acquire(blocking=False): return self.error(429)
            sent = False; receipt = None; scope = {}; phase = "request"; started = time.monotonic()
            request_reason = "request_encoding"
            try:
                self.connection.settimeout(15)
                if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Encoding"): raise ValueError("unqualified encoding")
                request_reason = "request_length"
                size = int(self.headers.get("Content-Length", "0"))
                if size > MAX_BODY: raise InferenceContextBytes(size)
                if size <= 0: raise ValueError("invalid request body length")
                request_reason = "capability_rejected"
                token = self.headers.get("Authorization", "")
                if not token.startswith("Bearer "): raise ValueError("missing capability")
                if self.path == "/v1/budget":
                    scope = capability(token[7:], key, purpose="budget")
                    request_reason = "ledger_unavailable"
                    value = ledger.view(scope, [model for model, route in routes.items() if route["enabled"]])
                    self.send_response(200); self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store"); self.end_headers()
                    self.wfile.write(json.dumps(value).encode()); return
                scope = capability(token[7:], key)
                request_reason = "route_unavailable"
                row = routes.get(scope["model"])
                if not row or not row["enabled"]: raise ValueError("route disabled")
                request_reason = "request_truncated"
                raw = self.rfile.read(size)
                if len(raw) != size: raise ValueError("incomplete body")
                request_reason = "request_json"
                document = json.loads(raw)
                request_reason = "request_scope"
                body = scoped_upstream_request(document, scope, row)
                capture_history_shape(body)
                request_reason = "reasoning_history"
                body = restore_reasoning(body, scope, row, key, continuations)
                request_reason = "native_tools"
                body, native_allowed = native_tools(body, scope)
                chat = row.get('upstream_api') == 'chat_completions'
                buffered = chat or native_allowed is not None or row.get("buffered_responses", False) and body.get("stream") is True
                if buffered: body = {**body, "stream": False}
                request_reason = "chat_history"
                request_body = requesty_chat_request(body) if chat else body
                request_reason = "request_serialization"
                upstream_bytes = json.dumps(request_body, allow_nan=False).encode()
                if chat and len(upstream_bytes) > CONTINUATION_HISTORY_BYTES:
                    raise InferenceResponseError('continuation_history_limit', size=len(upstream_bytes),
                                                 limit=CONTINUATION_HISTORY_BYTES)
                request_reason = "ledger_unavailable"
                receipt = ledger.reserve(scope, output_tokens=body["max_output_tokens"])
                phase = "dispatch"
                route_id = hashlib.sha256(json.dumps([row["base_url"], row["credential_file"], row["model"]]).encode()).hexdigest()
                delay = ledger.pace(route_id, MIN_INTERVAL)
                if delay: time.sleep(delay)
                request_reason = "capability_rejected"
                capability(token[7:], key)
                request_reason = "credential_unavailable"
                secret = Path(row["credential_file"]).read_text().strip()
                if not secret or "\r" in secret or "\n" in secret: raise ValueError("credential unavailable")
                value = f"Bearer {secret}" if row["auth_header"] == "Authorization" else secret
                endpoint = '/chat/completions' if chat else '/responses'
                request = urllib.request.Request(row["base_url"] + endpoint, upstream_bytes,
                    headers={"Content-Type": "application/json", row["auth_header"]: value}, method="POST")
                deadline = time.monotonic() + UPSTREAM_TIMEOUT
                settlement, usage = 'transport_completed', None
                phase = "provider_wait"
                with urllib.request.build_opener(NoRedirect()).open(request, timeout=UPSTREAM_TIMEOUT) as response:
                    phase = "provider_read"
                    length = declared_response_length(response.headers)
                    limit = BUFFERED_REPLY_LIMIT if buffered else STREAM_REPLY_LIMIT
                    if time.monotonic() >= deadline: raise TimeoutError("upstream allowance exhausted")
                    if length is not None and length > limit:
                        raise InferenceResponseError('response_body_limit', size=length, limit=limit)
                    if buffered:
                        chunks = []; total = 0
                        while True:
                            chunk = read_reply_chunk(response, deadline, limit - total)
                            if not chunk: break
                            total += len(chunk)
                            if total > limit:
                                raise InferenceResponseError('response_body_limit', size=total, limit=limit)
                            chunks.append(chunk)
                        if length is not None and total != length: raise HTTPException('truncated upstream body')
                        phase = "response_check"
                        try:
                            document = json.loads(b"".join(chunks))
                            if not isinstance(document, dict): raise ValueError()
                        except (ValueError, RecursionError) as exc:
                            raise InferenceResponseError('response_json') from exc
                        if chat or document.get('object') == 'response' and document.get('status') == 'failed':
                            reason = upstream_failure(None, document.get('error'))
                            if reason:
                                capture_request_failure(None, phase, receipt, started, run_id=scope['run'],
                                                        upstream_reason=reason)
                                self.upstream_error(reason)
                                return
                        if chat: document = requesty_chat_response(document, upstream_model=row['upstream_model'])
                        elif document.get('object') == 'response' and document.get('status') == 'incomplete':
                            reason = incomplete_response_reason(document)
                            if reason: raise InferenceResponseError(reason, terminal_usage=document.get('usage'))
                            raise InferenceResponseError('response_stream')
                        usage = document.get("usage")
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
                        phase = "publish"
                        self.send_response(200); self.send_header("Content-Type", "text/event-stream")
                        self.send_header("Cache-Control", "no-store"); self.end_headers(); sent = True
                        self.wfile.write(framed); self.wfile.flush()
                    else:
                        phase = "publish"
                        content_type = response.headers.get("Content-Type", "application/json")
                        self.send_response(200); self.send_header("Content-Type", content_type)
                        self.send_header("Cache-Control", "no-store"); self.end_headers(); sent = True
                        total = 0; capture = bytearray()
                        while True:
                            phase = "provider_read"
                            chunk = read_reply_chunk(response, deadline, limit - total)
                            if not chunk: break
                            total += len(chunk)
                            if total > limit:
                                raise InferenceResponseError('response_body_limit', size=total, limit=limit)
                            capture.extend(chunk)
                            phase = "publish"
                            self.wfile.write(chunk); self.wfile.flush()
                        if length is not None and total != length: raise HTTPException('truncated upstream body')
                        parsed = passthrough_receipt(capture, content_type.partition(';')[0].strip().lower() == 'text/event-stream')
                        if parsed is not None: settlement, usage = parsed
                ledger.settle(receipt, settlement, usage)
            except InferenceContextBytes as exc:
                capture_request_failure(exc, phase, receipt, started)
                self.error(413)
            except InferenceQuotaDenied as exc:
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                self.error(422, public_error=("INFERENCE_BUDGET_LIMIT",
                           "This request exceeds the configured Rost inference usage allowance."))
            except InferenceResponseError as exc:
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get("run"))
                if receipt and exc.terminal_usage is not None:
                    try: ledger.settle(receipt, 'provider_terminal_rejected', exc.terminal_usage)
                    except sqlite3.Error as accounting_error:
                        capture_request_failure(accounting_error, phase, receipt, started, run_id=scope.get("run"))
                if not sent:
                    if phase == "request" and exc.reason in {"continuation_invalid", "continuation_missing", "continuation_unavailable"}:
                        self.error(422, public_error=("INFERENCE_REQUEST_INVALID",
                                   "The gateway could not restore the saved model continuation."))
                    else: self.error(422, response_reason=exc.reason)
            except PacingDenied as exc:
                if receipt: ledger.settle(receipt, "pacing_denied_not_sent")
                if not sent: self.error(429, exc.retry_after)
            except urllib.error.HTTPError as exc:
                with exc:
                    reason = upstream_failure(exc.code, read_upstream_error(exc) if exc.code in (400, 413, 422, 429) else None)
                capture_request_failure(exc, phase, receipt, started, exc.code, run_id=scope.get('run'),
                                        upstream_reason=reason)
                if receipt: ledger.settle(receipt, f"http_{exc.code}_rejected_no_retry")
                if not sent: self.upstream_error(reason, exc.headers)
            except (ValueError, TypeError, KeyError, OSError, HTTPException, RecursionError, sqlite3.Error) as exc:
                if phase in {"request", "dispatch"} and (
                        not isinstance(exc, OSError) or request_reason == "credential_unavailable"):
                    diagnostic = InferenceRequestError(request_reason)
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
                    capture_request_failure(exc, phase, receipt, started, run_id=scope.get('run'), upstream_reason=reason)
                    if not sent: self.upstream_error(reason)
                    return
                capture_request_failure(exc, phase, receipt, started, run_id=scope.get('run'))
                capture_local_error(exc)
                if not sent: self.error(503 if isinstance(exc, (OSError, sqlite3.Error)) else 403)
                # Ambiguous calls keep their reservation. Never retry model/tool effects here.
            finally: slots.release(); self.close_connection = True
    return Handler


def main():
    os.umask(0o077)
    routes = load_routes(os.environ.get("ROST_ROUTES_FILE", "/etc/rost/routes.json"))
    key = Path("/run/secrets/capability_key").read_text().strip()
    if len(key.encode()) < 32: raise ValueError("short signing key")
    ledger = Ledger("/state/inference.sqlite3", model_limits=json.loads(os.environ.get("ROST_MODEL_BUDGETS", "{}")))
    continuations = Continuations("/state/continuations.sqlite3")
    BoundedServer(("0.0.0.0", 8080), handler(routes, key, ledger, continuations)).serve_forever()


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
