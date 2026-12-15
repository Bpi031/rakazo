"""Replay synthetic saved histories across the pinned legacy and current gateway code."""

import base64
from contextlib import closing
import hmac
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

from gateway_legacy_fixture import LEGACY, read_legacy_source


ROOT = Path(__file__).resolve().parents[1]
ENTRY = "scripts/deployment/azure/runtime/inference_gateway.py"
SPEC = importlib.util.spec_from_file_location("gateway_upgrade_fixture", ROOT / ENTRY)
gateway = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gateway)
from gateway import lifecycle, rollback


def read_legacy():
    text = read_legacy_source()
    module = ModuleType("legacy_gateway_fixture")
    module.__file__ = f"{LEGACY}:{ENTRY}"
    exec(compile(text, module.__file__, "exec"), module.__dict__)
    return module


def reply(signature=None):
    tools = [{"id": name, "type": "function",
              "function": {"name": "rakazo__workspace_read", "arguments": '{"path":"fixture.txt"}'}}
             for name in ("alpha", "beta")]
    if signature:
        tools[0]["extra_content"] = {"google": {"thought_signature": signature}}
    return {"id": "synthetic-chat", "choices": [{"finish_reason": "tool_calls",
             "message": {"role": "assistant", "tool_calls": tools}}]}


def consistent_backup(source, destination):
    with closing(sqlite3.connect(source)) as database, closing(sqlite3.connect(destination)) as backup:
        database.backup(backup)
    destination.chmod(0o600)


class UpgradeCompatibilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.legacy = read_legacy()

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.key = "offline-upgrade-key-" * 3
        self.scope = {"space": "fixture-space", "user": "fixture-user", "bot": "fixture-bot",
                      "run": "first-run", "model": "neon-legacy", "exp": 1200}
        self.row = {"model": self.scope["model"], "upstream_model": "vertex/gemini-4-neon",
                    "provider": "requesty", "auth_header": "Authorization", "enabled": True,
                    "base_url": "https://router.requesty.ai/v1", "credential_file": "/never-open",
                    "upstream_api": "chat_completions", "opaque_reasoning_replay": True}

    def save_history(self, writer, store, source):
        response = writer.requesty_chat_response(source, upstream_model=self.row["upstream_model"])
        wrapped = writer.wrap_reasoning(response, self.scope, self.row, self.key, store)["output"]
        return {"input": wrapped + [{"type": "function_call_output", "call_id": call,
                                     "output": "fixture result " + call} for call in ("beta", "alpha")]}

    def assert_replays(self, engine, database, saved, upstream):
        resumed = engine.restore_reasoning(saved, {**self.scope, "run": "another-run"},
                                           self.row, self.key, engine.Continuations(database))
        actual = engine.requesty_chat_request({**resumed, "model": self.row["upstream_model"], "max_output_tokens": 128})
        self.assertEqual(actual["messages"][0], upstream["choices"][0]["message"])
        self.assertEqual([(item["tool_call_id"], item["content"]) for item in actual["messages"][1:]],
                         [(name, f"fixture result {name}") for name in ("alpha", "beta")])

    def test_inline_and_private_histories_replay_both_directions_with_sqlite_backup(self):
        live = self.root / "continuations.sqlite"
        checkpoint_copy = self.root / "restored-continuations.sqlite"
        for writer, reader in ((self.legacy, gateway), (gateway, self.legacy)):
            histories = []
            for signature, prefix in ((None, gateway.REASONING_REPLAY_PREFIX),
                                      ("AQID+/A=", gateway.REASONING_REFERENCE_PREFIX)):
                upstream = reply(signature)
                saved = self.save_history(writer, writer.Continuations(live), upstream)
                self.assertTrue(saved["input"][0]["encrypted_content"].startswith(prefix))
                payload = json.dumps(saved)
                if signature:
                    self.assertNotIn(signature, payload)
                    self.assertNotIn("thought_signature", payload)
                manifest = self.root / f"history-{len(histories)}.json"
                manifest.write_text(payload)
                histories.append((manifest, upstream))
            consistent_backup(live, checkpoint_copy)
            for manifest, upstream in histories:
                with self.subTest(reader=reader.__name__, manifest=manifest.name):
                    self.assert_replays(reader, checkpoint_copy, json.loads(manifest.read_text()), upstream)

    def test_restored_store_does_not_grant_another_bot_tenant_model_or_key_access(self):
        live = self.root / "legacy.sqlite"
        saved = self.save_history(self.legacy, self.legacy.Continuations(live), reply("AQID+/A="))
        backup = self.root / "backup.sqlite"
        consistent_backup(live, backup)
        foreign = [{**self.scope, name: "foreign"} for name in ("space", "user", "bot", "model")]
        for scope, row, key in ([(scope, self.row, self.key) for scope in foreign] + [
            (self.scope, {**self.row, "upstream_model": "vertex/different-model"}, self.key),
            (self.scope, self.row, "different-synthetic-key" * 3),
        ]):
            with self.subTest(scope=scope), self.assertRaises(gateway.InferenceResponseError):
                gateway.restore_reasoning(saved, scope, row, key, gateway.Continuations(backup))
        with self.assertRaisesRegex(gateway.InferenceResponseError, "continuation_missing"):
            gateway.restore_reasoning(saved, self.scope, self.row, self.key,
                                      gateway.Continuations(self.root / "missing-history.sqlite"))

    def test_legacy_ledger_preserves_quota_holds_and_new_receipts_when_reopened(self):
        store = self.root / "inference.sqlite"
        old = self.legacy.Ledger(store)
        first = old.reserve(self.scope, now=1000, output_tokens=10)
        old.settle(first, "transport_completed", {"input_tokens": 4, "output_tokens": 2})
        upgraded = gateway.Ledger(store)
        receipts = lifecycle.TerminalReceipts(upgraded.connect, lambda: 1000)
        activity = lifecycle.RequestActivity(lambda: 100, receipts)
        second = upgraded.reserve(self.scope, now=1000, output_tokens=20)
        activity.begin("synthetic-auth", second, "connecting", 105)
        activity.advance(second, "streaming", dispatched=True)
        activity.finish("synthetic-auth", second, "outcome_unknown", ("delivery", "publish", "INFERENCE_DELIVERY_UNKNOWN"))
        recovered_legacy = self.legacy.Ledger(store)
        before = recovered_legacy.view(self.scope, [self.row["model"]], now=1000)["models"][0]
        self.assertEqual((before["outputReserved"], before["knownUsageCalls"]), (22, 1))
        third = recovered_legacy.reserve(self.scope, now=1000, output_tokens=5)
        recovered_legacy.settle(third, "transport_completed", {"input_tokens": 1, "output_tokens": 1})
        reopened = gateway.Ledger(store)
        self.assertEqual(reopened.view(self.scope, [self.row["model"]], now=1000)["models"][0]["outputReserved"], 23)
        receipt = lifecycle.TerminalReceipts(reopened.connect, lambda: 1100).lookup(
            second, lifecycle.owner_of("synthetic-auth"))
        self.assertEqual(receipt["outcome"], "outcome_unknown")
        self.assertIsNone(lifecycle.TerminalReceipts(reopened.connect, lambda: 1100).lookup(
            second, lifecycle.owner_of("different-auth")))

    def test_pinned_guarded_session_is_not_accepted_by_legacy_default(self):
        scope = {**self.scope, "model": "neon-responses.g" + "f" * 64}
        raw = json.dumps({"model": scope["model"], "input": "fixture"}).encode()
        encode = lambda value: base64.urlsafe_b64encode(value).decode().rstrip("=")
        claim = encode(json.dumps(scope).encode())
        token = claim + "." + encode(hmac.digest(self.key.encode(), claim.encode(), "sha256"))
        old = self.legacy
        ledger = old.Ledger(self.root / "old.sqlite")
        request = object.__new__(old.handler({self.row["model"]: self.row}, self.key, ledger))
        request.path = "/v1/responses"
        request.connection = SimpleNamespace(settimeout=lambda _seconds: None)
        request.headers = {"Content-Length": str(len(raw)), "Authorization": "Bearer " + token}
        request.rfile, request.wfile = io.BytesIO(raw), io.BytesIO()
        statuses = []
        request.send_response = statuses.append
        request.send_header = lambda *_: None
        request.end_headers = lambda: None
        with patch.object(old.time, "time", return_value=1000), patch.object(old.urllib.request, "build_opener") as provider, \
             patch.object(old, "FAILURE_LOG", self.root / "failure.log"):
            request.do_POST()
        self.assertEqual(statuses, [403])
        provider.assert_not_called()
        self.assertEqual(ledger.view(self.scope, [self.row["model"]], now=1000)["models"][0]["calls"], 0)

    def test_rollback_inventory_flags_any_guarded_admission_even_on_text_only_or_pre_dispatch_abort(self):
        store = self.root / "inference.sqlite"
        backup = self.root / "private-backup.sqlite"
        self.legacy.Ledger(store)
        consistent_backup(store, backup)
        self.assertEqual(rollback.review_backup(backup)["legacyReader"], "history_unknown")
        current = gateway.Ledger(store)
        consistent_backup(store, backup)
        self.assertEqual(rollback.review_backup(backup)["legacyReader"], "no_guarded_admission_recorded")
        alias = self.row["model"] + ".g" + "f" * 64
        for _ in range(2):
            receipt = current.reserve(self.scope, now=1000, output_tokens=10, guarded_session_model=alias)
            current.settle(receipt, "dispatch_rejected_not_sent")
        self.legacy.Ledger(store)
        consistent_backup(store, backup)
        prior = backup.read_bytes()
        result = rollback.review_backup(backup)
        self.assertEqual(result["guardedSessionRevisions"], 1)
        self.assertEqual(result["legacyReader"], "guarded_reader_required")
        self.assertFalse(result["rollbackAuthorized"])
        self.assertNotIn(alias, json.dumps(result))
        self.assertEqual(prior, backup.read_bytes())
        backup.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "private, regular"):
            rollback.review_backup(backup)

    def test_inventory_cli_cannot_apply_or_turn_an_empty_read_into_authorization(self):
        source = self.root / "new.sqlite"
        gateway.Ledger(source)
        backup = self.root / "consistent.sqlite"
        consistent_backup(source, backup)
        args = [sys.executable, "-IB", str(ROOT / "scripts/deployment/azure/configure_models.py"),
                "--review-rollback-ledger", str(backup)]
        report = subprocess.run(args, capture_output=True, check=True, timeout=10)
        self.assertFalse(json.loads(report.stdout)["rollbackAuthorized"])
        result = subprocess.run([*args, "--apply"], capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main()
