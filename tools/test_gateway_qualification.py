"""Synthetic proof that guarded route evidence cannot drift or enable a route."""

from copy import deepcopy
from pathlib import Path
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest


AZURE = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"
sys.path.insert(0, str(AZURE))
try:
    import configure_models as managed
    from gateway import qualification as q
finally:
    sys.path.pop(0)

SHA = "a" * 64


def file_sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def result(status="passed", **details):
    return {"status": status, **({"evidenceSha256": SHA} if status != "unverified" else {}), **details}


def build_fixture():
    images = {name: {"id": "sha256:" + value * 64}
              for name, value in (("app", "b"), ("gateway", "c"), ("computer", "d"))}
    pair = {field: SHA for field in q.PAIR_HASHES}
    pair.update(schema="rost/gateway-pair-build/v1", rakazo_commit="f" * 40,
                codex_version="0.144.5", signed_status="passed", worker_status_version=2,
                codex_proxied_smoke_schema="rost/gateway-codex-loopback-smoke/v2",
                worker_image_id=images["app"]["id"], gateway_image_id=images["gateway"]["id"],
                computer_image_id=images["computer"]["id"],
                gateway_source_sha256=file_sha(managed.RUNTIME / "inference_gateway.py"),
                gateway_module_sha256={f"gateway/{path.name}": file_sha(path)
                                       for path in (managed.RUNTIME / "gateway").glob("*.py")})
    return {"schema": "rost/azure-image-build/v1", "status": "built_unlicensed_smoke_passed",
            "context_manifest_sha256": SHA, "license_used": False, "images": images, "gateway_pair": pair,
            "commands": [{"stage": stage, "returncode": 0} for stage in q.BUILD_STAGES]}


class QualificationTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name)
        self.name = "GPT-6.2-Sol-responses-fixture"
        config = json.loads((AZURE / "managed-models.requesty.example.json").read_text())
        neon, sol, _ = config["models"]
        neon["enabled"] = True
        native = {key: value for key, value in sol.items()
                  if key not in ("buffered_responses", "opaque_reasoning_replay")}
        native.update(model=self.name, label="Sol preview", enabled=False, guarded_responses=True,
                      upstream_api="responses", input_modalities=["text", "image"],
                      reasoning_efforts=["medium", "high"], parallel_tool_calls=True, max_output_tokens=16384)
        config["models"] = [neon, native]
        config["budgets"] = {key: value for key, value in config["budgets"].items() if key == neon["model"]}
        config["native_output_schemas"] = {neon["model"]: False, self.name: True}
        self.config = config
        self.build = build_fixture()
        self.build_path, self.build_sha = self.write("build.json", self.build)
        self.row, _, _, revision, self.profile = managed.guarded_candidate(
            self.config, self.name, self.build_path, self.build_sha)
        self.receipt = {
            "schema": q.SCHEMA, "probe": "approved-synthetic-live-upstream", "pairRevision": revision,
            "routeProfile": q.route_profile(self.row, self.profile), "results": {
                **{capability: result() for capability in q.REQUIRED}, "output_limit": result(tokens=16384),
                "user_images": result("failed"), "tool_images": result(), "cache_read": result(),
                "cache_write": result("unverified"), "structured_output": result(),
                "context_limit": result(tokens=123456), "parallel_tools": result("failed"),
            }, "efforts": {"medium": result(), "high": result("failed")},
        }

    def write(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value))
        return path, file_sha(path)

    def review(self):
        path, sha = self.write("receipt.json", self.receipt)
        return managed.review_guarded_candidate(self.config, self.name, self.build_path, self.build_sha, path, sha)

    def test_evidence_projects_only_the_separately_qualified_features(self):
        view = self.review()
        self.assertTrue(view["evidenceReady"])
        self.assertEqual(view["label"], "Sol preview")
        self.assertEqual(view["capabilities"], {
            "inputModalities": ["text"], "toolImages": True, "parallelTools": False, "structuredOutput": True,
            "compaction": False, "outputTokens": 16384, "contextTokens": 123456,
            "cacheRead": True, "cacheWrite": False, "reasoningEfforts": ["medium"], "defaultReasoningEffort": "medium",
        })
        for private in ("requesty.ai", "azure/gpt", "/run/secrets", SHA):
            self.assertNotIn(private, json.dumps(view))
        self.receipt["results"]["user_images"], self.receipt["results"]["tool_images"] = result(), result("failed")
        view = self.review()["capabilities"]
        self.assertEqual(view["inputModalities"], ["text", "image"])
        self.assertFalse(view["toolImages"])

    def test_missing_base_evidence_and_mismatched_budget_do_not_project_a_catalog(self):
        for name, change in (("same_proxy", result("failed")), ("stateless", result("unverified")),
                             ("output_limit", result(tokens=16385))):
            with self.subTest(name=name):
                previous = self.receipt["results"][name]
                self.receipt["results"][name] = change
                view = self.review()
                self.assertFalse(view["evidenceReady"])
                self.assertIsNone(view["capabilities"])
                self.assertEqual(view["missing"], [name])
                self.receipt["results"][name] = previous
        self.receipt["efforts"] = {}
        self.assertEqual(self.review()["missing"], ["default_effort"])

    def test_session_alias_changes_with_capabilities_not_when_evidence_is_refreshed(self):
        first = self.review()
        self.assertRegex(first["sessionModel"], r"^GPT-6\.2-Sol-responses-fixture\.g[0-9a-f]{64}$")
        self.receipt["results"]["tool_images"]["evidenceSha256"] = "b" * 64
        refreshed = self.review()
        self.assertNotEqual(first["qualificationRevision"], refreshed["qualificationRevision"])
        self.assertEqual(first["sessionModel"], refreshed["sessionModel"])
        self.receipt["results"]["tool_images"] = result("failed")
        self.assertNotEqual(first["sessionModel"], self.review()["sessionModel"])
        self.receipt["results"]["private_replay"] = result("failed")
        self.assertIsNone(self.review()["sessionModel"])

    def test_alias_protocol_worker_pin_and_runtime_changes_require_separate_evidence(self):
        replacements = [
            ({**self.row, "upstream_model": "vertex/gemini-4-neon"}, self.profile, self.build),
            ({**self.row, "upstream_api": "chat_completions"}, self.profile, self.build),
            ({**self.row, "model": "another-local-route"}, self.profile, self.build),
            (self.row, {**self.profile, "totalSeconds": 150}, self.build),
        ]
        for field, value in (("codex_version", "0.145.0"), ("worker_source_sha256", "b" * 64)):
            build = deepcopy(self.build)
            build["gateway_pair"][field] = value
            replacements.append((self.row, self.profile, build))
        for row, profile, build in replacements:
            with self.subTest(route=row["model"], upstream=row["upstream_model"]), self.assertRaises(ValueError):
                q.assess(row, "fixture", self.receipt, build, profile, output_cap=16384)
        self.config["native_output_schemas"][self.name] = False
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.review()

    def test_a_source_drift_or_missing_verified_build_fails_before_catalog_projection(self):
        for change in ("source", "image", "stages", "status", "repeated-stage", "stub-smoke"):
            with self.subTest(change=change):
                build = deepcopy(self.build)
                if change == "source":
                    build["gateway_pair"]["gateway_module_sha256"]["gateway/responses.py"] = SHA
                if change == "image":
                    build["images"]["gateway"]["id"] = "sha256:" + SHA
                if change == "stages":
                    build["commands"].pop()
                if change == "repeated-stage":
                    build["commands"].append(build["commands"][0])
                if change == "status":
                    build["gateway_pair"]["signed_status"] = "legacy_worker_not_qualified"
                if change == "stub-smoke":
                    build["gateway_pair"].pop("codex_proxied_smoke_schema")
                self.build_path, self.build_sha = self.write("drift.json", build)
                with self.assertRaises(ValueError):
                    self.review()

    def test_rejects_unapproved_evidence_bytes_and_free_form_payloads(self):
        path, digest = self.write("receipt.json", self.receipt)
        self.receipt["results"]["user_images"]["prompt"] = "synthetic private bytes"
        self.write("receipt.json", self.receipt)
        with self.assertRaisesRegex(ValueError, "approved digest"):
            q.read_evidence(path, digest)
        with self.assertRaisesRegex(ValueError, "unexpected data"):
            self.review()
        for data in ('{"x":1,"x":2}', '{"x":NaN}'):
            path.write_text(data)
            with self.assertRaisesRegex(ValueError, "invalid gateway evidence"):
                q.read_evidence(path, file_sha(path))
        link = self.root / "link.json"
        link.symlink_to(path)
        with self.assertRaisesRegex(ValueError, "regular file"):
            q.read_evidence(link, file_sha(path))

    def test_review_cli_cannot_install_and_configured_candidates_never_reach_the_legacy_picker(self):
        self.assertTrue(self.review()["evidenceReady"])
        deployment = self.root / "deployment"
        for directory in ("config", "secrets"):
            (deployment / directory).mkdir(parents=True)
        for file in (".env", "config/app.env", "config/routes.json"):
            (deployment / file).touch()
        (deployment / "secrets/requesty_key").write_text("fixture-not-a-key\n")
        managed.install(deployment, self.config)
        self.assertNotIn(self.name, (deployment / "config/app.env").read_text())
        self.assertNotIn(self.name, (deployment / ".env").read_text())
        path, _ = self.write("config.json", self.config)
        receipt_path, receipt_sha = self.write("receipt-cli.json", self.receipt)
        base = [sys.executable, "-IB", str(AZURE / "configure_models.py"), "--config", str(path)]
        build = ["--build-report", str(self.build_path), "--build-sha256", self.build_sha]
        for mode, extra, expected in (
            ("--guarded-subject", [], 0),
            ("--review-guarded", ["--route-receipt", str(receipt_path), "--receipt-sha256", receipt_sha], 0),
            ("--guarded-subject", ["--apply"], 2),
        ):
            with self.subTest(mode=mode, extra=extra):
                reply = subprocess.run([*base, mode, self.name, *build, *extra],
                                       cwd=self.root, env=os.environ.copy(), capture_output=True, timeout=10)
                self.assertEqual(reply.returncode, expected, reply.stderr.decode())
                if not expected:
                    document = json.loads(reply.stdout)
                    self.assertEqual(document.get("routeProfile", self.receipt["routeProfile"]),
                                     self.receipt["routeProfile"])
                    self.assertTrue(document.get("evidenceReady", mode == "--guarded-subject"))
        self.config["models"][1]["enabled"] = True
        with self.assertRaisesRegex(ValueError, "must remain disabled"):
            managed.prepare(self.config)


if __name__ == "__main__":
    unittest.main()
