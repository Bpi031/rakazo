"""Own one version-pinned Codex stdio session, without owning numerical jobs."""
from __future__ import annotations

import base64
import binascii
import json
import contextlib
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import sys
import tempfile
import time
import stat
import tomllib

CODEX_VERSION = "0.144.5"


def stop_owned_group(process):
    # Rost's owned supervisor/worker explicitly start separate sessions. Reap
    # the agent and ordinary command children, never unrelated numerical groups.
    try: os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError: pass
    try: process.wait(timeout=5)
    except subprocess.TimeoutExpired: pass
    finally:
        try: os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        process.wait()


def command(environment, home):
    model = environment.get("CODEX_MODEL", "")
    base = environment.get("CODEX_INFERENCE_BASE_URL", "")
    capability = environment.get("CODEX_RUN_CAPABILITY", "")
    if (not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", model)
            or base != "http://rost-inference:8080/v1" or not capability or len(capability) > 4096):
        raise ValueError("invalid protected runtime configuration")
    config = {
        "model": model, "model_provider": "rost_foundry", "approval_policy": "never",
        "sandbox_mode": "workspace-write", "web_search": "disabled",
        "analytics.enabled": False, "feedback.enabled": False,
        "history.persistence": "none", "otel.metrics_exporter": "none",
        "otel.trace_exporter": "none", "otel.exporter": "none",
        "model_providers.rost_foundry.name": "Protected Foundry route",
        "model_providers.rost_foundry.base_url": base,
        "model_providers.rost_foundry.env_key": "CODEX_RUN_CAPABILITY",
        "model_providers.rost_foundry.wire_api": "responses",
        "model_providers.rost_foundry.request_max_retries": 0,
        "model_providers.rost_foundry.stream_max_retries": 0,
        "features.multi_agent": False,
    }
    if capability.count('.') == 1:
        payload = capability.split('.', 1)[0]
        try:
            claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
        except (ValueError, UnicodeError, binascii.Error) as error:
            raise ValueError('invalid protected reasoning hint') from error
        if not isinstance(claims, dict): raise ValueError('invalid protected reasoning hint')
        if 'effort' in claims:
            effort = claims['effort']
            if (claims.get('model') != model or not isinstance(effort, str)
                    or effort not in ('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')):
                raise ValueError('invalid protected reasoning hint')
            # This is a client metadata hint, not authorization: the gateway
            # still verifies the signature, model, effort, expiry and scope.
            config.update(model_supports_reasoning_summaries=True,
                          model_reasoning_effort=effort, model_reasoning_summary='none')
    if environment.get('ROST_NATIVE_LANE') in ('main', 'helper'):
        # All useful operations go through authenticated dynamic tools. Native
        # shell/browser/app surfaces must not bypass Plan/helper enforcement.
        config.update({'features.shell_tool': False, 'features.unified_exec': False,
                       'tools.view_image': False, 'features.goals': False,
                       'features.hooks': False, 'features.shell_snapshot': False,
                       'features.skill_mcp_dependency_install': False,
                       'features.code_mode_host': False, 'features.code_mode': False,
                       'features.apps': False, 'features.plugins': False,
                       'features.browser_use': False, 'features.computer_use': False,
                       'features.in_app_browser': False, 'features.image_generation': False})
    args = ["/opt/codex/bin/codex"]
    for key, value in config.items():
        args.extend(["-c", f"{key}={json.dumps(value)}"])
    args.extend(["app-server", "--listen", "stdio://"])
    role = environment.get("TEAM_COMPUTER_ROLE", "manager")
    if role not in {"manager", "member"}: raise ValueError("invalid computer role")
    env = {"HOME": "/home/rakazo", "PATH": "/opt/office-python/bin:/usr/local/bin:/opt/codex/bin:/usr/bin:/bin",
           "LANG": "C.UTF-8", "CODEX_HOME": str(home), "CODEX_RUN_CAPABILITY": capability,
           "ROST_PYTHON": "/opt/office-python/bin/python3", "TEAM_COMPUTER_ROLE": role}
    if role == "manager" and environment.get('ROST_NATIVE_LANE') != 'helper':
        env.update(PATH="/opt/rost/bin:" + env["PATH"], ROST_AGENT_SKILL_DIR="/opt/rost/skills/rost")
        if environment.get("TEAM_ROST_RUNTIME") != "provided":
            env.update(PATH="/opt/gurobi/bin:" + env["PATH"], ROST_RUNTIME_PYTHON="/opt/rost-python/bin/python3",
                       GUROBI_THREADS="0", GRB_LICENSE_FILE="/run/rost-license/gurobi.lic")
    return args, env


def session_home(environment):
    key = environment.get('ROST_NATIVE_KEY')
    if key is None or environment.get('ROST_NATIVE_LANE') == 'helper':
        return tempfile.TemporaryDirectory(prefix='rost-codex-', dir='/tmp')
    if not re.fullmatch(r'[a-f0-9]{64}', key) or environment.get('ROST_NATIVE_LANE') != 'main':
        raise ValueError('Invalid native storage scope')
    base = Path('/home/rakazo/.local/state/rost-native')
    fd = os.open('/home/rakazo', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for component in ['.local', 'state', 'rost-native', key]:
            try: os.mkdir(component, mode=0o700, dir_fd=fd)
            except FileExistsError: pass
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            info = os.fstat(child)
            if info.st_uid != os.getuid() or info.st_mode & (0o077 if component == key else 0o022):
                os.close(child)
                raise ValueError('Untrusted native state root')
            os.close(fd); fd = child
    finally: os.close(fd)
    home = base / key
    return contextlib.nullcontext(str(home))

def check_native_config(home, global_config=Path('/home/rakazo/.codex/config.toml')):
    if os.path.lexists(global_config): raise ValueError('Unreviewed native configuration')
    path = Path(home) / 'config.toml'
    if not os.path.lexists(path): return
    parent = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fd = os.open('config.toml', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 4096):
                raise ValueError('Unreviewed native configuration')
            value = tomllib.loads(stream.read(4097).decode('utf-8'))
        # Discard Codex's generated cache; persisted trust grants no authority.
        if value not in ({'projects': {'/home/rakazo': {'trust_level': 'trusted'}}},
                         {'projects': {'/home/rakazo': {'trust_level': 'untrusted'}}}):
            raise ValueError('Unreviewed native configuration')
        current = os.stat('config.toml', dir_fd=parent, follow_symlinks=False)
        if (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
                info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns):
            raise ValueError('Native configuration changed during inspection')
        os.unlink('config.toml', dir_fd=parent)
    finally:
        os.close(parent)


def install_managed_roster_skill(skills, target=Path("/opt/team/runtime/rost-direct")):
    if not (target / "SKILL.md").is_file():
        raise ValueError("Managed Rost skill is missing")
    parent = os.open(skills, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            existing = os.readlink("rost", dir_fd=parent)
        except FileNotFoundError:
            os.symlink(target, "rost", dir_fd=parent)
            return
        except OSError as exc:
            raise ValueError("Unreviewed Rost skill entry") from exc
        if existing == str(target): return
        if existing != "/opt/rost/skills/rost":
            raise ValueError("Unreviewed Rost skill entry")
        pending = f".rost-managed-{os.getpid()}-{time.monotonic_ns()}"
        os.symlink(target, pending, dir_fd=parent)
        try:
            os.replace(pending, "rost", src_dir_fd=parent, dst_dir_fd=parent)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(pending, dir_fd=parent)
    finally:
        os.close(parent)


def main():
    with session_home(os.environ) as name:
        home = Path(name)
        if os.environ.get('ROST_NATIVE_LANE') in ('main','helper'):
            check_native_config(home)
        skills = home / "skills"
        skills.mkdir(exist_ok=True)
        if os.environ.get("TEAM_COMPUTER_ROLE", "manager") == "manager":
            install_managed_roster_skill(skills)
        for skill in Path("/opt/team/office/skills").glob("*"):
            if skill.is_dir() and not (home / 'skills' / skill.name).exists(): (home / "skills" / skill.name).symlink_to(skill, target_is_directory=True)
        argv, env = command(os.environ, home)
        version = subprocess.run([argv[0], "--version"], env=env, capture_output=True, timeout=10, check=True)
        if version.stdout.decode().strip() != f"codex-cli {CODEX_VERSION}":
            raise ValueError("Codex executable version drift")
        process = subprocess.Popen(argv, cwd="/home/rakazo", env=env, stdin=subprocess.PIPE,
                                   stdout=sys.stdout.buffer, stderr=subprocess.DEVNULL,
                                   start_new_session=True)
        selector = selectors.DefaultSelector(); selector.register(sys.stdin.buffer, selectors.EVENT_READ, "input")
        os.set_blocking(process.stdin.fileno(), False)
        pending = bytearray()
        deadline = time.monotonic() + (90 if os.environ.get('ROST_NATIVE_LANE') == 'helper' else 1800)
        def stop(_signum, _frame):
            raise InterruptedError("agent session stopped")
        signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
        try:
            while process.poll() is None:
                if time.monotonic() >= deadline: raise TimeoutError("agent allowance exhausted")
                eof = False
                for key, _mask in selector.select(timeout=0.2):
                    if key.data == "input":
                        chunk = os.read(sys.stdin.fileno(), 65536)
                        if not chunk: eof = True; break
                        pending.extend(chunk)
                        if len(pending) > 2 * 1024**2: raise ValueError("agent input exceeded cap")
                        selector.unregister(sys.stdin.buffer)
                        selector.register(process.stdin, selectors.EVENT_WRITE, "output")
                    else:
                        try: size = os.write(process.stdin.fileno(), pending)
                        except BlockingIOError: continue
                        del pending[:size]
                        if not pending:
                            selector.unregister(process.stdin)
                            selector.register(sys.stdin.buffer, selectors.EVENT_READ, "input")
                if eof: break
        finally:
            selector.close()
            process.stdin.close()
            stop_owned_group(process)
        return process.returncode or 0


if __name__ == "__main__":
    try: raise SystemExit(main())
    except Exception:
        print("CODEX_SESSION_FAILED", file=sys.stderr)
        raise SystemExit(1)
