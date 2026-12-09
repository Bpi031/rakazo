"""Test opt-in timings without provider payloads, fabricated values or sample growth."""

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import test_gateway_qualification as fixture
from gateway import metrics as m


class TimingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.ledger = Path(folder.name) / "ledger.sqlite"
        self.t = 0.0

    def connect(self):
        return sqlite3.connect(self.ledger, timeout=0, isolation_level=None)

    def trace(self, mode="guarded_responses"):
        return m.RequestTiming(lambda: self.t, 0, "f" * 64, mode)

    def at(self, time, fn, *args, **kwargs):
        self.t = time
        return fn(*args, **kwargs)

    def summary(self):
        self.ledger.chmod(0o600)
        return m.summarize_backup(self.ledger)

    def test_measures_queue_connect_header_first_event_tail_and_drain_separately(self):
        trace = self.trace()
        for time, point in ((0.1, "queue"), (0.3, "queue_end"), (0.4, "connect"),
                            (0.6, "dispatch"), (0.9, "headers")):
            self.at(time, trace.mark, point)
        self.at(1.1, trace.event, terminal=False)
        self.at(1.2, trace.event, terminal=False)
        self.at(1.5, trace.event, terminal=True)
        trace.terminal = True
        trace.account(True, {"input_tokens": 8, "input_tokens_details": {
            "cached_tokens": 0, "cache_creation_input_tokens": 2, "private_value": "not retained"}})
        sample = self.at(1.75, trace.done, "completed", None)
        self.assertEqual(sample["timings"], {"totalMs": 1750, "queueMs": 200, "connectMs": 200,
                                             "headersFromDispatchMs": 300, "firstEventFromDispatchMs": 500,
                                             "maxEventGapMs": 300, "terminalDrainMs": 250})
        for key in ("terminalAccepted", "usageReported", "cacheReadReported", "cacheWriteReported"):
            self.assertIs(sample[key], True)
        self.assertNotIn("private_value", json.dumps(sample))

    def test_buffered_legacy_paths_do_not_fabricate_connect_first_event_or_usage(self):
        trace = self.trace("legacy_chat")
        self.at(1, trace.mark, "dispatch")
        self.at(4, trace.mark, "headers")
        trace.account(False, {"input_tokens": 50, "input_tokens_details": {"cached_tokens": 0}})
        sample = self.at(7, trace.done, "failed", "provider_read")
        self.assertFalse(sample["usageReported"])
        self.assertFalse(sample["cacheReadReported"])
        self.assertFalse(sample["terminalAccepted"])
        self.assertEqual(sample["timings"]["headersFromDispatchMs"], 3000)
        for key in ("connectMs", "firstEventFromDispatchMs", "maxEventGapMs", "terminalDrainMs"):
            self.assertIsNone(sample["timings"][key])

    def test_unknown_terminal_retains_final_idle_gap_but_not_unobserved_cache_counts(self):
        trace = self.trace()
        self.at(1, trace.mark, "dispatch")
        self.at(3, trace.event, terminal=False)
        self.at(4, trace.event, terminal=False)
        sample = self.at(9, trace.done, "outcome_unknown", "provider_read")
        self.assertEqual(sample["timings"]["maxEventGapMs"], 5000)
        self.assertIsNone(sample["timings"]["terminalDrainMs"])
        self.assertFalse(sample["terminalAccepted"])
        self.assertFalse(sample["usageReported"])

    def test_retention_percentiles_and_absent_metrics_are_bounded(self):
        with closing(self.connect()):
            pass
        self.assertFalse(self.summary()["available"])
        store = m.TimingSamples(self.connect, limit=3)
        for instant in (1, 2, 3, 9):
            sample = self.at(instant, self.trace().done, "completed", None)
            store.record(sample)
        # An arbitrary addition is not an admissible timing row.
        store.record({**sample, "prompt": "secret fixture not recorded"})
        group, = self.summary()["groups"]
        self.assertEqual(group["samples"], 3)
        self.assertEqual(group["timings"]["totalMs"], {"n": 3, "p50": 3000, "p95": 9000, "p99": 9000})
        self.assertEqual(group["timings"]["firstEventFromDispatchMs"], {"n": 0, "p50": None, "p95": None, "p99": None})

    def test_locked_sink_drops_sample_without_changing_the_request_or_fabricating_a_record(self):
        store = m.TimingSamples(self.connect)
        with closing(self.connect()) as owner:
            owner.execute("BEGIN IMMEDIATE")
            store.record(self.trace().done("completed", None))
        self.assertEqual(self.summary()["groups"], [])

    def test_operator_cli_reads_only_the_private_backup_and_cannot_apply(self):
        store = m.TimingSamples(self.connect)
        store.record(self.trace().done("completed", None))
        self.ledger.chmod(0o600)
        before = self.ledger.read_bytes()
        cmd = [sys.executable, "-IB", str(fixture.AZURE / "configure_models.py"),
               "--summarize-gateway-timing", str(self.ledger)]
        ok = subprocess.run(cmd, capture_output=True, timeout=10, check=True)
        self.assertEqual(json.loads(ok.stdout)["groups"][0]["samples"], 1)
        self.assertEqual(subprocess.run([*cmd, "--apply"], capture_output=True, timeout=10).returncode, 2)
        self.assertEqual(before, self.ledger.read_bytes())


if __name__ == "__main__":
    unittest.main()
