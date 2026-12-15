"""Checks for the optional, pinned loopback Caddy smoke."""

import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_gateway_build_evidence import load


caddy = load("gateway_caddy_smoke", "runtime/gateway_caddy_smoke.py")
CADDY = os.getenv("ROST_TEST_CADDY")
CADDY_SHA = os.getenv("ROST_TEST_CADDY_SHA256")


class CaddySmokeTests(unittest.TestCase):
    def test_configuration_has_only_loopback_destinations_and_no_admin_or_automatic_https(self):
        default = caddy.loopback_config(12345, 23456, "fixture")
        probe = caddy.loopback_config(12345, 23456, "fixture", low_latency=True)
        self.assertEqual(default["admin"], {"disabled": True, "config": {"persist": False}})
        for document in (default, probe):
            fixture = document["apps"]["http"]["servers"]["fixture"]
            self.assertEqual(fixture["listen"], ["127.0.0.1:12345"])
            self.assertEqual(fixture["automatic_https"], {"disable": True})
            self.assertEqual(fixture["routes"][1]["handle"][0]["upstreams"], [{"dial": "127.0.0.1:23456"}])
            self.assertNotIn("/*", fixture["routes"][1]["match"][0]["path"])
        self.assertNotIn("flush_interval", default["apps"]["http"]["servers"]["fixture"]["routes"][1]["handle"][0])
        self.assertEqual(probe["apps"]["http"]["servers"]["fixture"]["routes"][1]["handle"][0]["flush_interval"], -1)

    def test_wrong_binary_digest_prevents_execution(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "must-not-run"
            binary.write_bytes(b"offline stub")
            binary.chmod(0o700)
            self.assertNotEqual(hashlib.sha256(binary.read_bytes()).hexdigest(), "0" * 64)
            with patch.object(caddy.subprocess, "run") as launch, self.assertRaisesRegex(ValueError, "approved local binary"):
                caddy.smoke(binary, "0" * 64)
            launch.assert_not_called()

    @unittest.skipUnless(CADDY and CADDY_SHA, "requires a pinned local Caddy binary and loopback listeners")
    def test_real_caddy_preserves_guarded_stream_and_reports_both_disconnect_states(self):
        report = caddy.smoke(CADDY, CADDY_SHA, low_latency_probe=True)
        self.assertFalse(report["actualDeploymentProxy"])
        self.assertFalse(report["liveProvider"])
        self.assertEqual(report["gateway"]["dispatches"], [1, 1, 1, 1])
        self.assertEqual(report["gateway"]["disconnectObservations"],
                         {"disconnect_waiting": "delivery", "disconnect": "delivery"})
        observed = report["lowLatencyProbe"]["disconnectObservations"]
        self.assertIn(observed["disconnect_waiting"], ("delivery", "first_event"))
        self.assertIn(observed["disconnect"], ("delivery", "stream_idle"))


if __name__ == "__main__":
    unittest.main()
