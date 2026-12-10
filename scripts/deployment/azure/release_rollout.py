"""Plan and apply a signed Rakazo release on exactly one configured target."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from release_manifest import IMAGE, load_signed
from release_package import SHA, read_json


CONTROL = {"api": "app", "worker": "app", "web": "app", "supervisor": "supervisor", "inference": "inference"}
SCOPE = {"web": {"web": "app"}, "control": CONTROL}
NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,47}")
ID = re.compile(r"(?:sha256:)?[0-9a-f]{64}")


def encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".release-", delete=False) as stream:
        staged = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            staged.replace(path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            staged.unlink(missing_ok=True)


def absolute(value):
    if (not isinstance(value, str) or not value.startswith("/") or value.startswith("//") or value == "/"
            or not value.isprintable() or ".." in Path(value).parts):
        raise ValueError("target paths must be absolute and local")
    return Path(value)


class Target:
    def __init__(self, path):
        doc = read_json(path)
        if (set(doc) != {"id", "socket", "project", "directory", "compose_files", "env_files", "state",
                         "public_key", "registry", "health_hook", "guard_hook"}
                or not all(isinstance(doc[k], str) and NAME.fullmatch(doc[k]) for k in ("id", "project"))
                or not isinstance(doc["registry"], str) or not IMAGE.fullmatch(doc["registry"] + "/app@sha256:" + "a" * 64)):
            raise ValueError("invalid target configuration")
        self.label, self.project, self.registry = (doc[k] for k in ("id", "project", "registry"))
        self.socket, self.path, self.state, self.public = (absolute(doc[k]) for k in ("socket", "directory", "state", "public_key"))
        if not self.socket.is_socket() or not self.state.is_dir() or not self.path.is_dir():
            raise ValueError("configured Unix Docker socket or deployment directory is unavailable")
        if self.state.stat().st_uid != os.getuid() or self.state.stat().st_mode & 0o077:
            raise ValueError("release state must be private and owned by the rollout user")
        self.pins = self.state / "pins.json"
        self.pending = self.state / "pending.json"
        self.health_hook, self.guard_hook = (absolute(doc[k]) for k in ("health_hook", "guard_hook"))
        self.docker = ["docker", "--host", f"unix://{self.socket}"]
        self.compose = [*self.docker, "compose", "--project-directory", str(self.path), "--project-name", self.project]
        for field, flag in (("env_files", "--env-file"), ("compose_files", "--file")):
            entries = doc[field]
            if (not isinstance(entries, list) or not 1 <= len(entries) <= 12 or len(set(map(str, entries))) != len(entries)):
                raise ValueError("target needs the exact ordered Compose and environment files")
            for entry in entries:
                filename = absolute(entry)
                if not filename.is_file() or filename.resolve() == self.pins.resolve():
                    raise ValueError("invalid base Compose or environment file")
                self.compose += [flag, str(filename)]
        # Do not let ambient Compose, Docker, or interpolation settings change the reviewed target.
        keep = {"PATH", "HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "SSL_CERT_DIR", "SSL_CERT_FILE"}
        self.env = {key: value for key, value in os.environ.items() if key in keep}

    def run(self, cmd, seconds=20):
        result = subprocess.run(cmd, cwd=self.path, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                stdin=subprocess.DEVNULL, text=True, timeout=seconds)
        if result.returncode:
            raise ValueError(f"target command failed (status {result.returncode}); inspect the target locally")
        return result.stdout

    def hook(self, path, scope, release):
        self.run([str(path), self.label, scope, release], seconds=120)

    def pin_data(self):
        if self.pins.is_symlink() or self.pending.exists() or self.pending.is_symlink():
            raise ValueError("interrupted or untrusted rollout state; verify and recover locally before retrying")
        doc = read_json(self.pins) if self.pins.exists() else {"services": {}}
        if (set(doc) != {"services"} or not isinstance(doc["services"], dict)
                or not set(doc["services"]) <= set(CONTROL)
                or any(not isinstance(value, dict) or set(value) != {"image"} or not isinstance(value["image"], str)
                       or not value["image"].startswith(self.registry + "/") or not IMAGE.fullmatch(value["image"])
                       for value in doc["services"].values())):
            raise ValueError("invalid active image pins")
        return doc

    def config(self, overlay):
        with tempfile.NamedTemporaryFile(dir=self.state, suffix=".json") as file:
            file.write(encoded(overlay))
            file.flush()
            return json.loads(self.run([*self.compose, "--file", file.name, "config", "--format", "json"]))

    def containers(self):
        names = self.run([*self.docker, "ps", "--all", "--quiet", "--no-trunc"]).split()
        if len(names) > 256 or any(not ID.fullmatch(item) for item in names):
            raise ValueError("cannot verify the daemon container inventory")
        data = json.loads(self.run([*self.docker, "inspect", "--type", "container", *names])) if names else []
        if len(names) != len(data) or set(names) != {item["Id"] for item in data}:
            raise ValueError("daemon inventory changed during observation")
        return data

    def image(self, ref):
        images = json.loads(self.run([*self.docker, "image", "inspect", ref]))
        if (len(images) != 1 or images[0]["Architecture"] != "amd64" or images[0]["Os"] != "linux"
                or ref not in images[0].get("RepoDigests", ()) or not ID.fullmatch(images[0]["Id"])):
            raise ValueError("the expected immutable AMD64 image is not available")
        return images[0]["Id"]

    def up(self, services):
        self.run([*self.compose, "--file", str(self.pins), "up", "-d", "--no-deps", "--no-build", "--pull", "never",
                  *sorted(services)], seconds=300)

    @contextmanager
    def lock(self):
        fd = os.open(self.state / "apply.lock", os.O_NOFOLLOW | os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


def split(target, containers, services):
    selected = {}
    preserved = {}
    for row in containers:
        labels = row["Config"].get("Labels") or {}
        identity = (labels.get("com.docker.compose.project"), labels.get("com.docker.compose.service"))
        if identity[0] == target.project and identity[1] in services:
            if (identity[1] in selected or row["State"]["Status"] != "running"
                    or row["State"].get("Health", {}).get("Status", "healthy") != "healthy"):
                raise ValueError("expected exactly one healthy live container per selected service")
            selected[identity[1]] = {"id": row["Id"], "image": row["Image"], "start": row["State"]["StartedAt"]}
        else:
            preserved[row["Id"]] = {"image": row["Image"], "start": row["State"]["StartedAt"],
                "status": row["State"]["Status"], "host": row["Config"]["Hostname"], "mounts": row["Mounts"],
                "networks": row["NetworkSettings"]["Networks"]}
    if set(selected) != set(services):
        raise ValueError("selected project services are missing")
    return selected, preserved


def references(target, document, scope):
    if any(not ref.startswith(target.registry + "/") for ref in document["images"].values()):
        raise ValueError("release is outside this target's registry namespace")
    return {service: document["images"][role] for service, role in SCOPE[scope].items()}


def plan(target, scope, old, old_bytes, new, new_bytes):
    previous, desired = references(target, old, scope), references(target, new, scope)
    if previous == desired:
        raise ValueError("no selected service image would change")
    pins = target.pin_data()
    current = target.config(pins)
    next_pins = {"services": {**pins["services"], **{name: {"image": ref} for name, ref in desired.items()}}}
    config = target.config(next_pins)
    for name, ref in previous.items():
        if current["services"][name]["image"] != ref or config["services"][name].pop("image") != desired[name]:
            raise ValueError("active or proposed Compose image does not match the selected release")
        current["services"][name].pop("image")
    if current != config or config.get("name") != target.project:
        raise ValueError("rollout would change something other than selected image pins")
    selected, preserved = split(target, target.containers(), desired)
    if any(selected[name]["image"] != target.image(ref) for name, ref in previous.items()):
        raise ValueError("live service image differs from the proposed previous release")
    summary = {"target": target.label, "scope": scope, "previous": sha(old_bytes), "next": sha(new_bytes),
               "previous_images": previous, "next_images": desired, "live": selected, "config_sha256": sha(encoded(config))}
    fingerprint = sha(encoded({**summary, "pin_state": pins, "socket": str(target.socket), "project": target.project}))
    return {**summary, "confirmation": fingerprint}, pins, next_pins, preserved


def apply(target, scope, old, old_bytes, new, new_bytes, confirmation):
    with target.lock():
        summary, pins, next_pins, preserved = plan(target, scope, old, old_bytes, new, new_bytes)
        if summary["confirmation"] != confirmation:
            raise ValueError("deployment plan changed; review and confirm a fresh plan")
        services = summary["next_images"]
        def ensure_guard():
            target.hook(target.guard_hook, scope, summary["next"])

        ensure_guard()
        for ref in sorted(set(services.values())):
            target.run([*target.docker, "pull", "--platform", "linux/amd64", ref], seconds=600)
            target.image(ref)
        refreshed, _, _, snapshot = plan(target, scope, old, old_bytes, new, new_bytes)
        if refreshed != summary or snapshot != preserved:
            raise ValueError("target changed while staging images; no service was replaced")
        ensure_guard()
        atomic(target.pending, encoded({**summary, "previous_pins": pins, "proposed_pins": next_pins}))
        try:
            atomic(target.pins, encoded(next_pins))
            target.up(services)
            target.hook(target.health_hook, scope, new["rakazo_commit"])
            ensure_guard()
            selected, actual = split(target, target.containers(), services)
            if actual != preserved or any(selected[name]["image"] != target.image(ref) for name, ref in services.items()):
                raise ValueError("post-deploy image or preserved container identity verification failed")
            result = {**summary, "status": "applied", "verified_at": datetime.now(timezone.utc).isoformat()}
        except subprocess.TimeoutExpired as error:
            raise ValueError("rollout command timed out; leave admission closed and inspect pending.json before any retry") from error
        except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
            try:
                # Roll back only the selected services while the operator safety condition still holds.
                ensure_guard()
                atomic(target.pins, encoded(pins))
                target.up(services)
                target.hook(target.health_hook, scope, old["rakazo_commit"])
                selected, actual = split(target, target.containers(), services)
                if actual != preserved or any(selected[name]["image"] != target.image(ref)
                                              for name, ref in summary["previous_images"].items()):
                    raise ValueError("rollback identity verification failed")
            except (ValueError, OSError, KeyError, subprocess.SubprocessError) as failure:
                raise ValueError("rollout and automatic recovery did not verify; leave admission closed and inspect pending.json") from failure
            result = {**summary, "status": "rolled_back", "verified_at": datetime.now(timezone.utc).isoformat()}
            atomic(target.state / "last-receipt.json", encoded(result))
            target.pending.unlink()
            raise ValueError("rollout failed and previous images recovered; inspect the target locally") from error
        atomic(target.state / "last-receipt.json", encoded(result))
        target.pending.unlink()
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "apply", "rollback"))
    parser.add_argument("--target", type=Path, required=True)
    parser.add_argument("--scope", choices=sorted(SCOPE), required=True)
    parser.add_argument("--current", type=Path, required=True)
    parser.add_argument("--next", type=Path, required=True)
    parser.add_argument("--confirm")
    args = parser.parse_args(argv)
    if args.action != "plan" and (not args.confirm or not SHA.fullmatch(args.confirm)):
        parser.error("apply or rollback requires the exact plan confirmation")
    try:
        target = Target(args.target)
        current, current_bytes = load_signed(args.current, target.public)
        next_release, next_bytes = load_signed(args.next, target.public)
        inputs = (target, args.scope, current, current_bytes, next_release, next_bytes)
        result = plan(*inputs)[0] if args.action == "plan" else apply(*inputs, args.confirm)
        print(json.dumps(result, indent=2))
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        print(f"Rollout stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
