"""Isolated startup and model catalog use the same approved evidence."""

from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import test_gateway_qualification as fixture


managed = fixture.managed
q = fixture.q
import inference_gateway as gateway
from gateway import activation as a


class ActivatedGatewayTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.target = "rost-isolated-fixture"
        self.model = "Sol-Responses-staging"
        self.config = json.loads((fixture.AZURE / "managed-models.requesty.example.json").read_text())
        neon, sol, _ = self.config["models"]
        neon["enabled"] = sol["enabled"] = True
        candidate = {key: value for key, value in sol.items()
                     if key not in ("buffered_responses", "opaque_reasoning_replay")}
        candidate.update(model=self.model, label="Sol staging", enabled=False, guarded_responses=True,
                         upstream_api="responses", input_modalities=["text", "image"],
                         reasoning_efforts=["medium", "high"], parallel_tool_calls=True)
        self.config["models"] = [neon, sol, candidate]
        self.config["native_output_schemas"] = {neon["model"]: False, sol["model"]: False, self.model: True}
        self.config["budgets"] = {self.model: {"calls": 5, "output_tokens": 32768}}
        registry, _, _ = managed.prepare(self.config)
        self.routes = {row["model"]: row for row in registry["routes"]}
        self.registry_path = self.root / "routes.json"
        self.registry_path.write_text(json.dumps(registry))
        self.build = fixture.build_fixture()
        self.proxy = {"schema": "rost/gateway-proxy-smoke/v1", "target": self.target, "synthetic": True,
                      "pairRevision": q.pair_revision(self.build), "proxyRevision": fixture.SHA,
                      "checks": dict.fromkeys(a.PROXY_CHECKS, True)}
        self.receipt = {
            "schema": q.SCHEMA, "probe": "approved-synthetic-live-upstream",
            "pairRevision": q.pair_revision(self.build), "results": {
                **{name: fixture.result() for name in q.REQUIRED},
                "output_limit": fixture.result(tokens=self.routes[self.model].get("max_output_tokens", gateway.MAX_OUTPUT)),
                "tool_images": fixture.result(), "user_images": fixture.result("failed"),
            }, "efforts": {"medium": fixture.result(), "high": fixture.result("failed")},
            "routeProfile": q.route_profile(self.routes[self.model], q.runtime_profile_for_review(
                {**gateway.guarded_runtime_profile(), "budget": self.config["budgets"][self.model]},
                structured_output=True)),
        }
        self.approval = {"schema": a.SCHEMA, "mode": a.MODE, "target": self.target,
                         "registry": q.fingerprint(self.routes), "build": self.blob(self.build)}

    def blob(self, value):
        raw = json.dumps(value).encode()
        name = hashlib.sha256(raw).hexdigest()
        (self.root / (name + ".json")).write_bytes(raw)
        return name

    def stage(self, *, bind_proxy=True):
        self.approval["proxy"] = self.blob(self.proxy)
        if bind_proxy:
            self.receipt["results"]["same_proxy"]["evidenceSha256"] = self.approval["proxy"]
        self.approval["routes"] = {self.model: {"receipt": self.blob(self.receipt), "structuredOutput": True}}
        self.path = self.root / "activation.json"
        self.path.write_text(json.dumps(self.approval))
        self.digest = fixture.file_sha(self.path)
        return {a.FILE_ENV: str(self.path), a.DIGEST_ENV: self.digest, a.TARGET_ENV: self.target}

    def load(self, env, *, routes=None, budgets=None):
        return a.configured_activation(env, self.routes if routes is None else routes,
                                       self.config["budgets"] if budgets is None else budgets,
                                       gateway.guarded_runtime_profile(), default_output=gateway.MAX_OUTPUT)

    def test_catalog_uses_the_session_alias_that_startup_accepts_without_changing_default(self):
        activation = self.load(self.stage())
        contract, = activation.contracts
        review = managed.preview_guarded_activation(self.config, self.path, self.digest, self.target)
        models = review["composeEnv"]["CODEX_DEPLOYMENTS"].split(",")
        self.assertEqual(models, ["Gemini-4-Neon", "GPT-6.2-Sol", contract.session_model])
        self.assertEqual(review["appEnv"]["CODEX_DEFAULT_MODEL"], self.config["default_model"])
        self.assertEqual(review["approvedImages"]["gateway"], self.build["images"]["gateway"]["id"])
        for key, value in (
            ("CODEX_MODEL_LABELS", "Sol staging"),
            ("CODEX_MODEL_PROCESSORS", "Requesty"),
            ("CODEX_MODEL_MODALITIES", ["text"]),
            ("CODEX_MODEL_STRUCTURED_OUTPUTS", False),
            ("CODEX_MODEL_REASONING", {"levels": ["medium"], "default": "medium"}),
        ):
            self.assertEqual(json.loads(review["appEnv"][key])[contract.session_model], value)
        self.assertTrue(review["guardedCapabilities"][contract.session_model]["toolImages"])
        for private in ("/run/secrets", "router.requesty.ai", "azure/gpt-6.2-sol@eastus"):
            self.assertNotIn(private, json.dumps(review))
        self.assertFalse(self.routes[self.model]["enabled"])

    def test_wrong_deployment_partial_opt_in_registry_and_budget_drift_fail_closed(self):
        env = self.stage()
        self.assertIsNone(self.load({}))
        routes = deepcopy(self.routes)
        routes[self.model]["input_modalities"] = ["text"]
        for invalid, changes in (({**env, a.TARGET_ENV: "other-tenant"}, {}),
                                 ({a.FILE_ENV: str(self.path)}, {}),
                                 ({**env, a.DIGEST_ENV: fixture.SHA}, {}),
                                 (env, {"routes": routes}),
                                 (env, {"budgets": {self.model: {"calls": 9, "output_tokens": 32768}}})):
            with self.subTest(invalid=invalid, changes=changes), self.assertRaises(ValueError):
                self.load(invalid, **changes)

    def test_proxy_proof_must_be_exact_and_complete(self):
        env = self.stage()
        for name, value in (("disconnect_drains", False), ("no_replay", 1)):
            with self.subTest(name=name):
                self.proxy["checks"][name] = value
                with self.assertRaisesRegex(ValueError, "packaged proxy"):
                    self.load(self.stage())
                self.proxy["checks"][name] = True
        self.proxy["proxyRevision"] = "c" * 64
        with self.assertRaisesRegex(ValueError, "approved proxy"):
            self.load(self.stage(bind_proxy=False))
        # Changing evidence bytes under a content-addressed filename is also rejected.
        env = self.stage()
        (self.root / (self.approval["proxy"] + ".json")).write_text("{}")
        with self.assertRaisesRegex(ValueError, "approved digest"):
            self.load(env)

    def test_unproved_routes_and_changed_operator_structured_output_offer_are_not_projected(self):
        self.receipt["results"]["private_replay"] = fixture.result("failed")
        with self.assertRaisesRegex(ValueError, "required guarded"):
            self.load(self.stage())
        self.receipt["results"]["private_replay"] = fixture.result()
        self.stage()
        self.config["native_output_schemas"][self.model] = False
        with self.assertRaisesRegex(ValueError, "structured-output offer"):
            managed.preview_guarded_activation(self.config, self.path, self.digest, self.target)

    def test_bad_activation_stops_entrypoint_before_opening_credentials_or_state(self):
        env = {**self.stage(), "ROST_ROUTES_FILE": str(self.registry_path),
               "ROST_MODEL_BUDGETS": json.dumps(self.config["budgets"])}
        with patch.dict(gateway.os.environ, {**env, a.TARGET_ENV: "other-tenant"}, clear=True), \
             patch.object(gateway, "Ledger") as ledger, patch.object(gateway, "Continuations") as store, \
             patch.object(gateway, "BoundedServer") as server, patch.object(gateway.os, "umask"):
            with self.assertRaisesRegex(ValueError, "isolated target"):
                gateway.main()
        ledger.assert_not_called()
        store.assert_not_called()
        server.assert_not_called()

    def test_valid_entrypoint_passes_the_same_approved_contract_to_the_handler(self):
        env = {**self.stage(), "ROST_ROUTES_FILE": str(self.registry_path),
               "ROST_MODEL_BUDGETS": json.dumps(self.config["budgets"])}
        contract, = self.load(env).contracts
        ledger = gateway.Ledger(self.root / "ledger.sqlite", model_limits=self.config["budgets"])
        original_read = Path.read_text

        def fixture_read(path, *args, **kwargs):
            return "synthetic" * 7 if path == Path("/run/secrets/capability_key") else original_read(path, *args, **kwargs)

        with patch.dict(gateway.os.environ, env, clear=True), patch.object(Path, "read_text", fixture_read), \
             patch.object(gateway, "Ledger", return_value=ledger), patch.object(gateway, "Continuations"), \
             patch.object(gateway.os, "umask"), patch.object(gateway, "BoundedServer") as server, \
             patch.object(gateway, "handler", wraps=gateway.handler) as handler:
            gateway.main()
        self.assertEqual(handler.call_args.kwargs["guarded_contracts"], (contract,))
        server.return_value.serve_forever.assert_called_once()

    @unittest.skipUnless(shutil.which("node"), "Node is needed for the Rakazo adapter smoke")
    def test_existing_rakazo_adapters_accept_generated_env_and_filter_unqualified_features(self):
        self.stage()
        review = managed.preview_guarded_activation(self.config, self.path, self.digest, self.target)
        alias, = review["guardedCapabilities"]
        adapters = fixture.AZURE / "rakazo/packages/adapters/src"
        script = r'''
import fs from "node:fs";
import assert from "node:assert/strict";
const { managedReasoning, managedEffort } = await import(process.argv[1]);
const { managedModalities } = await import(process.argv[2]);
const [env, alias] = JSON.parse(fs.readFileSync(0, "utf8"));
assert.equal(managedEffort(alias, null, managedReasoning(env)), "medium");
assert.throws(() => managedEffort(alias, "high", managedReasoning(env)));
assert.deepEqual(managedModalities(env)[alias], ["text"]);
assert.equal(JSON.parse(env.CODEX_MODEL_STRUCTURED_OUTPUTS)[alias], false);
assert.equal(env.CODEX_DEFAULT_MODEL, "Gemini-4-Neon");
'''
        completed = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e", script,
             (adapters / "managed-reasoning.mjs").as_uri(), (adapters / "codex-inputs.mjs").as_uri()],
            input=json.dumps([{**review["composeEnv"], **review["appEnv"]}, alias]),
            capture_output=True, text=True, timeout=10)
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_preview_cli_performs_no_installation(self):
        self.stage()
        configuration = self.root / "models.json"
        configuration.write_text(json.dumps(self.config))
        cmd = [sys.executable, "-IB", str(fixture.AZURE / "configure_models.py"), "--config", str(configuration),
               "--preview-guarded-activation", str(self.path), "--activation-sha256", self.digest,
               "--target", self.target]
        prior = {path.name: path.read_bytes() for path in self.root.iterdir()}
        ok = subprocess.run(cmd, env=os.environ.copy(), capture_output=True, text=True, timeout=10)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(json.loads(ok.stdout)["target"], self.target)
        reject = subprocess.run([*cmd, "--apply"], capture_output=True, timeout=10)
        self.assertEqual(reject.returncode, 2, reject.stderr.decode())
        self.assertEqual(prior, {path.name: path.read_bytes() for path in self.root.iterdir()})


if __name__ == "__main__":
    unittest.main()
