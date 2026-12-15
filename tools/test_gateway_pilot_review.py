"""Exercise the operator comparison on synthetic, separately captured cohorts."""

from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import test_gateway_qualification as qualification
from gateway import metrics
from gateway_pilot_review import PROXY_CHECKS, SAFETY, SCHEMA, compare, review


class PilotReviewTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.legacy = {"summary": "1" * 64, "route": "a" * 64, "mode": "legacy_chat", "attempts": 40}
        self.pilot = {"summary": "2" * 64, "route": "b" * 64, "mode": "guarded_responses", "attempts": 40}
        self.manifest = {"baseline": self.legacy, "pilot": self.pilot,
                         "limits": {"minAttempts": 30, "maxP95IncreaseBps": 1000,
                                    "maxNonCompletionIncreaseBps": 100},
                         "safety": dict.fromkeys(SAFETY, True)}

    def timing_summary(self, scope, *, milliseconds, errors=(), missing_terminal=False):
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            path = Path(directory) / "staging.sqlite"
            store = metrics.TimingSamples(lambda: sqlite3.connect(path))
            for index in range(scope["attempts"]):
                outcome = errors[index] if index < len(errors) else "completed"
                trace = metrics.RequestTiming(lambda: milliseconds / 1000, 0, scope["route"], scope["mode"])
                trace.terminal = scope["mode"] == "guarded_responses" and outcome == "completed" and not missing_terminal
                store.record(trace.done(outcome, "provider_wait" if outcome != "completed" else None))
            path.chmod(0o600)
            return metrics.summarize_backup(path)

    def write_blob(self, document):
        raw = json.dumps(document, sort_keys=True).encode()
        sha = hashlib.sha256(raw).hexdigest()
        path = self.root / (sha + ".json")
        path.write_bytes(raw)
        return path, sha

    def test_compares_shared_total_latency_and_outcome_counts(self):
        old = self.timing_summary(self.legacy, milliseconds=400)
        new = self.timing_summary(self.pilot, milliseconds=420)
        result = compare(old, new, self.manifest)
        self.assertTrue(result["comparisonPassed"])
        self.assertEqual(result["pilot"]["totalMs"], {"p50": 420, "p95": 420, "p99": 420, "n": 40})
        self.assertEqual(result["pilot"]["nonCompletionRateBps"], 0)

    def test_holds_tail_regression_unknown_outcome_and_missing_terminal(self):
        old = self.timing_summary(self.legacy, milliseconds=400)
        new = self.timing_summary(self.pilot, milliseconds=500, errors=("outcome_unknown",), missing_terminal=True)
        result = compare(old, new, self.manifest)
        self.assertFalse(result["comparisonPassed"])
        self.assertEqual(result["blockers"], ["p95Regression", "nonCompletionRegression",
                                               "unknownPilotOutcome", "missingValidatedTerminal"])
        new = self.timing_summary(self.pilot, milliseconds=380, errors=("cancelled",))
        self.assertEqual(compare(old, new, self.manifest)["blockers"], ["nonCompletionRegression"])

    def test_holds_small_cohort_and_safety_failure_even_if_faster(self):
        old = self.timing_summary(self.legacy, milliseconds=400)
        self.pilot["attempts"] = 20
        new = self.timing_summary(self.pilot, milliseconds=200)
        self.manifest["safety"]["legacySessionsPreserved"] = False
        self.assertEqual(compare(old, new, self.manifest)["blockers"],
                         ["legacySessionsPreserved", "insufficientSamples"])

    def test_rejects_extra_routes_dropped_samples_or_missing_shared_timing(self):
        old = self.timing_summary(self.legacy, milliseconds=400)
        new = self.timing_summary(self.pilot, milliseconds=400)
        with self.assertRaisesRegex(ValueError, "exactly one"):
            compare(old, {**new, "groups": new["groups"] * 2}, self.manifest)
        self.pilot["attempts"] += 1
        with self.assertRaisesRegex(ValueError, "dropped samples"):
            compare(old, new, self.manifest)
        self.pilot["attempts"] -= 1
        new["groups"][0]["timings"]["totalMs"]["n"] -= 1
        with self.assertRaisesRegex(ValueError, "latency"):
            compare(old, new, self.manifest)

    def approved_manifest(self):
        fixture = qualification.QualificationTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        doc = deepcopy(fixture.config)
        legacy, candidate = doc["models"]
        legacy.update(upstream_model=candidate["upstream_model"], reasoning_effort=candidate["reasoning_effort"])
        _, config = self.write_blob(doc)
        _, build = self.write_blob(fixture.build)
        target = "gw05-pilot-fixture"
        _, proxy = self.write_blob({"schema": "rost/gateway-proxy-smoke/v1", "target": target,
                                    "pairRevision": fixture.receipt["pairRevision"],
                                    "proxyRevision": "c" * 64, "synthetic": True,
                                    "checks": dict.fromkeys(PROXY_CHECKS, True)})
        receipt = deepcopy(fixture.receipt)
        receipt["results"]["same_proxy"]["evidenceSha256"] = proxy
        _, evidence = self.write_blob(receipt)
        for scope in (self.legacy, self.pilot):
            _, scope["summary"] = self.write_blob(self.timing_summary(scope, milliseconds=400))
        return {**self.manifest, "schema": SCHEMA, "target": target, "bot": "3" * 64, "workload": "4" * 64,
                "config": config, "build": build, "qualification": evidence, "proxy": proxy,
                "candidate": candidate["model"], "legacy": legacy["model"]}, receipt

    def test_review_requires_exact_gw04_and_never_authorizes_cutover(self):
        manifest, receipt = self.approved_manifest()
        path, sha = self.write_blob(manifest)
        report = review(path, sha)
        self.assertTrue(report["comparisonPassed"])
        self.assertFalse(report["rolloutAuthorized"])
        self.assertFalse(report["tenantChanged"])
        self.assertFalse(report["legacyRoutesChanged"])
        self.assertNotIn("configure", json.dumps(report))
        cli = [sys.executable, "-IB", str(Path(__file__).with_name("gateway_pilot_review.py")),
               "--manifest", str(path), "--manifest-sha256", sha]
        self.assertEqual(subprocess.run(cli, capture_output=True, timeout=15).returncode, 0)
        self.assertEqual(subprocess.run([*cli, "--apply"], capture_output=True, timeout=15).returncode, 2)
        receipt["results"]["output_limit"] = {"status": "unverified"}
        _, evidence = self.write_blob(receipt)
        with self.assertRaisesRegex(ValueError, "GW04"):
            review(*self.write_blob({**manifest, "qualification": evidence}))
        with self.assertRaisesRegex(ValueError, "isolated|private staging"):
            review(*self.write_blob({**manifest, "target": "production"}))
        with self.assertRaisesRegex(ValueError, "qualification"):
            review(*self.write_blob({**manifest, "proxy": "f" * 64}))


if __name__ == "__main__":
    unittest.main()
