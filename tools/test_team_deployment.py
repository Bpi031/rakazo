"""Offline role/quota/build boundaries. The separate Linux oracle tests real enforcement."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
AZURE = ROOT / "scripts/deployment/azure"

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); return module

broker = load("team_broker", AZURE / "team_storage/broker.py")
session = load("team_session", AZURE / "runtime/codex_session.py")
configure = load("team_configuration", AZURE / "configure.py")
builder = load("team_builder", AZURE / "build.py")

class TeamDeploymentTests(unittest.TestCase):
    def test_build_resume_refuses_drift_running_and_unknown_images(self):
        value = {"schema": "rost/azure-image-build/v1", "status": "failed", "builder_sha256": "a" * 64,
                 "context_manifest_sha256": "frozen", "bases": {key: "node@sha256:" + "b" * 64 for key in builder.BASES},
                 "images": {"member": {"tag": builder.IMAGES["member"], "id": "sha256:" + "c" * 64}}}
        self.assertEqual(builder.checked_reuse(value, "frozen"), value)
        for changed in ({**value, "status": "running"}, {**value, "context_manifest_sha256": "other"},
                        {**value, "images": {"foreign": {}}}, {**value, "bases": {}}):
            with self.assertRaises(ValueError): builder.checked_reuse(changed, "frozen")
    def test_member_environment_has_no_numerical_or_license_capability(self):
        base = {"CODEX_MODEL": "model", "CODEX_INFERENCE_BASE_URL": "http://rost-inference:8080/v1",
                "CODEX_RUN_CAPABILITY": "scoped", "TEAM_COMPUTER_ROLE": "member", "GRB_LICENSE_FILE": "/secret"}
        _, environment = session.command(base, Path("/tmp/private"))
        self.assertEqual(environment["TEAM_COMPUTER_ROLE"], "member")
        self.assertFalse(any(name.startswith(("GRB_", "GUROBI", "ROST_RUNTIME", "ROST_AGENT_SKILL")) for name in environment))
        self.assertNotIn("/opt/rost", environment["PATH"])
        self.assertIn("/opt/office-python/bin", environment["PATH"])
        with self.assertRaises(ValueError): session.command({**base, "TEAM_COMPUTER_ROLE": "root"}, Path("/tmp/p"))

    def test_manager_environment_preserves_automatic_threads(self):
        _, environment = session.command({"CODEX_MODEL": "m", "CODEX_INFERENCE_BASE_URL": "http://rost-inference:8080/v1",
            "CODEX_RUN_CAPABILITY": "c", "TEAM_COMPUTER_ROLE": "manager"}, Path("/tmp/p"))
        self.assertEqual(environment["GUROBI_THREADS"], "0")
        self.assertEqual(environment["GRB_LICENSE_FILE"], "/run/rost-license/gurobi.lic")

    def test_member_image_has_no_solver_copy_stage(self):
        source = (AZURE / "Dockerfile.computer").read_text()
        member = source.split("AS member", 1)[1].split("FROM member AS manager", 1)[0]
        self.assertNotIn("COPY --from=rost-runtime", member)
        self.assertNotIn("requirements-solver", member)
        self.assertNotIn("/opt/rost/skills", member)
        self.assertIn("requirements-office.lock", member)
        self.assertIn("member_smoke.py", member)
        self.assertIn("COPY --from=rost-runtime /opt/gurobi", source)

    def test_quota_finite_properties(self):
        self.assertEqual(broker.quota_bytes(50_000_000_000), 50_000_000_000)
        for value in [True, False, None, "50000000000", 0, -1, 2**64, 50_000_000_001, 1024, float("inf")]:
            with self.subTest(value=value), self.assertRaises(ValueError): broker.quota_bytes(value)
        for amount in range(2048, 4096):
            self.assertEqual(broker.quota_bytes(amount * 512), amount * 512)

    def test_broker_rejects_traversal_and_commands_before_kernel(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory, patch.object(broker.os, "chown"):
            root = Path(directory).resolve(); data = root / "data"; data.mkdir()
            instance = broker.Broker(data, root / "control", "/must-not-run")
            for value in [{"operation": "status", "member": "../x"}, {"operation": "shell", "member": "a" * 64},
                          {"operation": "ensure", "member": "a" * 64, "home": "../x", "bytes": 50_000_000_000},
                          {"operation": "status", "member": "a" * 64, "command": "id"}]:
                with self.assertRaises(ValueError): instance.dispatch(value)
            for _ in range(32):
                with instance.connect() as db: self.assertEqual(db.execute("SELECT COUNT(*) FROM members").fetchone()[0], 0)

    def test_team_configuration_requires_both_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory) / "deploy"
            args = (out, "https://r.openai.azure.com/openai/v1", ["m"], Path("/srv/gurobi.lic"), "a@example.com", "postgres@sha256:" + "a" * 64)
            with self.assertRaises(ValueError): configure.configure(*args, team_data=Path("/srv/data"))
            self.assertFalse(out.exists())
            configure.configure(*args, team_data=Path("/srv/data"), storage_control=Path("/srv/control"))
            value = (out / ".env").read_text()
            self.assertIn("TEAM_MANAGEMENT_ENABLED=1", value)
            self.assertIn("ROST_DATA_ROOT=/srv/data", value)

if __name__ == "__main__": unittest.main()
