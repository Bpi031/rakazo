"""Durable private continuation and usage storage for one gateway."""

from contextlib import closing
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import stat
import time
import uuid

from . import resources
from .errors import InferenceResponseError
from .rollback import initialize as initialize_guarded_admissions, record as record_guarded_admission
from .routes import MAX_ROUTE_OUTPUT
from .settings import MAX_OUTPUT


CONTINUATION_RECORD_BYTES = resources.buffer_bytes(4 * 1024**2)
CONTINUATION_BOT_BYTES = 128 * 1024**2
CONTINUATION_STORE_BYTES = 512 * 1024**2


class InferenceQuotaDenied(ValueError):
    reasons = frozenset({"run_calls", "space_daily_calls", "model_daily_calls", "model_daily_output"})

    def __init__(self, reason, used, limit, requested=1):
        if reason not in self.reasons: raise ValueError("invalid quota diagnostic code")
        super().__init__(reason)
        self.reason = reason
        self.used = used
        self.limit = limit
        self.requested = requested


class PacingDenied(ValueError):
    def __init__(self, retry_after):
        self.retry_after = max(1, min(3600, math.ceil(retry_after)))
        super().__init__("inference quota queue is full")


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
                bot_limit, store_limit = resources.disk_allowances(
                    self.path, size, CONTINUATION_BOT_BYTES, CONTINUATION_STORE_BYTES)
                for query, params, limit in (
                    ("SELECT coalesce(sum(size),0) FROM continuations WHERE bot=?", (bot,), bot_limit),
                    ("SELECT coalesce(sum(size),0) FROM continuations", (), store_limit),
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


class Ledger:
    # Definitive terminal replies charge reported usage; unresolved or ambiguous
    # requests retain their full hold, regardless of whether tools were published.
    OUTPUT_CHARGE = """CASE
        WHEN status IN ('transport_completed','provider_terminal_rejected')
            AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL
            THEN output_tokens
        WHEN status IN ('pacing_denied_not_sent','dispatch_rejected_not_sent') THEN 0
        ELSE output_reserved END"""
    def __init__(self, path, run_limit=128, daily_limit=1000, model_limits=None, *, usage_mode="enforced"):
        if usage_mode not in ("enforced", "meter_only"):
            raise ValueError("invalid inference usage mode")
        self.meter_only = usage_mode == "meter_only"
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
            initialize_guarded_admissions(db)
    def connect(self):
        return sqlite3.connect(self.path, timeout=5, isolation_level=None)
    def limits(self, model):
        # The existing usage API accepts nonnegative integers. Configured limits
        # must be positive, so a pair of zeroes uniquely identifies metering only.
        if self.meter_only: return {"calls": 0, "output_tokens": 0}
        return self.model_limits.get(model, {"calls": 1000, "output_tokens": 8_192_000})
    def _check_limits(self, db, scope, day, output_tokens):
        run = db.execute("SELECT count(*) FROM reservations WHERE space=? AND user=? AND run=?",
                         (scope["space"], scope["user"], scope["run"])).fetchone()[0]
        if run >= self.run_limit: raise InferenceQuotaDenied("run_calls", run, self.run_limit)
        daily = db.execute("SELECT count(*) FROM reservations WHERE space=? AND day=?", (scope["space"], day)).fetchone()[0]
        if daily >= self.daily_limit: raise InferenceQuotaDenied("space_daily_calls", daily, self.daily_limit)
        used = db.execute(f"SELECT count(*),coalesce(sum({self.OUTPUT_CHARGE}),0) FROM reservations WHERE space=? AND user=? AND model=? AND day=?",
                          (scope["space"], scope["user"], scope["model"], day)).fetchone()
        limits = self.limits(scope["model"])
        if used[0] >= limits["calls"]:
            raise InferenceQuotaDenied("model_daily_calls", used[0], limits["calls"])
        if used[1] + output_tokens > limits["output_tokens"]:
            raise InferenceQuotaDenied("model_daily_output", used[1], limits["output_tokens"], output_tokens)
    def reserve(self, scope, now=None, output_tokens=MAX_OUTPUT, *, guarded_session_model=None):
        if type(output_tokens) is not int or not 1 <= output_tokens <= MAX_ROUTE_OUTPUT: raise ValueError("invalid reservation")
        day = int(time.time() if now is None else now) // 86400
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            if not self.meter_only: self._check_limits(db, scope, day, output_tokens)
            receipt = str(uuid.uuid4())
            db.execute("INSERT INTO reservations(id,space,user,run,day,status,model,output_reserved) VALUES(?,?,?,?,?,?,?,?)",
                       (receipt, scope["space"], scope["user"], scope["run"], day, "unknown", scope["model"], output_tokens))
            if guarded_session_model is not None:
                record_guarded_admission(db, guarded_session_model)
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
            updated = db.execute("UPDATE reservations SET status=?,input_tokens=?,output_tokens=?,"
                                 "output_reserved=max(output_reserved,coalesce(?,0)) WHERE id=? AND status='unknown'",
                                 (status, usage["input_tokens"] if known else None, output, output, receipt))
            return known and updated.rowcount == 1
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
