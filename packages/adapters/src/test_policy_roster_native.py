import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return vars(module)


native = load("policy-roster-native")
observer = load("rost-job-observer")
library = load("policy-priority-helper")
SYNTHETIC = """#!rost v0.1
calendar:
    start = 2027-01-01
    end = 2027-01-01
shifts:
    shift D start=08:00 end=16:00
staff:
    person A tags worker
rules:
    hard coverage:
        count({p in people where assigned(p, D, 2027-01-01)}) >= 1
"""


class NativeRerunTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.source = self.workspace / "policy.rost"
        self.source.write_text(SYNTHETIC)
        self.expected = {
            "policy": "workspace/policy.rost", "workingDirectory": "workspace",
            "inputs": [], "dependencies": [], "sourceSha256": library["sha"](self.source.read_bytes()),
            "compilerSha256": "a" * 64, "cnlSha256": library["sha"](b"review"),
            "cnlAssurance": "structured_complete",
        }
        self.request = {
            "operation": "attest", "id": "b" * 64, "out": "rost-reviewed-jobs/" + "b" * 64,
            "reviewDigest": "c" * 64, "launcherSha256": "a" * 64, "engineSha256": "a" * 64,
            "seconds": 900, "caseMonth": "2027-01", "expected": self.expected,
        }
        self.out = self.workspace / self.request["out"]
        self.calls = []
        self.state = "preparing"
        self.observed_status = None
        self.readiness = "ready"
        self.world = "e" * 64
        self.launches = []

        class Workbench:
            root = self.root
            version = "a" * 64
            rost = "/opt/rost/bin/rost"

            def inputs(_, ir, cwd, policy):
                return []

            def inspect(_, policy, cwd):
                return ({**self.expected, "compilerSha256": _.version,
                         "sourceSha256": library["sha"](self.source.read_bytes())},
                        {"calendar": {"start": "2027-01-01", "end": "2027-01-01"}}, self.source.read_bytes())

            def command(_, args, cwd, maximum=None):
                self.calls.append(tuple(args))
                if args[0] == "doctor":
                    return json.dumps({"schema": "rost/doctor/v1", "status": self.readiness,
                                       "ok": self.readiness == "ready"}).encode()
                if args[0] == "cnl":
                    if "--verify" not in args:
                        out = Path(args[3])
                        out.write_text("review")
                        sidecar = out.with_suffix(".cnl.review.json")
                        sidecar.write_text(json.dumps({"policy_edit": {
                            "schema": "rost/native-policy-edit-evidence/v1",
                            "captured_inputs_sha256": self.world,
                        }}))
                        out.with_suffix(".cnl.manifest.json").write_text(json.dumps({
                            "schema": "rost/cnl-integrity-manifest/v2-structured",
                            "translation_complete": True,
                            "source": {"sha256": library["sha"](self.source.read_bytes())},
                            "structured_review": {"sha256": library["sha"](sidecar.read_bytes())},
                            "dependencies": [],
                        }))
                    return b""
                if args[:2] == ["job", "status"]:
                    value = {"schema": "rost/solve-job/v1", "status": self.state,
                             "reserved_seconds": 900, "maximum_deadline_utc": 1900}
                    if self.observed_status:
                        value["observed_status"] = self.observed_status
                    return json.dumps(value).encode()
                raise AssertionError(args)
        self.work = Workbench()

    def launch_stub(self, argv, cwd, expectation):
        self.launches.append((argv, cwd, expectation))
        self.out.mkdir()
        (self.out / "intent.json").write_text(json.dumps({
            **{key: expectation[key] for key in ("policy", "cwd", "policy_sha256", "rost_sha256")},
            "schema": "rost/solve-intent/v1", "review_expectation": expectation, "seconds": 900,
            "max_seconds": 900, "created_utc": 1000, "created_monotonic": 500,
            "maximum_deadline_utc": 1900, "threads": 0, "seed": 0,
        }))
        return {"schema": "rost/solve-job/v1", "status": "preparing",
                "out": str(self.out), "reserved_seconds": 900}

    def run_helper(self, operation, launch=None):
        return native["run"]({**self.request, "operation": operation}, library, observer,
                             work=self.work, launch=launch or self.launch_stub)

    def test_does_not_dispatch_during_attestation_and_uses_exact_bounded_command(self):
        self.assertEqual(self.run_helper("attest"), {"ready": True})
        self.assertFalse(self.launches)
        self.assertFalse(self.out.exists())
        self.assertFalse((self.root / ".local/state/rost/approved-launches").exists())
        result = self.run_helper("start")
        self.assertEqual(result["reservedSeconds"], 900)
        argv, cwd, expectation = self.launches[0]
        self.assertEqual(argv, ["/opt/rost/bin/rost", "job", "start", "--policy", str(self.source),
                                "--out", str(self.out), "--seconds", "900", "--max-seconds", "900", "--background",
                                "--registry", str(self.root / ".local/state/rost/solve-jobs")])
        self.assertEqual(cwd, str(self.workspace))
        self.assertEqual(expectation["world_sha256"], self.world)
        intent = json.loads((self.out / "intent.json").read_text())
        self.assertEqual(result["binding"], observer["binding_for_intent"](intent))
        with self.assertRaisesRegex(ValueError, "already exists"):
            self.run_helper("start")
        self.assertEqual(len(self.launches), 1)

    def test_confirmed_job_receipt_rejects_changed_control_deadline(self):
        self.run_helper("start")
        command = self.work.command

        def changed(args, *options):
            raw = command(args, *options)
            if args[:2] == ["job", "status"]:
                value = json.loads(raw)
                value["maximum_deadline_utc"] += 300
                return json.dumps(value).encode()
            return raw

        self.work.command = changed
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.run_helper("observe")
        self.assertEqual(len(self.launches), 1)

    def test_lost_dispatch_response_can_only_observe_the_original_directory(self):
        def lost(*args):
            self.launch_stub(*args)
            raise TimeoutError()
        with self.assertRaises(TimeoutError):
            self.run_helper("start", lost)
        self.state = "completed"
        self.assertEqual(self.run_helper("observe")["status"], "terminal")
        self.world = "f" * 64
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.run_helper("observe")
        self.assertEqual(len(self.launches), 1)

    def test_terminal_only_observation_uses_the_private_dispatch_after_policy_changes(self):
        initial = self.run_helper("start")
        self.source.write_text("Changed policy")
        del self.request["expected"]
        with self.assertRaisesRegex(ValueError, "not terminal"):
            self.run_helper("observe_terminal")
        self.state = "completed"
        before = len(self.calls)
        self.assertEqual(self.run_helper("observe_terminal"), {**initial, "status": "terminal"})
        self.assertEqual(len(self.calls), before + 1)
        self.assertEqual(self.calls[-1][:2], ("job", "status"))
        self.observed_status = "recovery_required"
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.run_helper("observe_terminal")
        self.observed_status = None
        journal = self.root / ".local/state/rost/approved-launches"
        (journal / ("dispatch-" + self.request["id"] + ".json")).unlink()
        with self.assertRaisesRegex(ValueError, "proof is unavailable"):
            self.run_helper("observe_terminal")
        self.assertEqual(len(self.launches), 1)

    def test_lost_dispatch_before_intent_holds_the_host_for_every_request(self):
        def lost(*_):
            raise TimeoutError("launch outcome unknown")
        with self.assertRaises(TimeoutError):
            self.run_helper("start", lost)
        self.assertFalse(self.out.exists())
        with self.assertRaisesRegex(ValueError, "already been recorded"):
            self.run_helper("start")
        self.request.update(id="f" * 64, out="rost-reviewed-jobs/" + "f" * 64)
        with self.assertRaisesRegex(ValueError, "preceding.*needs recovery"):
            self.run_helper("attest")
        with self.assertRaisesRegex(ValueError, "preceding.*needs recovery"):
            self.run_helper("start")
        self.assertFalse(self.launches)

    def test_terminal_receipt_releases_the_host_without_releasing_the_consumed_id(self):
        original = dict(self.request)
        original_out = self.out
        self.run_helper("start")
        self.state = "completed"
        self.request.update(id="f" * 64, out="rost-reviewed-jobs/" + "f" * 64)
        self.out = self.workspace / self.request["out"]
        # Read-only preflight may see the verified terminal job, but does not remove its record.
        guard = self.root / ".local/state/rost/approved-launches"
        self.assertEqual(self.run_helper("attest"), {"ready": True})
        self.assertTrue((guard / "active.json").exists())

        def launch(*args):
            self.state = "preparing"
            return self.launch_stub(*args)
        self.run_helper("start", launch)
        self.assertEqual(len(self.launches), 2)
        self.assertEqual(json.loads((guard / "active.json").read_text())["id"], "f" * 64)

        # Simulate restoring the old workspace without its previous job output.
        (original_out / "intent.json").unlink()
        original_out.rmdir()
        self.request = original
        self.out = original_out
        with self.assertRaisesRegex(ValueError, "already been recorded"):
            self.run_helper("start")
        self.assertEqual(len(self.launches), 2)

    def test_host_lock_rejects_a_different_os_process_and_is_released(self):
        script = """
from pathlib import Path
import runpy, sys
native = runpy.run_path(sys.argv[1])
try:
    with native["dispatch_guard"](Path(sys.argv[2]), create=True):
        pass
except ValueError as error:
    assert str(error) == "An owned roster dispatch is already in progress", error
    sys.exit(29)
"""
        command = [sys.executable, "-B", "-c", script,
                   str(Path(__file__).with_name("policy-roster-native.py")), str(self.root)]
        with native["dispatch_guard"](self.root, create=True):
            denied = subprocess.run(command, capture_output=True, timeout=5)
            self.assertEqual(denied.returncode, 29, denied.stderr.decode())
        admitted = subprocess.run(command, capture_output=True, timeout=5, check=True)
        self.assertEqual(admitted.returncode, 0)

    def test_refuses_agent_readable_dispatch_state(self):
        path = self.root / ".local/state/rost/approved-launches"
        path.mkdir(parents=True, mode=0o755)
        with self.assertRaisesRegex(ValueError, "not private"):
            self.run_helper("start")
        self.assertFalse(self.launches)

    def test_missing_registry_lock_does_not_reset_a_consumed_dispatch(self):
        self.run_helper("start")
        root = self.root / ".local/state/rost/approved-launches"
        (root / "dispatch.lock").unlink()
        self.request.update(id="d" * 64, out="rost-reviewed-jobs/" + "d" * 64)
        with self.assertRaisesRegex(ValueError, "registry needs recovery"):
            self.run_helper("attest")
        with self.assertRaisesRegex(ValueError, "registry needs recovery"):
            self.run_helper("start")
        self.assertEqual(len(self.launches), 1)

    def test_active_registry_entry_and_unobserved_job_block_dispatch(self):
        registry = self.root / ".local/state/rost/solve-jobs"
        registry.mkdir(parents=True)
        (self.workspace / "prior-job").mkdir()
        (registry / ("a" * 64 + ".json")).write_text(json.dumps({"out": str(self.workspace / "prior-job")}))
        self.state = "running"
        with self.assertRaisesRegex(ValueError, "active"):
            self.run_helper("start")
        self.state = "failed"
        self.observed_status = "recovery_required"
        with self.assertRaisesRegex(ValueError, "needs recovery"):
            self.run_helper("attest")
        self.assertFalse(self.launches)

    def test_drift_and_unqualified_runtime_do_not_start(self):
        self.readiness = "runtime_not_ready"
        with self.assertRaisesRegex(ValueError, "not ready"):
            self.run_helper("start")
        self.readiness = "ready"
        self.source.write_text(SYNTHETIC + "\n# a later edit\n")
        with self.assertRaisesRegex(ValueError, "changed"):
            self.run_helper("start")
        self.assertFalse(self.launches)

    def test_symlink_parent_is_not_a_valid_owned_job_location(self):
        target = self.root / "outside"
        target.mkdir()
        self.out.parent.symlink_to(target, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "Symbolic"):
            self.run_helper("start")
        self.assertFalse(self.launches)

    @unittest.skipUnless(os.environ.get("ROST_PRIORITY_TEST_BIN"), "local Rost compiler required")
    def test_attests_current_structured_compiler_world_without_solving(self):
        work = library["Workbench"](self.root, os.environ["ROST_PRIORITY_TEST_BIN"])
        baseline = self.workspace / "baseline.rost"
        baseline.write_text(SYNTHETIC + "\n# baseline\n")
        capture = load("policy-workflow")
        snapshot = capture["run"]({
            "operation": "capture",
            "policy": "workspace/policy.rost",
            "workingDirectory": "workspace",
            "baseline": "workspace/baseline.rost",
            "baselineWorkingDirectory": "workspace",
        }, {**library, "Workbench": lambda: work})
        scope = native["reviewed_scope"](work, library, snapshot["candidate"], "2027-01", work.version)
        self.assertRegex(scope["world_sha256"], r"^[0-9a-f]{64}$")
        self.assertEqual(scope["policy_sha256"], self.expected["sourceSha256"])
        self.assertFalse(self.out.exists())


if __name__ == "__main__":
    unittest.main()
