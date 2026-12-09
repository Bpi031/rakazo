"""Verify exact status, retention, and scope independently of provider syntax."""
import importlib.util
from pathlib import Path
import tempfile
import unittest


GATEWAY = Path(__file__).resolve().parents[1] / "scripts/deployment/azure/runtime/inference_gateway.py"
spec = importlib.util.spec_from_file_location("gateway_lifecycle_test", GATEWAY)
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


class GatewayLifecycleTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ledger = gateway.Ledger(Path(tmp.name) / "ledger.sqlite3")
        self.wall, self.mono = 1000, 50
        self.store = gateway.TerminalReceipts(self.ledger.connect, lambda: self.wall, ttl=10, limit=2)
        self.activity = gateway.RequestActivity(lambda: self.mono, self.store)

    def test_legacy_and_exact_status_do_not_choose_the_same_concurrency_policy(self):
        self.activity.begin("token", "first", "queued", 55)
        self.activity.begin("token", "second", "connecting", 60)
        self.activity.begin("other", "foreign", "streaming", 65)
        self.assertEqual(self.activity.status("token"), {"phase": "queued", "requestId": "first", "remainingMs": 5000})
        self.assertEqual(self.activity.status_v2("token")["state"], "ambiguous")
        self.assertEqual(self.activity.status_v2("token", "foreign")["state"], "unknown")
        self.assertEqual(self.activity.status_v2("token", "second")["phase"], "connecting")
        self.activity.advance("first", "awaiting_event", dispatched=True)
        self.mono = 55
        for _ in range(3):
            self.assertEqual(self.activity.status_v2("token", "first")["remainingMs"], 0)
        self.assertEqual(self.activity.status("token")["phase"], "waiting_provider")

    def test_restart_and_expiry_never_fabricate_a_retryable_result(self):
        self.activity.begin("token", "interrupted", "streaming", 60)
        self.activity.advance("interrupted", "streaming", dispatched=True, publication="possible")
        error = ("delivery", "publish", "INFERENCE_DELIVERY_UNKNOWN")
        self.activity.begin("token", "recorded", "streaming", 60)
        self.activity.advance("recorded", "streaming", dispatched=True, publication="possible")
        self.activity.finish("token", "recorded", "outcome_unknown", error)
        restarted = gateway.RequestActivity(lambda: self.mono, self.store)
        self.assertEqual(restarted.status_v2("token", "interrupted")["state"], "unknown")
        self.assertEqual(restarted.status_v2("other", "recorded")["state"], "unknown")
        receipt = restarted.status_v2("token", "recorded")
        self.assertEqual(receipt["outcome"], "outcome_unknown")
        self.assertTrue(receipt["dispatchAttempted"])
        self.assertEqual(receipt["toolPublication"], "possible")
        self.assertEqual(receipt["error"]["code"], error[2])
        self.wall += 10
        self.assertEqual(restarted.status_v2("token", "recorded")["state"], "unknown")

    def test_retention_cap_does_not_overwrite_or_extend_a_terminal(self):
        for receipt in ("a", "b", "c"):
            self.activity.finish("token", receipt, "rejected", ("gateway", "dispatch", "INFERENCE_COOLDOWN"))
        self.wall += 5
        self.activity.finish("token", "a", "completed", None)
        self.assertEqual(self.activity.status_v2("token", "a")["outcome"], "rejected")
        self.assertFalse(self.activity.status_v2("token", "a")["dispatchAttempted"])
        self.assertEqual(self.activity.status_v2("token", "c")["state"], "unknown")
        self.wall += 5
        self.activity.finish("token", "d", "completed", None)
        self.assertEqual(self.activity.status_v2("token", "a")["state"], "unknown")
        self.assertEqual(self.activity.status_v2("token", "d")["outcome"], "completed")


if __name__ == "__main__":
    unittest.main()
