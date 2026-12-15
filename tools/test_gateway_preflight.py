"""Guarded staging preflight rejects mismatched observations without changing anything."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import test_gateway_qualification as fixture
from gateway import preflight


class PreflightTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.proxy = self.root / "rendered-proxy.conf"
        self.proxy.write_bytes(b"synthetic reviewed rendered proxy")
        self.socket = self.root / "docker.sock"
        self.socket.touch()
        self.target = "isolated-gateway-test"
        self.containers = {name: digit * 64 for name, digit in zip(preflight.ROLES, "abcd")}
        self.images = {name: "sha256:" + digit * 64 for name, digit in zip(("app", "gateway", "computer"), "123")}
        self.started = "2026-12-09T01:02:03.123456789Z"
        self.preview = {"target": self.target, "approvedImages": self.images, "pairRevision": fixture.SHA,
                        "proxyRevision": fixture.file_sha(self.proxy), "composeEnv": {"CODEX_DEPLOYMENTS": "fixture"},
                        "appEnv": {"CODEX_DEFAULT_MODEL": "fixture"},
                        "inferenceEnv": {"ROST_GUARDED_TARGET": self.target}}

    def docker_fixture(self, *, role=None, changes=None, platform="linux/amd64"):
        rows = {name: [container, self.images[preflight.ROLES[name]], "running", self.started, 0,
                       self.target, name, self.target if name != "computer" else None]
                for name, container in self.containers.items()}
        for i, value in (changes or {}).items():
            rows[role][i] = value

        def run(argv, **options):
            self.assertEqual(argv[:3], ["docker", "--host", "unix://" + str(self.socket)])
            self.assertEqual(set(options["env"]), {"PATH"})
            self.assertIs(options["check"], True)
            self.assertIs(options["capture_output"], True)
            if argv[3:5] == ["container", "inspect"]:
                self.assertEqual(argv[5], "--format")
                self.assertNotIn("Config.Env", argv[6])
                self.assertEqual(argv[7:], list(self.containers.values()))
                body = "\n".join("\t".join(json.dumps(field) for field in row) for row in rows.values()) + "\n"
            elif argv[3:7] == ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}"]:
                self.assertIn(argv[7], self.images.values())
                body = platform + "\n"
            else:
                self.fail("the preflight attempted a non-inspection Docker operation")
            return subprocess.CompletedProcess(argv, 0, body.encode(), b"")

        return Mock(side_effect=run)

    def observe(self, **options):
        runner = self.docker_fixture(**options)
        with patch.object(Path, "is_socket", return_value=True):
            result = preflight.inspect_isolated(self.socket, self.target, self.containers, self.images, run=runner)
        self.assertEqual(runner.call_count, 4)
        return result

    def write(self, filename, document):
        path = self.root / filename
        path.write_text(json.dumps(document))
        return path, fixture.file_sha(path)

    def bundle(self, observed, *, observed_at=1000, drain=None, change_kind=None, checks=None):
        subject = preflight.staging_subject(self.preview, self.proxy, observed)
        digests = {}
        for kind, names in preflight.PROOFS.items():
            proof = {"schema": "rost/gateway-staging-proof/v1", "kind": kind, "subject": subject,
                     "checks": dict.fromkeys(names, True)}
            if kind == change_kind:
                proof["checks"].update(checks or {})
            raw = json.dumps(proof).encode()
            digest = hashlib.sha256(raw).hexdigest()
            (self.root / (digest + ".json")).write_bytes(raw)
            digests[kind] = digest
        return self.write("gates.json", {"schema": "rost/gateway-staging-gates/v1", "subject": subject,
                                        "observedAt": observed_at, "proofs": digests,
                                        "drain": drain if drain is not None else
                                        {"activeInferenceRequests": 0, "activeAgentTurns": 0}})

    def test_exact_isolated_stack_and_fresh_evidence_still_do_not_authorize_a_rollout(self):
        observed = self.observe()
        path, digest = self.bundle(observed)
        result = preflight.verify_gates(path, digest, self.preview, self.proxy, observed, now=1200)
        self.assertEqual(result, {"schema": "rost/gateway-staging-preflight/v1", "target": self.target,
                                  "evidenceMatches": True, "rolloutAuthorized": False, "productionTouched": False})

    def test_rejects_default_socket_or_remote_like_argument_before_docker_inspection(self):
        for path in (self.socket, Path("docker.sock"), Path("ssh://fixture")):
            runner = Mock()
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "explicit local"):
                preflight.inspect_isolated(path, self.target, self.containers, self.images, run=runner)
            runner.assert_not_called()

    def test_fails_if_tag_drift_wrong_labels_nonrunning_container_or_architecture(self):
        cases = [
            ("worker", {1: "sha256:" + "9" * 64}, "linux/amd64"),
            ("worker", {5: "other-target"}, "linux/amd64"),
            ("inference", {7: "different-project"}, "linux/amd64"),
            ("computer", {5: None}, "linux/amd64"),
            ("api", {2: "dead"}, "linux/amd64"),
            ("worker", {}, "linux/arm64"),
        ]
        for role, changes, platform in cases:
            with self.subTest(role=role, changes=changes, platform=platform), self.assertRaises(ValueError):
                self.observe(role=role, changes=changes, platform=platform)

    def test_container_restart_catalog_and_rendered_proxy_invalidate_the_approval(self):
        observed = self.observe()
        path, digest = self.bundle(observed)
        restarted = self.observe(role="inference", changes={3: "2026-12-09T01:03:03Z", 4: 1})
        for current, preview in (
            (restarted, self.preview),
            (observed, {**self.preview, "appEnv": {"CODEX_DEFAULT_MODEL": "another"}}),
        ):
            with self.assertRaisesRegex(ValueError, "observed stack and catalog"):
                preflight.verify_gates(path, digest, preview, self.proxy, current, now=1100)
        self.proxy.write_bytes(b"different config")
        with self.assertRaisesRegex(ValueError, "rendered proxy"):
            preflight.verify_gates(path, digest, self.preview, self.proxy, observed, now=1100)

    def test_refuses_stale_observation_inflight_work_or_independent_proof_failure(self):
        observed = self.observe()
        cases = [
            ({"observed_at": 700}, "stale"),
            ({"observed_at": 1101}, "future"),
            ({"drain": {"activeInferenceRequests": 1, "activeAgentTurns": 0}}, "not drained"),
            ({"drain": {"activeInferenceRequests": 0, "activeAgentTurns": False}}, "not drained"),
            ({"change_kind": "checkpoint", "checks": {"same_scope_checkpoint_restored": False}}, "checkpoint proof"),
            ({"change_kind": "recovery", "checks": {"one_authenticated_delivery": False}}, "recovery proof"),
            ({"change_kind": "rollback", "checks": {"licensed_computers_unchanged": False}}, "rollback proof"),
        ]
        for options, error in cases:
            path, digest = self.bundle(observed, **options)
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, error):
                preflight.verify_gates(path, digest, self.preview, self.proxy, observed, now=1100)

    def test_partially_provisioned_preflight_mode_refuses_install_without_opening_credentials(self):
        argv = [sys.executable, "-IB", str(fixture.AZURE / "configure_models.py"),
                "--preflight-guarded-stack", str(self.root / "missing.json")]
        for flags in ([], ["--apply"]):
            with self.subTest(flags=flags):
                result = subprocess.run([*argv, *flags], capture_output=True, timeout=10)
                self.assertEqual(result.returncode, 2)
                self.assertIn(b"isolated inspection requires config", result.stderr)


if __name__ == "__main__":
    unittest.main()
