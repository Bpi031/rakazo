"""Offline regression for gateway smoke evidence and packaged source identity."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


RUNTIME = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, RUNTIME / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


build = load("gateway_build_evidence", "build.py")
fixture = load("gateway_fixture", "runtime/gateway_status_smoke.py")
proxy = load("gateway_proxy_fixture", "runtime/gateway_proxy_smoke.py")
export = load("gateway_proxy_export", "export_images.py")
prepare = load("gateway_context_prepare", "prepare.py")


class GatewayBuildEvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = fixture.smoke(RUNTIME / "runtime/inference_gateway.py")
        cls.manifest = {"rakazo_commit": "a" * 40, "overlay_sha256": "b" * 64,
                        "files": {build.WORKER_TRANSPORT: "c" * 64,
                                  "runtime/inference_gateway.py": cls.report["gatewaySha256"],
                                  **{f"runtime/{name}": digest for name, digest in cls.report["gatewayModules"].items()}}}
        cls.images = {role: {"id": "sha256:" + digit * 64}
                      for role, digit in (("app", "1"), ("gateway", "2"), ("computer", "3"))}

    def identity(self, *, worker="c" * 64, report=None, banner="codex-cli 0.144.5", passed=False):
        return build.gateway_pair_identity(self.manifest, worker, self.report if report is None else report,
                                           banner, self.images, worker_smoke_passed=passed)

    def test_pair_receipt_binds_sources_and_image_ids(self):
        receipt = self.identity(passed=True)
        self.assertEqual(receipt["rakazo_commit"], self.manifest["rakazo_commit"])
        self.assertEqual(receipt["overlay_sha256"], self.manifest["overlay_sha256"])
        self.assertEqual(receipt["worker_image_id"], self.images["app"]["id"])
        self.assertEqual(receipt["gateway_image_id"], self.images["gateway"]["id"])
        self.assertEqual(receipt["computer_image_id"], self.images["computer"]["id"])
        self.assertEqual(receipt["codex_version"], "0.144.5")
        self.assertLessEqual({"gateway/lifecycle.py", "gateway/routes.py", "gateway/settings.py",
                              "gateway/state.py", "gateway/requesty_chat.py", "gateway/images.py",
                              "gateway/errors.py"}, receipt["gateway_module_sha256"].keys())
        self.assertEqual(receipt["signed_status"], "passed")
        self.assertEqual(self.identity()["signed_status"], "legacy_worker_not_qualified")

    def test_preview_uses_current_sources_on_the_real_integrated_base(self):
        revision = next(iter(prepare.INTEGRATED_CNL_PREVIEWS))
        patch_file = prepare.preview_cnl_patch(revision)
        paths = set(prepare.PREVIEW_GATEWAY_RUNTIME_SOURCES)
        paths.update(re.findall(r"^--- a/(.+)$", patch_file.read_text(), re.M))
        with tempfile.TemporaryDirectory() as root:
            base = Path(root) / "base"
            prepare.export_commit(prepare.ROOT, revision, base, paths.__contains__)
            prepare.apply_preview_patch(base, patch_file)
            fingerprints = set()
            for frozen in (False, True):
                tree = Path(root) / str(frozen)
                shutil.copytree(base, tree)
                fingerprints.add(prepare.apply_preview_gateway_status(tree, frozen=frozen))
                for name in prepare.PREVIEW_GATEWAY_RUNTIME_SOURCES:
                    actual = (tree / name).read_bytes()
                    if frozen and name in prepare.PROTOCOL_SOURCES:
                        self.assertIn(b'protocol: "0.144.5"', actual)
                    else:
                        self.assertEqual(actual, (prepare.ROOT / name).read_bytes(), name)
                (tree / "packages/adapters/src/runs/turn/run-model-turn.ts").write_text("stale")
                with self.assertRaisesRegex(ValueError, "runtime differs.*run-model-turn"):
                    prepare.verify_preview_worker(tree, frozen=frozen)
            self.assertEqual(len(fingerprints), 2)
            changed = base / "packages/db/src/threads/thread-steering.ts"
            changed.write_text("unreviewed upstream changes")
            with self.assertRaisesRegex(ValueError, "unreviewed preview worker base.*thread-steering"):
                prepare.apply_preview_gateway_status(base)
            self.assertFalse((base / prepare.PREVIEW_STATUS_MODULE).exists())

    def test_docker_index_is_the_launch_id_and_amd64_manifest_is_fenced_on_resume(self):
        tag = "rost-rakazo-app:fixture"
        root = {"Id": "sha256:" + "1" * 64}
        platform = {"Id": "sha256:" + "2" * 64, "Os": "linux", "Architecture": "amd64"}
        old = {"tag": tag, "id": platform["Id"]}
        record = build.recorded_image(tag, root, platform, old)
        self.assertEqual(record, {"tag": tag, "id": root["Id"], "platform_id": platform["Id"]})
        self.assertEqual(build.recorded_image(tag, root, platform, record), record)
        with self.assertRaisesRegex(ValueError, "reused image drift"):
            build.recorded_image(tag, {"Id": "sha256:" + "3" * 64}, platform, record)
        with self.assertRaisesRegex(ValueError, "reused image drift"):
            build.recorded_image(tag, root, {**platform, "Id": "sha256:" + "3" * 64}, old)
        with self.assertRaisesRegex(ValueError, "Linux AMD64"):
            build.recorded_image(tag, root, {**platform, "Architecture": "arm64"})

    def test_team_postgres_smokes_require_one_reviewed_path_per_fixture(self):
        names = ("team-postgres-smoke.ts", "team-workflows-postgres-smoke.ts")
        legacy = tuple(f"packages/adapters/src/{name}" for name in names)
        current = tuple(f"packages/adapters/src/teams/{name}" for name in names)
        for layout in (legacy, current):
            with self.subTest(layout=layout):
                self.assertEqual(build.team_postgres_smokes({f"rakazo/{path}" for path in layout}), layout)
        for layout in (legacy[:1], legacy + current, ("elsewhere/" + names[0], current[1])):
            with self.subTest(layout=layout), self.assertRaisesRegex(ValueError, "one frozen Rakazo fixture"):
                build.team_postgres_smokes({f"rakazo/{path}" for path in layout})

    def test_pair_receipt_rejects_drift_and_misclassified_timeout(self):
        for changed in ({"worker": "d" * 64}, {"report": {**self.report, "gatewaySha256": "d" * 64}},
                        {"report": {**self.report, "gatewayModules": {}}},
                        {"report": {**self.report, "httpStatus": 200}},
                        {"report": {**self.report, "upstreamRequests": 2}}, {"banner": "not-codex 0.144.5"}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                self.identity(**changed)

    @unittest.skipUnless(os.getenv("ROST_TEST_LOOPBACK_PROXY") == "1", "requires synthetic localhost listeners")
    def test_loopback_proxy_buffers_only_the_negative_control_and_propagates_disconnect(self):
        result = proxy.smoke(RUNTIME / "runtime/inference_gateway.py")
        build.check_loopback_proxy_smoke(result, self.report["gatewaySha256"])
        for change in ({"dispatches": [1, 2, 1, 1]}, {"disconnectDrains": False},
                       {"actualDeploymentProxy": True}, {"providerUsed": True},
                       {"gatewaySha256": "0" * 64}, {"dispatches": [True, 1, 1, 1]}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                build.check_loopback_proxy_smoke({**result, **change}, self.report["gatewaySha256"])

    def test_proxied_codex_receipt_requires_exact_version_and_cannot_claim_live_work(self):
        report = dict.fromkeys(("guarded_loopback_proxy", "guarded_early_text_before_terminal",
                                "guarded_gateway_handler", "guarded_private_replay_after_resume", "scoped_tool_call",
                                "guarded_rejection_no_tool_or_retry", "gateway_errors_reported_no_retry",
                                "resume_new_process"), True)
        pair = self.identity()
        report.update(schema="rost/gateway-codex-loopback-smoke/v2", status="passed", version="codex-cli 0.144.5",
                      gatewaySha256=pair["gateway_source_sha256"], gatewayModules=pair["gateway_module_sha256"],
                      provider_requests=5, live_provider=False, license_read=False, solver_started=False)
        self.assertEqual(build.check_proxied_codex_smoke(report, "codex-cli 0.144.5", pair), report["schema"])
        for change in ({"version": "codex-cli 0.144.6"}, {"guarded_loopback_proxy": False},
                       {"guarded_gateway_handler": False}, {"guarded_private_replay_after_resume": False},
                       {"guarded_rejection_no_tool_or_retry": False}, {"live_provider": True},
                       {"schema": None}, {"gatewaySha256": "0" * 64}, {"gatewayModules": {}}, {"provider_requests": 6}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                build.check_proxied_codex_smoke({**report, **change}, "codex-cli 0.144.5", pair)

    def test_recovery_receipt_rejects_workbook_drift_and_faked_validation(self):
        workbook = b"PK\x03\x04synthetic-workbook-bytes"
        digest = hashlib.sha256(workbook).hexdigest()
        envelope = {"workbookBase64": base64.b64encode(workbook).decode("ascii"),
                    "receipt": {"workbookSha256": digest, "report": {
                        "schema": "rost/gateway-owned-recovery-smoke/v1", "synthetic": True,
                        "gatewayDispatches": 1, "newSolverJobs": 0, "validationCalls": 1, "verifiedWorkbooks": 1,
                        "editedWorkbookRejected": True, "duplicateRecoveryBlocked": True,
                        "providerCalled": False, "approvalGranted": False, "deliveryPublished": False,
                    }}}
        self.assertEqual(build.check_recovery_workbook(json.dumps(envelope).encode()), envelope)
        for change in ({"validationCalls": 0}, {"newSolverJobs": 1}, {"synthetic": False}, {"verifiedWorkbooks": True}):
            tampered = {**envelope, "receipt": {**envelope["receipt"], "report": {**envelope["receipt"]["report"], **change}}}
            with self.subTest(change=change), self.assertRaises(ValueError):
                build.check_recovery_workbook(json.dumps(tampered).encode())
        with self.assertRaisesRegex(ValueError, "verified readback"):
            build.check_recovery_workbook(json.dumps({**envelope, "workbookBase64": "UEsDBA=="}).encode())

    @unittest.skipUnless(os.getenv("ROST_TEST_RAKAZO_CHECKOUT"), "requires an isolated Rakazo checkout")
    def test_streamed_worker_smoke_exercises_the_real_adapter(self):
        checkout = Path(os.environ["ROST_TEST_RAKAZO_CHECKOUT"]).resolve(strict=True)
        self.assertFalse((checkout / ".env").exists(), "fixture requires a private test checkout without an .env")
        self.assertEqual((checkout / build.WORKER_STATUS.removeprefix("rakazo/")).read_bytes(),
                         (prepare.ROOT / prepare.PREVIEW_STATUS_MODULE).read_bytes())
        prepare.verify_preview_worker(checkout, frozen=os.getenv("ROST_TEST_CURRENT_WORKER") != "1")
        driver = (RUNTIME / "runtime/gateway_vitest_smoke.mjs").read_text(encoding="utf-8")
        source = (RUNTIME / "runtime/gateway_pair_smoke.test.ts").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as root:
            result = subprocess.run(["node", "--input-type=module", "-e", driver, "worker"], cwd=checkout,
                                    env={"PATH": os.environ["PATH"], "HOME": root, "TMPDIR": root, "CI": "true"},
                                    input=json.dumps({"source": source, "receipt": self.report}),
                                    capture_output=True, text=True, timeout=110)
        self.assertEqual(result.returncode, 0, result.stderr)
        build.check_app_smoke(json.loads(result.stdout), "worker", source)
        with self.assertRaises(ValueError):
            build.check_app_smoke({**json.loads(result.stdout), "passed": 7}, "worker", source)

    def test_export_only_reuses_proxy_receipts_pinned_in_the_original_build(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fixture = {"gateway-loopback-proxy-smoke.json": ("loopback_proxy_sha256", b"offline gateway evidence"),
                       "codex-loopback-proxy-smoke.json": ("codex_proxied_smoke_sha256", b"offline Codex evidence"),
                       "gateway-owned-delivery-smoke.json": ("owned_delivery_smoke_sha256", b"offline delivery evidence")}
            pair = {key: hashlib.sha256(data).hexdigest() for key, data in fixture.values()}
            for name, (_, data) in fixture.items():
                (root / name).write_bytes(data)
            build_path = root / "report.json"
            self.assertEqual(export.proxy_evidence(build_path, {"gateway_pair": pair}),
                             {name: data for name, (_, data) in fixture.items()})
            self.assertEqual(export.proxy_evidence(build_path, {"gateway_pair": {}}), {})
            (root / "gateway-loopback-proxy-smoke.json").write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "differs from the build"):
                export.proxy_evidence(build_path, {"gateway_pair": pair})


class GatewayContextRefreshTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.rakazo = self.root / "rakazo-checkout"
        self.rakazo.mkdir()
        self.revision = next(iter(prepare.INTEGRATED_CNL_PREVIEWS))
        self.context = self.root / "old"
        self.context.mkdir()
        self.observer = "rakazo/packages/adapters/src/rost-job-observer.py"
        self.legacy = {build.WORKER_TRANSPORT: b"pinned worker", self.observer: b"pinned observer",
                       "rost-preview/bin/rost": b"pinned original Rost bytes", "gurobi/notice": b"pinned notice",
                       "runtime/codex_session.py": b"pinned original wrapper"}
        for name, content in self.legacy.items():
            path = self.context / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
        preview = {"rost_input": "composition-preview", "rost_version": "0.1.8-dev.3", "gurobi_version": "14.0.0",
                   "rakazo_commit": "1" * 40, "rost_commit": "2" * 40, "rost_target": "x86_64-unknown-linux-gnu"}
        self.manifest = {**preview, "schema": "rost/azure-build-input/v1", "platform": "linux/amd64",
                         "license_included": False, "release_qualified": False,
                         "files": {name: hashlib.sha256(content).hexdigest() for name, content in self.legacy.items()}}
        manifest = self.context / "build-input.json"
        manifest.write_text(json.dumps(self.manifest))
        self.report = self.root / "report.json"
        self.report.write_text(json.dumps({**preview, "schema": "rost/azure-image-build/v1",
            "status": "built_unlicensed_smoke_passed", "license_used": False,
            "context_manifest_sha256": prepare.digest(manifest),
            "bases": {name: tag.split(":")[0] + "@sha256:" + "c" * 64
                      for name, tag in build.BASES.items() if name != "rust"}}))
        self.digest = prepare.digest(self.report)
        self.out = self.root / "new"

    def refresh(self, digest=None, apply_worker=None):
        def export_rakazo(source, revision, tree):
            self.assertEqual((source, revision), (self.rakazo.resolve(), self.revision))
            (tree / "packages/adapters/src").mkdir(parents=True)
            (tree.parent / self.observer).write_bytes(self.legacy[self.observer])
            (tree.parent / build.WORKER_TRANSPORT).write_bytes(b"new integrated worker")
            supervisor = tree / "infra/sandboxes/supervisor/Dockerfile"
            supervisor.parent.mkdir(parents=True)
            supervisor.write_text("ARG NODE_IMAGE=node:24-bookworm-slim@sha256:" + "d" * 64 + "\n")

        with (patch.object(prepare.subprocess, "check_output", return_value=self.revision.encode()),
              patch.object(prepare, "export_preview_rakazo", export_rakazo),
              patch.object(prepare, "apply_preview_patch") as cnl,
              patch.object(prepare, "apply_preview_gateway_status", apply_worker or self.apply_worker)):
            result = prepare.refresh_gateway_context(self.out, self.context, self.report, digest or self.digest,
                                                     self.rakazo, self.revision)
            cnl.assert_called_once_with(self.out.resolve() / "rakazo", prepare.HERE / prepare.INTEGRATED_CNL_PATCH)
            return result

    def apply_worker(self, tree):
        (tree.parent / build.WORKER_TRANSPORT).write_bytes(b"reviewed worker overlay")
        (tree.parent / build.WORKER_STATUS).write_bytes(b"reviewed status fixture")
        return "f" * 64

    def test_refresh_keeps_frozen_solver_bytes_base_images_and_distinct_tags(self):
        refreshed = self.refresh()
        self.assertEqual(build.verify(self.out), refreshed)
        self.assertFalse(refreshed["license_included"])
        self.assertEqual(refreshed["rakazo_commit"], self.revision)
        self.assertEqual(refreshed["files"]["runtime/rost-job-observer.py"], refreshed["files"][self.observer])
        for name in ("routes", "settings", "state", "requesty_chat", "images", "errors"):
            relative = f"runtime/gateway/{name}.py"
            self.assertEqual((self.out / relative).read_bytes(), (RUNTIME / relative).read_bytes())
            self.assertIn(relative, refreshed["gateway_refresh"]["changed_paths"])
        for name, content in self.legacy.items():
            self.assertEqual((self.context / name).read_bytes(), content)
            if name != build.WORKER_TRANSPORT:
                self.assertEqual((self.out / name).read_bytes(), content)
        expected = {name: tag for name, tag in build.BASES.items() if name != "rust"}
        approved = json.loads(self.report.read_bytes())["bases"]
        self.assertEqual(build.refreshed_base_images(refreshed, expected),
                         {**approved, "node_slim": "node@sha256:" + "d" * 64})
        old, new = build.image_tags(self.manifest), build.image_tags(refreshed)
        self.assertFalse(set(old.values()) & set(new.values()))
        self.assertNotEqual(new, build.image_tags({**refreshed, "gateway_worker_overlay_sha256": "d" * 64}))

    def test_refresh_rejects_report_or_source_drift_before_building(self):
        with self.assertRaisesRegex(ValueError, "reviewed digest"):
            self.refresh("a" * 64)
        (self.context / "rost-preview/bin/rost").write_bytes(b"not the pinned package")
        with self.assertRaisesRegex(ValueError, "build input drift"):
            self.refresh()
        self.assertFalse(self.out.exists())

    def test_refresh_rejects_any_change_outside_the_gateway_allowlist(self):
        def apply_with_unrelated_change(tree):
            self.apply_worker(tree)
            (tree.parent / "rost-preview/bin/rost").write_bytes(b"new solver bytes")
        with self.assertRaisesRegex(ValueError, "allowlist"):
            self.refresh(apply_worker=apply_with_unrelated_change)
        self.assertTrue((self.out / "PREPARATION_FAILED.json").is_file())
        self.assertFalse((self.out / "build-input.json").exists())


if __name__ == "__main__":
    unittest.main()
