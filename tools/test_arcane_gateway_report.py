"""Offline report, signature, and two-department HTTP boundary tests."""

import base64
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import unittest

from tools.test_rakazo_release import AZURE, lock_bytes, make_keys, manifest
from arcane import release_status as report


ROOT = AZURE / "arcane"
IMAGE = "sha256:" + "1" * 64
CANDIDATE = "sha256:" + "b" * 64
CADDY = os.getenv("ROST_TEST_CADDY")
CADDY_SHA = os.getenv("ROST_TEST_CADDY_SHA256")


def stamp(time):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ")


def fixture(department, now):
    return {
        "schema": report.SCHEMA, "department": department, "observedAt": stamp(now),
        "running": {"image": IMAGE, "expectedImage": IMAGE, "workerCommit": "c" * 40,
                    "codex": "0.144.5", "healthy": True},
        "rollout": {"legacyAvailable": True, "route": "disabled", "candidateImage": CANDIDATE,
                    "liveQualified": False, "pilotPassed": False, "approved": False, "ciRun": None},
        "metrics": {"image": IMAGE, "from": stamp(now - timedelta(minutes=10)), "until": stamp(now),
                    "requests": 25, "p95Ms": 401, "nonCompletions": 2, "timeouts": 1},
        "rollback": {"image": "sha256:" + "2" * 64, "verifiedAt": stamp(now), "compatible": True},
    }


@contextmanager
def caddy_server(root):
    binary = Path(CADDY).resolve(strict=True)
    if hashlib.sha256(binary.read_bytes()).hexdigest() != CADDY_SHA:
        raise ValueError("the approved Caddy binary digest did not match")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    passwords, env = {}, {"PATH": os.defpath, "HOME": str(root),
                          "ARCANE_REPORT_ROOT": str(root), "ARCANE_REPORT_PORT": str(port)}
    for department in ("oak", "pine"):
        password = passwords[department] = secrets.token_hex(18)
        # These are ephemeral synthetic credentials, never a tenant login.
        env[f"ARCANE_REPORT_{department.upper()}_HASH"] = subprocess.check_output(
            [binary, "hash-password", "--plaintext", password], env=env, text=True, timeout=10).strip()
    process = subprocess.Popen([binary, "run", "--config", ROOT / "Caddyfile.pilot", "--adapter", "caddyfile"],
                               env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        until = time.monotonic() + 8
        while time.monotonic() < until:
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=.2):
                    break
            except OSError:
                if process.poll() is not None or time.monotonic() >= until:
                    raise ValueError("the read-only Caddy fixture did not start")
                time.sleep(.05)
        else:
            raise ValueError("the read-only Caddy fixture did not start")
        yield port, passwords
    finally:
        if process.poll() is None:
            process.terminate()
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate(timeout=5)


class GatewayReportTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.document = fixture("oak", self.now)
        self.candidate = manifest.decode(lock_bytes("registry.example/private/rakazo", "b"))

    def render(self, candidate=None):
        return report.render(self.document, "oak", now=self.now, candidate=candidate)

    def test_build_verified_does_not_imply_live_gates(self):
        html = self.render(self.candidate)
        for value in ("Build and signature verified", "Promotion held", "Guarded route disabled",
                      "401 ms p95", "Last verified image"):
            self.assertIn(value, html)
        self.assertNotIn("registry.example", html)
        self.assertNotIn("<form", html)
        self.assertNotIn("<button", html)

    def test_drift_and_lost_rollback_hold_promotion_even_with_other_gates(self):
        self.document["rollout"].update(liveQualified=True, pilotPassed=True, approved=True)
        self.assertIn("Evidence recorded for operator review", self.render(self.candidate))
        self.document["rollback"] = None
        self.assertIn("Rollback not verified", self.render(self.candidate))
        self.assertIn("Promotion held", self.render(self.candidate))
        self.document["running"]["expectedImage"] = CANDIDATE
        self.assertIn("Running image does not match expected release", self.render())
        self.document["rollout"]["candidateImage"] = IMAGE
        self.assertIn("Candidate digest does not match the reviewed release", self.render(self.candidate))

    def test_report_denies_foreign_or_unexpected_operational_payloads(self):
        with self.assertRaisesRegex(ValueError, "department"):
            report.render(self.document, "pine", now=self.now)
        self.document["running"]["rawLog"] = "private fixture"
        with self.assertRaisesRegex(ValueError, "fields"):
            self.render()

    def test_missing_probe_and_drifting_metric_digest_do_not_look_healthy(self):
        self.document["metrics"]["image"] = CANDIDATE
        self.assertIn("Not measured", self.render())
        self.document["running"] = None
        html = self.render()
        self.assertIn("Unavailable", html)
        self.assertNotIn("Healthy", html)

    def test_expiry_is_part_of_the_document_and_defaults_to_not_fresh(self):
        self.document["observedAt"] = stamp(self.now - timedelta(hours=1))
        self.document["metrics"] = self.document["rollback"] = None
        due = int((self.now - timedelta(minutes=45)).timestamp() * 1000)
        html = self.render()
        self.assertIn(f'data-active-until="{due}"', html)
        self.assertIn('data-expired class="warn">Stale or unavailable', html)
        self.assertIn("data-fresh hidden", html)

    def test_cli_only_publishes_from_private_inputs_and_verified_signature(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            key, public = make_keys(root)
            candidate, source = root / "release.json", root / "input.json"
            candidate.write_bytes(lock_bytes("registry.example/private/rakazo", "b"))
            sig = candidate.with_suffix(".json.sig")
            sig.write_bytes(manifest.sign(candidate.read_bytes(), key))
            source.write_text(json.dumps(self.document))
            source.chmod(0o600)
            out = root / "oak/index.html"
            out.parent.mkdir(mode=0o700)
            args = [sys.executable, "-IB", str(ROOT / "release_status.py"), "--department", "oak",
                    "--observation", str(source), "--public-key", str(public), "--candidate", str(candidate),
                    "--output", str(out)]
            subprocess.run(args, check=True, capture_output=True, timeout=15)
            saved = out.read_bytes()
            self.assertIn(b"Build and signature verified", saved)
            self.assertEqual(out.stat().st_mode & 0o777, 0o600)
            sig.write_bytes(b"x" * 64)
            bad = subprocess.run(args, capture_output=True, timeout=15)
            self.assertEqual(bad.returncode, 2)
            self.assertNotIn(str(candidate).encode(), bad.stderr)
            self.assertEqual(out.read_bytes(), saved)
            successor = out.with_name("other.html")
            with self.assertRaisesRegex(ValueError, "index.html"):
                report.publish(successor, "fixture", "oak")

    @unittest.skipUnless(CADDY and CADDY_SHA, "requires the approved local Caddy binary")
    def test_private_fixture_is_scoped_and_has_no_write_route(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            for department in ("oak", "pine"):
                data = fixture(department, self.now)
                path = root / department / "index.html"
                path.parent.mkdir(mode=0o700)
                report.publish(path, report.render(data, department, now=self.now), department)
            with caddy_server(root) as (port, passwords):
                def call(path, who=None, mode="GET"):
                    header = {"Authorization": "Basic " + base64.b64encode(
                        f"{who}:{passwords[who]}".encode()).decode()} if who else {}
                    connection = HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        connection.request(mode, path, headers=header)
                        response = connection.getresponse()
                        return response.status, response.getheader("Cache-Control"), response.read()
                    finally:
                        connection.close()

                for department, foreign in (("oak", "pine"), ("pine", "oak")):
                    path = "/" + department
                    self.assertEqual(call(path)[0], 401)
                    self.assertEqual(call(path, foreign)[0], 401)
                    status, cache, body = call(path, department)
                    self.assertEqual((status, cache), (200, "no-store"))
                    self.assertIn((department + " gateway release").encode(), body)
                    self.assertNotIn((foreign + " gateway release").encode(), body)
                    self.assertEqual(call(path, department, "HEAD")[0], 200)
                    self.assertEqual(call(path, department, "POST")[0], 404)
                    self.assertEqual(call(path + "/../private.json", department)[0], 404)


if __name__ == "__main__":
    unittest.main()
