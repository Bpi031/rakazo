"""Opt-in, bounded, content-free timing evidence for the gateway operator."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import closing
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import re
import sqlite3
import stat


TABLE = "gateway_timing_samples_v1"
MAX_SAMPLES = 4096
MODES = ("guarded_responses", "legacy_chat", "legacy_buffered_responses", "legacy_direct_responses")
OUTCOMES = ("completed", "incomplete", "failed", "cancelled", "rejected", "outcome_unknown")
STAGES = ("dispatch", "provider_wait", "provider_read", "response_check", "publish", "upstream_connect",
          "first_event", "stream_idle", "terminal_drain", "upstream_total")
TIMINGS = ("totalMs", "queueMs", "connectMs", "headersFromDispatchMs", "firstEventFromDispatchMs",
           "maxEventGapMs", "terminalDrainMs")


def duration(start, end):
    if start is None or end is None or end < start:
        return None
    value = (end - start) * 1000
    return round(value) if math.isfinite(value) else None


@dataclass
class RequestTiming:
    clock: Callable[[], float]
    start: float
    route: str
    mode: str
    marks: dict = field(default_factory=dict)
    gap: int | None = None
    terminal: bool = False
    usage_known: bool = False
    cache_read: bool = False
    cache_write: bool = False

    def mark(self, point):
        self.marks.setdefault(point, self.clock())

    def event(self, *, terminal):
        now = self.clock()
        self.marks.setdefault("first", now)
        previous = self.marks.get("event")
        if previous is not None:
            self.gap = max(self.gap or 0, duration(previous, now) or 0)
        self.marks["event"] = now
        if terminal:
            self.marks["terminal_head"] = now

    def account(self, present, usage):
        self.usage_known = present is True
        if not self.usage_known:
            return
        details = usage.get("input_tokens_details")
        if isinstance(details, dict):
            def valid(field):
                value = details.get(field)
                return type(value) is int and 0 <= value <= usage["input_tokens"]
            self.cache_read = valid("cached_tokens")
            self.cache_write = valid("cache_creation_input_tokens")

    def done(self, outcome, stage):
        now = self.clock()
        gap = self.gap
        if "event" in self.marks and "terminal_head" not in self.marks:
            gap = max(gap or 0, duration(self.marks["event"], now) or 0)
        return {
            "route": self.route, "mode": self.mode, "outcome": outcome if outcome in OUTCOMES else "outcome_unknown",
            "failureStage": stage if stage in STAGES else None,
            "terminalAccepted": self.terminal, "usageReported": self.usage_known,
            "cacheReadReported": self.cache_read, "cacheWriteReported": self.cache_write,
            "timings": {
                "totalMs": duration(self.start, now),
                "queueMs": duration(self.marks.get("queue"), self.marks.get("queue_end")),
                "connectMs": duration(self.marks.get("connect"), self.marks.get("dispatch"))
                    if self.mode == "guarded_responses" else None,
                "headersFromDispatchMs": duration(self.marks.get("dispatch"), self.marks.get("headers")),
                "firstEventFromDispatchMs": duration(self.marks.get("dispatch"), self.marks.get("first")),
                "maxEventGapMs": gap,
                "terminalDrainMs": duration(self.marks.get("terminal_head"), now),
            },
        }


class TimingSamples:
    def __init__(self, connect, *, limit=MAX_SAMPLES):
        self.connect, self.limit = connect, limit
        if type(limit) is not int or not 1 <= limit <= MAX_SAMPLES:
            raise ValueError("invalid timing sample retention")
        with closing(connect()) as db:
            db.execute(f"CREATE TABLE IF NOT EXISTS {TABLE} (sequence INTEGER PRIMARY KEY, sample TEXT NOT NULL)")

    def record(self, sample):
        # Only generated timings and a keyed route bucket are accepted, never arbitrary fields.
        if not valid_sample(sample):
            return
        try:
            with closing(self.connect()) as db:
                db.execute("BEGIN IMMEDIATE")
                seq = db.execute(f"INSERT INTO {TABLE}(sample) VALUES (?)",
                                 (json.dumps(sample, separators=(",", ":")),)).lastrowid
                db.execute(f"DELETE FROM {TABLE} WHERE sequence <= ?", (seq - self.limit,))
                db.commit()
        except sqlite3.Error:
            # A locked or full ledger must not affect the delivered result.
            pass


def valid_sample(value):
    bools = ("terminalAccepted", "usageReported", "cacheReadReported", "cacheWriteReported")
    return (isinstance(value, dict)
            and set(value) == {"route", "mode", "outcome", "failureStage", "timings", *bools}
            and isinstance(value["route"], str) and re.fullmatch("[a-f0-9]{64}", value["route"])
            and value["mode"] in MODES and value["outcome"] in OUTCOMES
            and (value["failureStage"] is None or value["failureStage"] in STAGES)
            and all(type(value[key]) is bool for key in bools)
            and isinstance(value["timings"], dict) and set(value["timings"]) == set(TIMINGS)
            and all(part is None or type(part) is int and 0 <= part <= 86_400_000
                    for part in value["timings"].values()))


def summarize_backup(path):
    """Summarize a consistent private SQLite backup; no per-request traces are emitted."""
    path = Path(path).absolute()
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1:
        raise ValueError("use a private regular ledger backup")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)) as db:
        present = db.execute("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'", (TABLE,)).fetchone()
        if not present:
            return {"schema": "rost/gateway-timing-summary/v1", "available": False, "groups": []}
        rows = db.execute(f"SELECT sample FROM {TABLE} ORDER BY sequence DESC LIMIT ?", (MAX_SAMPLES,)).fetchall()
    groups = {}
    for raw, in rows:
        if not isinstance(raw, str) or len(raw) > 2048:
            raise ValueError("invalid timing sample record")
        sample = json.loads(raw)
        if not valid_sample(sample):
            raise ValueError("invalid timing sample record")
        groups.setdefault((sample["mode"], sample["route"]), []).append(sample)

    def distribution(samples, key):
        numbers = sorted(s["timings"][key] for s in samples if s["timings"][key] is not None)
        return {"n": len(numbers), **{f"p{p}": numbers[math.ceil(len(numbers) * p / 100) - 1]
                                      if numbers else None for p in (50, 95, 99)}}

    return {"schema": "rost/gateway-timing-summary/v1", "available": True, "groups": [
        {"mode": mode, "route": route, "samples": len(samples),
         "outcomes": {outcome: sum(s["outcome"] == outcome for s in samples) for outcome in OUTCOMES},
         "failureStages": {stage: count for stage in STAGES if (count := sum(s["failureStage"] == stage for s in samples))},
         **{key: sum(s[key] for s in samples) for key in
            ("terminalAccepted", "usageReported", "cacheReadReported", "cacheWriteReported")},
         "timings": {key: distribution(samples, key) for key in TIMINGS}}
        for (mode, route), samples in sorted(groups.items())
    ]}
