"""Exercise the operator CLI through disposable SSH and Docker stand-ins."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts/deployment/azure/rakazo-fleet"
CORE = ["web", "api", "worker", "postgres", "supervisor", "inference"]

SSH = r'''
import json, os, sys

args = sys.argv[1:]
with open(os.environ["FLEET_SSH_LOG"], "a") as f:
    f.write(json.dumps(args) + "\n")
if args[-2] == "offline":
    print("Host key verification failed. fixture-private-stderr", file=sys.stderr)
    sys.exit(255)
os.execl("/bin/sh", "/bin/sh", "-c", args[-1])
'''

DOCKER = r'''
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
with open(os.environ["FLEET_DOCKER_LOG"], "a") as f:
    f.write(json.dumps(args) + "\n")
path = Path("state.json")
state = json.loads(path.read_text())
if args[0] == "ps":
    kind = "legacy" if args[-1].startswith("--filter=name=") else "bots"
    if state.get("probe_error"):
        sys.exit(1)
    if state.get(kind):
        print("abcdef5555")
    sys.exit(0)
assert args[0] == "compose"
project = args[args.index("--project-name") + 1]
index = 9 if "images.env" in args else 7
cmd = args[index]
rest = args[index + 1:]
if cmd == "ps":
    assert rest[:4] == ["--all", "--orphans=false", "--format", "json"]
    rows = [{"Service": name, "State": value, "Project": state.get("project", project),
             "Health": "healthy" if name == "postgres" and value == "running" else ""}
            for name, value in state["core"].items()]
    if state.get("array"):
        print(json.dumps(rows))
    else:
        for row in rows:
            print(json.dumps(row))
elif cmd == "logs":
    assert rest[:3] == ["--no-color", "--tail", "100"]
    print("worker output")
    print("worker stderr\x1b[0m", file=sys.stderr)
elif cmd == "stats":
    assert rest == ["--no-stream"]
    print("NAME CPU % MEM USAGE")
elif cmd == "config":
    assert rest == ["--quiet"]
elif cmd in ("create", "start", "stop", "rm"):
    services = rest[-6:]
    command_args = rest[:-6]
    if cmd == "create":
        assert command_args == ["--no-recreate", "--no-build", "--pull", "never"]
        for name in services:
            state["core"].setdefault(name, "created")
    elif cmd == "start":
        assert not command_args
        state["core"] = dict.fromkeys(services, "running")
    elif cmd == "stop":
        assert command_args == ["--timeout", "30"]
        state["core"] = dict.fromkeys(services, "exited")
    else:
        assert command_args == ["--force"]
        assert set(state["core"].values()) <= {"exited", "created", "dead"}
        state["core"] = {}
    path.write_text(json.dumps(state))
else:
    raise AssertionError(args)
'''


class RakazoFleetTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "client's deploy"
        self.home.mkdir()
        self.inventory = self.root / "inventory.json"
        self.ssh_log = self.root / "ssh.log"
        self.docker_log = self.root / "docker.log"
        self.env = {**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
                    "FLEET_SSH_LOG": str(self.ssh_log), "FLEET_DOCKER_LOG": str(self.docker_log)}
        for file, script in (("ssh", SSH), ("docker", DOCKER)):
            path = self.root / file
            path.write_text(f"#!{sys.executable}\n" + script)
            path.chmod(0o700)
        self.entries = {"organization-a": {"ssh": "alpha", "directory": str(self.home),
                                           "project": "rakazo-a", "allow_changes": True}}
        self.write_inventory()
        self.write_state(core=dict.fromkeys(CORE, "running"))

    def write_state(self, **state):
        (self.home / "state.json").write_text(json.dumps(state))

    def write_inventory(self):
        self.inventory.write_text(json.dumps({"organizations": self.entries}))

    def argv(self, *args):
        return [sys.executable, str(CLI), "--inventory", str(self.inventory), *args]

    def call(self, *args, code=0):
        done = subprocess.run(self.argv(*args), env=self.env, text=True,
                              capture_output=True, timeout=8)
        self.assertEqual(done.returncode, code, done.stdout + done.stderr)
        return done

    def ssh_commands(self):
        return [json.loads(line) for line in self.ssh_log.read_text().splitlines()] if self.ssh_log.exists() else []

    def test_list_and_validation_never_connect(self):
        self.assertIn("organization-a", self.call("list").stdout)
        self.call("status", "not-registered", code=2)
        self.call("logs", "organization-a", "not-a-service", code=2)
        self.call("logs", "organization-a", "web", "--tail", "0", code=2)
        self.call("status", "organization-a", "--all", code=2)
        self.entries["organization-a"]["ssh"] = "-oProxyCommand=not-admitted"
        self.write_inventory()
        self.assertIn("SSH config alias", self.call("status", "--all", code=2).stderr)
        self.assertEqual(self.ssh_commands(), [])

    def test_invalid_or_duplicate_inventory_is_rejected(self):
        for bad in ("[]", '{"organizations": {}, "organizations": {}}'):
            self.inventory.write_text(bad)
            self.call("list", code=2)
        self.entries["organization-b"] = self.entries["organization-a"].copy()
        self.write_inventory()
        self.assertIn("distinct SSH host/project", self.call("list", code=2).stderr)
        self.assertEqual(self.ssh_commands(), [])

    def test_status_accepts_both_compose_formats_and_surfaces_missing_services(self):
        for flags in ({}, {"array": True}):
            self.write_state(core=dict.fromkeys(CORE, "running"), **flags)
            rows = json.loads(self.call("status", "organization-a", "--json").stdout)
            self.assertEqual(rows[0]["status"], "running")
        self.write_state(core={"web": "exited", "api": "running"})
        rows = json.loads(self.call("status", "organization-a", "--json", code=1).stdout)
        self.assertEqual(rows[0]["services"]["postgres"]["status"], "missing")
        self.assertEqual(rows[0]["services"]["web"]["status"], "attention")
        self.write_state(core={"web": "running"}, project="wrong-project")
        self.assertIn("unexpected Compose status", self.call("status", "organization-a", code=1).stdout)

    def test_fleet_probe_is_bounded_to_inventory_and_reports_ssh_errors(self):
        self.entries["organization-b"] = {**self.entries["organization-a"], "ssh": "offline"}
        self.write_inventory()
        output = self.call("status", "--all", code=1).stdout
        self.assertIn("organization-a: running", output)
        self.assertIn("organization-b: unavailable", output)
        self.assertIn("host key did not verify", output)
        self.assertNotIn("fixture-private-stderr", output)
        for cmd in self.ssh_commands():
            self.assertIn("StrictHostKeyChecking=yes", cmd)
            self.assertIn("BatchMode=yes", cmd)

    def test_config_logs_and_stats_are_read_only(self):
        self.assertIn("configuration valid", self.call("check", "organization-a").stdout)
        log = self.call("logs", "organization-a", "worker").stdout
        self.assertIn("worker output", log)
        self.assertIn("worker stderr", log)
        self.assertNotIn("\x1b", log)
        self.assertIn("MEM USAGE", self.call("stats", "organization-a").stdout)

    def test_domain_plan_is_exact_and_never_connects(self):
        entry = self.entries["organization-a"]
        entry.update(domain="org-a.example.test", web_port=5174)
        self.write_inventory()
        output = self.call("domain", "organization-a", "--plan").stdout
        self.assertIn("https://org-a.example.test", output)
        self.assertIn("reverse_proxy 127.0.0.1:5174", output)
        for invalid in ("https://org-a.example.test", "org-a.example.test:443", "127.0.0.1"):
            entry["domain"] = invalid
            self.write_inventory()
            self.call("domain", "organization-a", "--plan", code=2)
        self.assertEqual(self.ssh_commands(), [])

    def test_explicit_operator_key_does_not_enable_lifecycle_changes(self):
        entry = self.entries["organization-a"]
        entry.update(ssh_user="operator", identity_file="/tmp/operator-test-key", allow_changes=False)
        self.write_inventory()
        self.assertIn("read-only", self.call("list").stdout)
        self.call("create", "organization-a", "--confirm", "organization-a", code=2)
        self.assertEqual(self.ssh_commands(), [])
        self.call("status", "organization-a")
        command = self.ssh_commands()[0]
        self.assertIn("operator", command)
        self.assertIn("/tmp/operator-test-key", command)

    def test_monitor_can_be_stopped_locally(self):
        process = subprocess.Popen(self.argv("monitor", "organization-a", "--every", "5"), env=self.env,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            # Wait for the fake remote invocation, then interrupt before another poll.
            for _ in range(100):
                if self.docker_log.exists():
                    break
                time.sleep(0.02)
            self.assertTrue(self.docker_log.exists())
            process.send_signal(signal.SIGINT)
            process.communicate(timeout=5)
            self.assertEqual(process.returncode, 130)
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()

    def test_mutations_require_exact_confirmation_and_inventory_opt_in(self):
        self.call("start", "organization-a", "--confirm", "wrong", code=2)
        self.call("stop", "organization-a", "--confirm", "organization-a", code=2)
        self.entries["organization-a"]["allow_changes"] = False
        self.write_inventory()
        self.assertIn("disabled", self.call("create", "organization-a", "--confirm", "organization-a", code=2).stderr)
        self.assertEqual(self.ssh_commands(), [])

    def test_stop_and_delete_reject_live_legacy_and_unknown_bot_states(self):
        for flag, message in (("bots", "bot computers exist"), ("legacy", "bot computers exist"),
                              ("probe_error", "cannot verify bot")):
            self.write_state(core=dict.fromkeys(CORE, "exited"), **{flag: True})
            for action in ("stop", "delete"):
                result = self.call(action, "organization-a", "--confirm", "organization-a", "--maintenance-window", code=2)
                self.assertIn(message, result.stderr)
        self.assertTrue(all(not any(token in ("stop", "rm") for token in json.loads(line))
                            for line in self.docker_log.read_text().splitlines()))

    def test_lifecycle_does_not_touch_persisted_state_or_delete_running_services(self):
        self.write_state(core={})
        data = self.home / "database-volume"
        data.write_text("persisted")
        options = ("organization-a", "--confirm", "organization-a")
        maintenance = (*options, "--maintenance-window")
        self.call("create", *options)
        self.call("start", *options)
        self.call("status", "organization-a")
        self.assertIn("stop the organization", self.call("delete", *maintenance, code=2).stderr)
        self.call("stop", *maintenance)
        self.assertIn("containers removed", self.call("delete", *maintenance).stdout)
        self.assertEqual(data.read_text(), "persisted")
        self.assertIn("missing", self.call("status", "organization-a", code=1).stdout)
        for cmd in self.docker_log.read_text().splitlines():
            self.assertFalse({"-v", "--volumes", "down"} & set(json.loads(cmd)))


if __name__ == "__main__":
    unittest.main()
