"""Offline regression for archive admission, release signatures and promotion fences."""

from contextlib import nullcontext
from copy import deepcopy
import hashlib
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

AZURE = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"
sys.path.insert(0, str(AZURE))
import release_build as build  # noqa: E402
import release_manifest as manifest  # noqa: E402
import release_package as package  # noqa: E402
import release_rollout as rollout  # noqa: E402
from runtime import codex_session  # noqa: E402


def archive_rost(path, binary=None, extras=(), provenance=None):
    if binary is None:
        binary = bytearray(64)
        binary[:6], binary[16:20] = b"\x7fELF\x02\x01", b"\x03\x00\x3e\x00"
        binary = bytes(binary)
    files = {tool: binary for tool in package.REQUIRED}
    evidence = {"schema": "rost/private-development-release/v1", "version": "0.1.8-dev.3",
                "licence_files_embedded": False, "target": "x86_64-unknown-linux-gnu", "source_commit": "c" * 40,
                "binaries": {name: hashlib.sha256(body).hexdigest() for name, body in files.items()}}
    files.update({"LICENSE": b"test notice", "skills/rost/SKILL.md": b"fixture",
                  "BUILD_PROVENANCE.json": json.dumps({**evidence, **(provenance or {})}).encode(),
                  ".github/skills/test/SKILL.md": b"not installed"})
    with tarfile.open(path, "w:gz") as writer:
        for directory in ("./", "./skills", "./skills/rost", "./.github/"):
            member = tarfile.TarInfo(directory)
            member.type = tarfile.DIRTYPE
            writer.addfile(member)
        for name, body in files.items():
            member = tarfile.TarInfo("./" + name)
            member.size = len(body)
            writer.addfile(member, BytesIO(body))
        for name, kind in extras:
            member = tarfile.TarInfo(name)
            member.type = kind
            member.linkname = "../outside" if kind == tarfile.SYMTYPE else ""
            writer.addfile(member)
    return package.digest(path)


def identities(namespace, marker, app=None):
    return {role: app if role == "app" and app else f"{namespace}/{role}@sha256:{marker * 64}" for role in manifest.ROLES}


def lock_bytes(namespace, marker, app=None):
    return manifest.build_manifest(marker * 40, "a" * 40, {"version": "0.1.8-dev.3", "source_commit": "c" * 40,
        "archive_sha256": "d" * 64, "platform": "linux/amd64"}, identities(namespace, marker, app), manifest.CHECKS)


class PackageTests(unittest.TestCase):
    def test_rakazo_build_imports_only_tooling_at_the_packaged_rost_revision(self):
        def commit(repo, files):
            repo.mkdir(exist_ok=True)
            subprocess.run(["git", "-C", repo, "init", "-q"], check=True)
            for rel, content in files.items():
                destination = repo / rel
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_text(content)
            subprocess.run(["git", "-C", repo, "add", "--all"], check=True)
            subprocess.run(["git", "-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                            "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"], check=True)
            return subprocess.check_output(["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip()

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            recipes, tooling, fork = (root / name for name in ("recipes", "tooling", "fork"))
            azure = recipes / "scripts/deployment/azure"
            names = ("runtime/codex_session.py", "Dockerfile.computer", "requirements-office.lock", "Dockerfile.gateway",
                     "Dockerfile.release-gateway", "release_gateway_smoke.py", "Dockerfile.provided-agent", "release-roster-smoke.sh")
            recipe_sha = commit(recipes, {str(azure.relative_to(recipes) / name): name for name in names})
            helpers = (*build.HELPERS, "agent-report-reader.py", "test_agent_report_reader.py")
            fork_sha = commit(fork, {f"packages/adapters/src/{name}": name for name in helpers})
            rost_sha = commit(tooling, {"rost-io/readback.py": "pinned", "compiler.rs": "not in image",
                                      "scripts/deployment/office_harness/skills/office/SKILL.md": "office"})
            commit(tooling, {"rost-io/readback.py": "not selected"})
            archive, out = root / "rost.tar.gz", root / "contexts"
            checksum = archive_rost(archive, provenance={"source_commit": rost_sha})
            out.mkdir()
            with patch.object(build, "ROOT", recipes), patch.object(build, "HERE", azure):
                build_sha, package_data = build.contexts(out, fork, fork_sha, archive, checksum, rost_tooling=tooling)
            self.assertEqual((build_sha, package_data["source_commit"]), (recipe_sha, rost_sha))
            self.assertEqual((out / "computer/rost-source/rost-io/readback.py").read_text(), "pinned")
            self.assertEqual((out / "computer/office/skills/office/SKILL.md").read_text(), "office")
            self.assertFalse((out / "rost-tooling/compiler.rs").exists())

    def test_stage_round_trips_root_layout_and_ignores_nonruntime_agent_docs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / "supplied.tar.gz"
            sha = archive_rost(archive)
            value = package.stage_package(archive, sha, root / "staged")
            self.assertEqual(value["archive_sha256"], sha)
            staged = root / "staged/package"
            self.assertEqual((staged / "rost").stat().st_mode & 0o777, 0o755)
            self.assertEqual((staged / "skills/rost/SKILL.md").read_bytes(), b"fixture")
            self.assertFalse((staged / ".github").exists())
            with self.assertRaises(ValueError):
                package.stage_package(archive, sha, root / "staged")

    def test_reject_before_staging_if_undigested_or_unsafe(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive, out = root / "supplied.tar.gz", root / "staged"
            archive_rost(archive)
            with self.assertRaisesRegex(ValueError, "checksum"):
                package.stage_package(archive, "0" * 64, out)
            for member in ("../outside", "/absolute", "./rost", "./skills/rost/.env", "./skills/rost/solver.lic"):
                with self.subTest(member=member), self.assertRaises(ValueError):
                    package.stage_package(archive, archive_rost(archive, extras=[(member, tarfile.REGTYPE)]), out)
            for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE):
                with self.subTest(kind=kind), self.assertRaises(ValueError):
                    package.stage_package(archive, archive_rost(archive, extras=[("./skills/rost/file.py", kind)]), out)
            self.assertFalse(out.exists())

    def test_foreign_binaries_forged_inner_digest_and_licenses_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive, out = root / "supplied.tar.gz", root / "staged"
            for flags in ({"binary": b"not linux"}, {"provenance": {"licence_files_embedded": True}},
                          {"provenance": {"binaries": {tool: "0" * 64 for tool in package.REQUIRED}}}):
                with self.subTest(flags=flags), self.assertRaises(ValueError):
                    package.stage_package(archive, archive_rost(archive, **flags), out)
                self.assertFalse(out.exists())

    def test_provided_codex_manager_never_inherits_legacy_solver_settings(self):
        base = {"TEAM_COMPUTER_ROLE": "manager", "TEAM_ROST_RUNTIME": "provided", "CODEX_MODEL": "m",
                "CODEX_INFERENCE_BASE_URL": "http://rost-inference:8080/v1", "CODEX_RUN_CAPABILITY": "fixture",
                "GRB_LICENSE_FILE": "/must-not-propagate"}
        _, env = codex_session.command(base, Path("/tmp/fixture"))
        self.assertEqual(env["ROST_AGENT_SKILL_DIR"], "/opt/rost/skills/rost")
        self.assertTrue(env["PATH"].startswith("/opt/rost/bin:"))
        self.assertNotIn("gurobi", env["PATH"])
        self.assertNotIn("GRB_LICENSE_FILE", env)
        self.assertNotIn("ROST_RUNTIME_PYTHON", env)
        _, helper_env = codex_session.command({**base, "ROST_NATIVE_LANE": "helper"}, Path("/tmp/fixture"))
        self.assertNotIn("/opt/rost", helper_env["PATH"])


class SignatureTests(unittest.TestCase):
    def test_signed_release_rejects_tampering_wrong_key_and_unknown_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            private, public = make_keys(root)
            path = root / "release.json"
            data = lock_bytes("registry.example/private/rakazo", "a")
            path.write_bytes(data)
            signature = path.with_suffix(".json.sig")
            signature.write_bytes(manifest.sign(data, private))
            self.assertEqual(manifest.load_signed(path, public)[1], data)
            path.write_bytes(data.replace(b"0.1.8", b"0.1.9"))
            with self.assertRaisesRegex(ValueError, "signature"):
                manifest.load_signed(path, public)
            path.write_bytes(data)
            (root / "other").mkdir()
            _, other = make_keys(root / "other")
            with self.assertRaisesRegex(ValueError, "signature"):
                manifest.load_signed(path, other)
            invalid = manifest.decode(data)
            invalid["checks"].remove("native-roster")
            with self.assertRaisesRegex(ValueError, "unqualified"):
                manifest.sign(rollout.encoded(invalid), private)
            invalid = manifest.decode(data)
            invalid["images"]["app"] = "registry.example/private/rakazo/app:latest"
            with self.assertRaisesRegex(ValueError, "digest"):
                manifest.validate(invalid)


def make_keys(root):
    private, public = root / "private.pem", root / "public.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private)], check=True)
    subprocess.run(["openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)], check=True)
    return private, public


class FakeTarget:
    label, project, registry, socket = "staging", "synthetic", "registry.example/private/rakazo", "/not/a/socket"
    docker, health_hook, guard_hook = ("docker",), "health", "guard"

    def __init__(self, state, base):
        self.state, self.base = state, base
        self.pins, self.pending = state / "pins.json", state / "pending.json"
        self.pulls, self.up_calls, self.calls = [], [], []
        self.rows = [self.row(name, name[0], ref) for name, ref in base.items()]
        self.rows.append(self.row("postgres", "p", base["web"]))
        self.guard_fail = False
        self.health_fail = set()
        self.drift_on_pull = False
        self.other_config_changes = False

    def config(self, overlay):
        base = {k: {"image": v, "volumes": ["data:/data"]} for k, v in self.base.items()}
        for name, patch in overlay["services"].items():
            base[name].update(patch)
            if self.other_config_changes:
                base[name]["volumes"] = []
        return {"name": self.project, "services": base}

    def row(self, name, identity, ref):
        return {"Id": identity * 64, "Image": self.image(ref), "Config": {"Labels": {"com.docker.compose.project": self.project,
            "com.docker.compose.service": name}, "Hostname": name}, "Mounts": [{"Name": name}],
            "NetworkSettings": {"Networks": {"network": {"MacAddress": "stable"}}},
            "State": {"Status": "running", "StartedAt": f"started-{identity}"}}

    def image(self, ref):
        return "sha256:" + hashlib.sha256(ref.encode()).hexdigest()

    def containers(self):
        return deepcopy(self.rows)

    def pin_data(self):
        return rollout.Target.pin_data(self)

    def lock(self):
        return nullcontext()

    def run(self, cmd, **kwargs):
        self.pulls.append(cmd[-1])
        if self.drift_on_pull:
            self.rows[-1]["Config"]["Hostname"] += "-changed"

    def hook(self, path, scope, release):
        self.calls.append((path, scope, release))
        if path == "guard" and self.guard_fail or path == "health" and release in self.health_fail:
            raise ValueError("fixture check failed")

    def up(self, services):
        self.up_calls.append(set(services))
        cfg = self.config(package.read_json(self.pins))
        for index, row in enumerate(self.rows):
            name = row["Config"]["Labels"]["com.docker.compose.service"]
            if name in services:
                self.rows[index] = self.row(name, str(len(self.up_calls)), cfg["services"][name]["image"])


class RolloutTests(unittest.TestCase):
    def setUp(self):
        owner = tempfile.TemporaryDirectory()
        self.addCleanup(owner.cleanup)
        self.root = Path(owner.name)
        self.old_raw, self.new_raw = (lock_bytes(FakeTarget.registry, k) for k in ("a", "b"))
        self.old, self.new = [manifest.decode(raw) for raw in (self.old_raw, self.new_raw)]
        self.host = FakeTarget(self.root, {service: self.old["images"][role] for service, role in rollout.CONTROL.items()})
        self.args = (self.host, "web", self.old, self.old_raw, self.new, self.new_raw)

    def confirm(self):
        return rollout.plan(*self.args)[0]["confirmation"]

    def test_scoped_apply_then_explicit_reverse(self):
        before = self.host.containers()
        result = rollout.apply(*self.args, self.confirm())
        self.assertEqual(result["status"], "applied")
        self.assertEqual(self.host.up_calls, [{"web"}])
        self.assertEqual(self.host.containers()[:2], before[:2])
        self.assertEqual(self.host.containers()[-3:], before[-3:])
        self.assertEqual(self.host.pulls, [self.new["images"]["app"]])
        reversed_release = (self.host, "web", self.new, self.new_raw, self.old, self.old_raw)
        rollout.apply(*reversed_release, rollout.plan(*reversed_release)[0]["confirmation"])
        self.assertEqual(self.host.up_calls, [{"web"}, {"web"}])

    def test_unknown_jobs_and_drift_are_refused_before_any_recreate(self):
        with self.assertRaisesRegex(ValueError, "changed"):
            rollout.apply(*self.args, "0" * 64)
        self.host.guard_fail = True
        with self.assertRaisesRegex(ValueError, "fixture check"):
            rollout.apply(*self.args, self.confirm())
        self.assertEqual(self.host.pulls, [])
        self.host.guard_fail = False
        self.host.drift_on_pull = True
        with self.assertRaisesRegex(ValueError, "staging"):
            rollout.apply(*self.args, self.confirm())
        self.assertEqual(self.host.up_calls, [])
        self.assertFalse(self.host.pins.exists())

    def test_detects_wrong_current_image_config_mutation_and_interrupted_apply(self):
        self.host.other_config_changes = True
        with self.assertRaisesRegex(ValueError, "something other"):
            self.confirm()
        self.host.other_config_changes = False
        self.host.rows[2]["Image"] = self.host.image(self.new["images"]["app"])
        with self.assertRaisesRegex(ValueError, "live service image"):
            self.confirm()
        self.host.pending.write_text("{}")
        with self.assertRaisesRegex(ValueError, "interrupted"):
            self.confirm()

    def test_failed_health_rolls_back_and_failed_recovery_leaves_journal(self):
        self.host.health_fail.add(self.new["rakazo_commit"])
        with self.assertRaisesRegex(ValueError, "previous images recovered"):
            rollout.apply(*self.args, self.confirm())
        self.assertFalse(self.host.pending.exists())
        self.assertEqual(package.read_json(self.root / "last-receipt.json")["status"], "rolled_back")
        self.host.health_fail.add(self.old["rakazo_commit"])
        with self.assertRaisesRegex(ValueError, "did not verify"):
            rollout.apply(*self.args, self.confirm())
        self.assertTrue(self.host.pending.exists())

    def test_command_timeout_preserves_pending_state_without_racing_compose(self):
        with patch.object(self.host, "up", side_effect=subprocess.TimeoutExpired("compose", 1)) as up:
            with self.assertRaisesRegex(ValueError, "timed out"):
                rollout.apply(*self.args, self.confirm())
        up.assert_called_once()
        pending = package.read_json(self.host.pending)
        self.assertEqual(pending["previous_pins"], {"services": {}})
        self.assertEqual(pending["proposed_pins"]["services"]["web"]["image"], self.new["images"]["app"])


class BuildTests(unittest.TestCase):
    def test_roster_smoke_gates_the_rest_without_fallback(self):
        class Builder:
            def __init__(self):
                self.tags, self.stages = {}, []

            def build(self, role, *_):
                self.stages.append(role)
                self.tags[role] = role
                return role

            def smoke(self, role, *_, **__):
                self.stages.append(role)
                raise ValueError("fixture solve failure")

        builder = Builder()
        with self.assertRaisesRegex(ValueError, "solve failure"):
            build.qualify(builder, Path("/disposable"), "a" * 40, {"version": "0.0.0"})
        self.assertEqual(builder.stages, ["desktop", "member", "manager", "native-roster"])


if __name__ == "__main__":
    unittest.main()
