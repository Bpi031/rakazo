import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("observer", Path(__file__).with_name("rost-job-observer.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ObserverTests(unittest.TestCase):
    def test_package_engine_requires_an_exact_operator_manifest_and_launcher(self):
        for engine in (None, "", "z" * 64):
            with self.assertRaises(ValueError):
                module.installed_compiler(engine)
        package = {"schema": "rost/private-development-release/v1",
                   "target": "x86_64-unknown-linux-gnu", "binaries": {"rost": "a"*64}}
        with patch.object(module, "installed_file", side_effect=["b"*64, package]) as installed:
            self.assertEqual(module.installed_compiler("a"*64), "b"*64)
            self.assertEqual([str(call.args[0]) for call in installed.call_args_list],
                             ["/opt/rost/bin/rost", "/opt/rost/BUILD_PROVENANCE.json"])
        for invalid in [package, dict(package, schema="untrusted"), dict(package,target="other")]:
            with patch.object(module, "installed_file", side_effect=["b"*64, invalid]):
                with self.assertRaises(ValueError):
                    module.installed_compiler("c"*64 if invalid is package else "a"*64)
        with self.assertRaises(ValueError):
            module.installed_file(self.path, 4096)

    def test_completion_timing_is_advisory_and_never_inferred_from_a_stop(self):
        completed={"schema":"rost/solve-job/v1","status":"completed","checked_candidate":{"stage":3},
                   "elapsed_wall_s":60.3811}
        with patch.object(module,"installed_compiler",return_value="f"*64):
            self.assertEqual(self.observe(completed)["timing"],{"elapsedSeconds":60.381,
                             "source":"a"*64, "compiler":"f"*64, "requestedSeconds":21600})
            for change in [{"status":"stopped"},{"status":"failed"},{"elapsed_wall_s":-1},
                           {"checked_candidate":None},{"observed_status":"recovery_required"}]:
                self.assertNotIn("timing", self.observe({**completed,**change}))
        with patch.object(module,"installed_compiler",side_effect=ValueError("not matched")):
            self.assertEqual(self.observe(completed)["outcome"],"candidate_needs_validation")

    def test_team_observer_stays_within_the_selected_own_or_shared_root(self):
        for prefix in ('bots/a', 'shared'):
            root = self.root / prefix
            (root / 'job').mkdir(parents=True)
            (root / 'job/intent.json').write_bytes(self.path.read_bytes())
            (root / 'foreign').symlink_to(self.root / 'job', target_is_directory=True)
            with patch.object(module.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0,
                    json.dumps({'schema': 'rost/solve-job/v1', 'status': 'running'}).encode())) as run:
                self.assertEqual(module.observe('job', workspace=root)['status'], 'running')
                self.assertEqual(run.call_args.args[0][-1], str(root / 'job'))
                with self.assertRaises(ValueError): module.observe('foreign', workspace=root)
                self.assertEqual(run.call_count, 1)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        (self.root / "job").mkdir()
        self.intent = {"schema": "rost/solve-intent/v1", "created_utc": 100, "created_monotonic": 100,
                       "policy_sha256": "a"*64, "rost_sha256": "b"*64, "maximum_deadline_utc": 21700,
                       "max_seconds": 21600, "seconds": 21600, "threads": 0, "seed": 42}
        self.path = self.root / "job/intent.json"
        self.path.write_text(json.dumps(self.intent))

    def observe(self, status=None):
        with patch.object(module.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(
                status or {"schema": "rost/solve-job/v1", "status": "running"}).encode())) as run:
            result = module.observe("job", workspace=self.root)
        self.assertEqual(run.call_args.args[0], ["/opt/rost/bin/rost", "job", "status", "--out", str(self.root / "job")])
        self.assertEqual(run.call_args.kwargs["timeout"], 10)
        return result

    def test_observes_without_modifying_files_and_preserves_binding_during_preparation(self):
        before = self.path.read_bytes()
        first = self.observe()
        self.assertEqual(self.path.read_bytes(), before)
        self.assertNotIn("observedStatus", first)
        self.intent["inputs"] = [{"path": "private", "sha256": "c"*64}]
        self.path.write_text(json.dumps(self.intent))
        self.assertEqual(self.observe()["binding"], first["binding"])
        self.intent["created_utc"] += 1
        self.path.write_text(json.dumps(self.intent))
        self.assertNotEqual(self.observe()["binding"], first["binding"])

    def test_review_evidence_requires_exact_job_inputs_and_saved_candidate_readback(self):
        policy = self.root / "case.rost"
        policy.write_bytes(b"test")
        digest = hashlib.sha256(policy.read_bytes()).hexdigest()
        job = self.root / "job"
        (job / "worker.log").touch()
        self.intent.update(policy=str(policy), policy_sha256=digest, cwd=str(self.root),
                           inputs=[{"path": str(policy), "sha256": digest}])
        self.path.write_text(json.dumps(self.intent))
        proof = dict(policy=str(policy.relative_to(self.root.parent)), source=digest,
                     cwd=self.root.name, compiler=self.intent["rost_sha256"], inputs=[],
                     binding=self.observe()["binding"])
        status = {"schema": "rost/solve-job/v1", "status": "running"}
        solution = job / "checked" / "one" / "solution.json"
        solution.parent.mkdir(parents=True)
        solution.write_bytes(b"{}")
        sha = hashlib.sha256(solution.read_bytes()).hexdigest()
        receipt = {"schema": "rost/validation-readback/v1", "solution_sha256": sha,
                   "policy": {"source_sha256": digest, "original_policy": True}}

        def cli(args, **kwargs):
            if args[1] == "validate":
                self.assertEqual(args[2:], [str(policy), "--solution", str(solution), "--json"])
                kwargs["stdout"].write(json.dumps({"schema": "rost/validation/v1", "status": "valid",
                                                   "ok": True, "validation_readback": receipt}).encode())
                return subprocess.CompletedProcess(args, 0)
            self.assertEqual(args[1:3], ["job", "status"])
            return subprocess.CompletedProcess(args, 0, json.dumps(status).encode())

        with patch.object(module.subprocess, "run", side_effect=cli):
            def read():
                return module.observe("job", workspace=self.root, proof=proof)["revisionEvidence"]
            self.assertEqual(read(), "applied")
            status.update(status="completed", checked_candidate={"solution": str(solution), "solution_sha256": sha})
            self.assertEqual(read(), "validated")
            proof["compiler"] = "c"*64
            with patch.object(module, "installed_compiler", return_value="c"*64):
                self.assertEqual(read(), "validated")
            with patch.object(module, "installed_compiler", return_value="d"*64):
                with self.assertRaisesRegex(ValueError, "unmatched revision"):
                    read()
            proof["compiler"] = self.intent["rost_sha256"]
            del status["checked_candidate"]["solution"]
            other = job / "checked" / "two" / "solution.json"
            other.parent.mkdir()
            other.write_bytes(b"not the selected candidate")
            self.assertEqual(read(), "validated")
            status["checked_candidate"]["solution_sha256"] = "f" * 64
            with self.assertRaisesRegex(ValueError, 'missing checked candidate'):
                read()
            status["checked_candidate"]["solution_sha256"] = sha
            receipt["policy"]["original_policy"] = False
            with self.assertRaisesRegex(ValueError, 'validation not bound'):
                read()
            receipt["policy"]["original_policy"] = True
            receipt["solution_sha256"] = "0" * 64
            with self.assertRaisesRegex(ValueError, 'validation not bound'):
                read()
            policy.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, 'inputs do not match'):
                read()
            proof["binding"] = "1" * 64
            with self.assertRaisesRegex(ValueError, 'identity changed'):
                read()

    @unittest.skipUnless(os.environ.get("ROST_PRIORITY_TEST_BIN"), "local validator required")
    def test_compact_job_status_with_real_rost_validator_and_no_solver(self):
        binary = os.environ["ROST_PRIORITY_TEST_BIN"]
        policy = self.root / "case.rost"
        policy.write_text("""#!rost v0.1
calendar:
    start = 2026-10-01
    end = 2026-10-01
shifts:
    shift D start=08:00 end=16:00
staff:
    person A tags worker
rules:
    hard coverage:
        count({p in people where assigned(p, D, 2026-10-01)}) >= 1
""")
        job = self.root / "job"
        (job / "worker.log").touch()
        solution = job / "checked" / "one" / "solution.json"
        solution.parent.mkdir(parents=True)
        solution.write_text(json.dumps({"assignments": [{"person": "A", "date": "2026-10-01", "shift": "D"}]}))
        sha = hashlib.sha256(policy.read_bytes()).hexdigest()
        self.intent.update(policy=str(policy), policy_sha256=sha, cwd=str(self.root),
                           inputs=[{"path": str(policy), "sha256": sha}])
        proof = dict(policy=str(policy.relative_to(self.root.parent)), source=sha,
                     cwd=self.root.name, compiler=self.intent["rost_sha256"], inputs=[])
        status = {"status": "completed", "checked_candidate": {
            "solution_sha256": hashlib.sha256(solution.read_bytes()).hexdigest()}}
        run = subprocess.run

        def validator(args, **kwargs):
            self.assertEqual(args[1], "validate")
            return run([binary, *args[1:]], **kwargs)

        with patch.object(module.subprocess, "run", side_effect=validator):
            self.assertEqual(module.checked_revision(proof, self.intent, status, self.root, job),
                             {"revisionEvidence": "validated",
                              "solutionSha256": status["checked_candidate"]["solution_sha256"]})

    def test_path_escapes_and_symlinked_intent_never_execute_any_command(self):
        with patch.object(module.subprocess, "run") as run:
            for path in ["/tmp/job", "../job", "job/../job", "job//x", "job\0x", "", "."]:
                with self.subTest(path=path), self.assertRaises((ValueError, OSError)):
                    module.observe(path, workspace=self.root)
            self.path.unlink()
            self.path.symlink_to(self.root / "elsewhere")
            with self.assertRaises((ValueError, OSError)):
                module.observe("job", workspace=self.root)
            run.assert_not_called()

    def test_recovery_signal_and_invalid_status_or_oversize_fail_closed(self):
        result = self.observe({"schema": "rost/solve-job/v1", "status": "running", "observed_status": "recovery_required"})
        self.assertEqual(result["observedStatus"], "recovery_required")
        with self.assertRaises(ValueError):
            self.observe({"schema": "not-rost", "status": "completed"})
        with patch.object(module.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"x"*65537)):
            with self.assertRaises(ValueError):
                module.observe("job", workspace=self.root)

    def test_all_known_phases_preserve_status_and_never_claim_early_completion(self):
        for status in module.JOB_STATUSES:
            with self.subTest(status=status):
                result = self.observe({"schema": "rost/solve-job/v1", "status": status})
                self.assertEqual(result['status'], status)
                if status in ('reserved', 'preparing', 'starting', 'running', 'stopping', 'checking'):
                    self.assertEqual(result['outcome'], 'running')
                if status in ('failed', 'recovery_required'):
                    self.assertEqual(result['outcome'], 'technical_failure')
        for status in ('starting', 'checking'):
            result = self.observe({'schema':'rost/solve-job/v1', 'status':status,
                'native_terminal':{'status':'native_returned','native_status':3,'stage':0,'solution_count':0}})
            self.assertEqual(result['outcome'], 'running')

    def test_unknown_missing_and_invalid_phases_are_not_progress_or_proofs(self):
        for status in (None, 3, [], {}, 'unknown', ''):
            with self.subTest(status=status), self.assertRaises(ValueError):
                self.observe({'schema':'rost/solve-job/v1', 'status':status})
        with self.assertRaises(ValueError):
            self.observe({'schema':'rost/solve-job/v1'})
        with self.assertRaises(ValueError):
            self.observe({'schema':'rost/solve-job/v1','status':'running','observed_status':'unknown'})
