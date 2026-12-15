import unittest

from gateway_staging_proxy_smoke import reviewed_proxy_receipt, sha
from test_gateway_qualification import build_fixture


class StagingProxyReceiptTests(unittest.TestCase):
    def setUp(self):
        self.build = build_fixture()
        pair = self.build["gateway_pair"]
        identity = {"gatewaySha256": pair["gateway_source_sha256"], "gatewayModules": pair["gateway_module_sha256"]}
        self.transport = {**identity, "scenarios": ["complete", "bad_terminal", "disconnect_waiting", "disconnect"],
                          "dispatches": [1] * 4, "disconnectObservations": {"disconnect_waiting": "delivery", "disconnect": "delivery"},
                          "worker": {"workerSourceSha": pair["worker_source_sha256"],
                                     "workerStatusSha": pair["worker_status_sha256"], "active": 4, "terminal": 4,
                                     "requests": dict.fromkeys(("v1", "discover", "exact"), 4)},
                          **dict.fromkeys(("earlyText", "terminalGuard", "disconnectDrains", "signedStatus", "synthetic"), True),
                          "providerUsed": False, "solverStarted": False}
        self.codex = {**identity, "status": "passed", "version": "codex-cli 0.144.5", "provider_requests": 5,
                      **dict.fromkeys(("native_cli", "guarded_gateway_handler", "scoped_tool_call",
                          "guarded_injected_proxy_fixture", "guarded_early_text_before_terminal", "guarded_private_replay_after_resume",
                          "guarded_rejection_no_tool_or_retry", "gateway_errors_reported_no_retry"), True),
                      "live_provider": False, "solver_started": False, "license_read": False}

    def test_receipt_binds_target_and_rendered_config(self):
        receipt = reviewed_proxy_receipt("gw03-local-test", self.build, b"config", self.transport, self.codex)
        self.assertEqual(receipt["target"], "gw03-local-test")
        self.assertEqual(receipt["proxyRevision"], sha(b"config"))
        self.assertTrue(all(receipt["checks"].values()))

    def test_missing_scope_replay_or_disconnect_is_not_a_pass(self):
        for field, value in (("worker", {}), ("dispatches", [2, 1, 1, 1]),
                             ("disconnectObservations", {"disconnect_waiting": "first_event", "disconnect": "delivery"}),
                             ("gatewayModules", {})):
            with self.subTest(field=field), self.assertRaises(ValueError):
                reviewed_proxy_receipt("gw03-local-test", self.build, b"config", {**self.transport, field: value}, self.codex)
        for field, value in (("guarded_private_replay_after_resume", False), ("provider_requests", 6),
                             ("live_provider", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                reviewed_proxy_receipt("gw03-local-test", self.build, b"config", self.transport, {**self.codex, field: value})
