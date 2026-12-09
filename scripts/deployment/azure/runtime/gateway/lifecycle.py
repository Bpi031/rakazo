"""Scoped, content-free request status, independent of provider wire format."""
from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass
import hashlib
import hmac
import math
import sqlite3
import threading


STATUS_SCHEMA = "rost/gateway-request-status/v2"
RECEIPT_TTL_SECONDS = 900
MAX_TERMINALS = 4096
LEGACY_PHASES = {"queued": "queued", "connecting": "waiting_provider",
                 "awaiting_event": "waiting_provider", "streaming": "waiting_provider",
                 "checking_reply": "checking_reply", "publishing": "checking_reply"}


def owner_of(token):
    return hashlib.sha256(token.encode()).digest()


class TerminalReceipts:
    def __init__(self, connect, clock, *, ttl=RECEIPT_TTL_SECONDS, limit=MAX_TERMINALS):
        self.connect, self.clock, self.ttl, self.limit = connect, clock, ttl, limit
        with closing(connect()) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS gateway_request_terminals_v2 (
                    id TEXT PRIMARY KEY, owner BLOB NOT NULL, expires INTEGER NOT NULL,
                    outcome TEXT NOT NULL, dispatched INTEGER NOT NULL, publication TEXT NOT NULL,
                    error_source TEXT, error_stage TEXT, error_code TEXT
                );
                CREATE INDEX IF NOT EXISTS gateway_request_terminals_v2_expiry
                    ON gateway_request_terminals_v2(expires);
            """)

    def record(self, request_id, owner, outcome, dispatched, publication, error):
        now = int(self.clock())
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM gateway_request_terminals_v2 WHERE expires <= ?", (now,))
            if db.execute("SELECT count(*) FROM gateway_request_terminals_v2").fetchone()[0] < self.limit:
                db.execute("INSERT INTO gateway_request_terminals_v2 VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
                           (request_id, owner, now + self.ttl, outcome, dispatched, publication,
                            *(error or (None, None, None))))

    def lookup(self, request_id, owner):
        with closing(self.connect()) as db:
            row = db.execute("SELECT owner,outcome,dispatched,publication,error_source,error_stage,error_code "
                             "FROM gateway_request_terminals_v2 WHERE id=? AND expires>?",
                             (request_id, int(self.clock()))).fetchone()
        if row is None or not hmac.compare_digest(owner, row[0]):
            return None
        _, outcome, dispatched, publication, source, stage, code = row
        result = {"schema": STATUS_SCHEMA, "state": "terminal", "requestId": request_id,
                  "outcome": outcome, "dispatchAttempted": bool(dispatched), "toolPublication": publication}
        if code is not None:
            result["error"] = {"source": source, "stage": stage, "code": code}
        return result


@dataclass
class ActiveRequest:
    owner: bytes
    phase: str
    deadline: float
    dispatched: bool = False
    publication: str = "none"


class RequestActivity:
    def __init__(self, monotonic, terminals=None):
        self.monotonic, self.terminals = monotonic, terminals
        self.lock = threading.Lock()
        self.active = {}

    def begin(self, token, request_id, phase, deadline):
        with self.lock:
            self.active[request_id] = ActiveRequest(owner_of(token), phase, deadline)

    def advance(self, request_id, phase, *, dispatched=False, publication=None):
        with self.lock:
            request = self.active[request_id]
            request.phase = phase
            request.dispatched |= dispatched
            if publication is not None:
                request.publication = publication

    def finish(self, token, request_id, outcome, error):
        try:
            with self.lock:
                request = self.active.get(request_id)
            if self.terminals is not None:
                self.terminals.record(request_id, owner_of(token), outcome,
                                      request.dispatched if request else False,
                                      request.publication if request else "none", error)
        finally:
            with self.lock:
                self.active.pop(request_id, None)

    def remaining_ms(self, request):
        return max(0, math.ceil((request.deadline - self.monotonic()) * 1000))

    def status(self, token):
        owner = owner_of(token)
        with self.lock:
            for request_id, request in self.active.items():
                if hmac.compare_digest(owner, request.owner):
                    return {"phase": LEGACY_PHASES[request.phase], "requestId": request_id,
                            "remainingMs": self.remaining_ms(request)}
        return {"phase": "idle"}

    def status_v2(self, token, request_id=None):
        owner = owner_of(token)
        with self.lock:
            if request_id is None:
                matches = [(key, value) for key, value in self.active.items()
                           if hmac.compare_digest(owner, value.owner)]
                if len(matches) != 1:
                    return {"schema": STATUS_SCHEMA, "state": "ambiguous" if matches else "idle"}
                key, request = matches[0]
            else:
                key, request = request_id, self.active.get(request_id)
            if request is not None and hmac.compare_digest(owner, request.owner):
                return {"schema": STATUS_SCHEMA, "state": "active", "requestId": key,
                        "phase": request.phase, "remainingMs": self.remaining_ms(request),
                        "dispatchAttempted": request.dispatched, "toolPublication": request.publication}
        if self.terminals is not None:
            result = self.terminals.lookup(request_id, owner)
            if result is not None:
                return result
        return {"schema": STATUS_SCHEMA, "state": "unknown", "requestId": request_id}
