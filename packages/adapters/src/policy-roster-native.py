"""Host-only transport for one approved ordinary native Rost job."""
import base64
from contextlib import contextmanager
from datetime import date
import fcntl
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

HEX = re.compile(r"[0-9a-f]{64}\Z")
EXPECTATION = "ROST_INTERNAL_NATIVE_REVIEW_EXPECTATION"
TERMINAL = ("completed", "stopped", "failed")
MIB = 1024**2
DISPATCH_SCHEMA = "rakazo/rost-owned-dispatch/v1"


def reviewed_scope(work, library, expected, month, engine):
    checked, read, sha = (library[key] for key in ("checked_path", "read_file", "sha"))
    observed, ir, raw = work.inspect(expected["policy"], expected["workingDirectory"])
    if any(observed[k] != expected[k] for k in ("sourceSha256", "compilerSha256", "inputs")):
        raise ValueError("Reviewed source, input or compiler changed")
    first, last = (date.fromisoformat(ir["calendar"][key]) for key in ("start", "end"))
    if first > last or first.isoformat()[:7] != month or last.isoformat()[:7] != month:
        raise ValueError("Reviewed month changed")
    source = checked(work.root, expected["policy"])
    cwd = checked(work.root, expected["workingDirectory"], True)
    with tempfile.TemporaryDirectory(prefix="rost-owned-review-") as temp:
        cnl = Path(temp) / "policy.cnl"
        work.command(["cnl", str(source), "--output", str(cnl)], cwd)
        work.command(["cnl", str(source), "--output", str(cnl), "--verify"], cwd)
        manifest = json.loads(read(cnl.with_suffix(".cnl.manifest.json"), 4 * MIB))
        sidecar = read(cnl.with_suffix(".cnl.review.json"), 32 * MIB)
        review = json.loads(sidecar)
        if (manifest.get("schema") != "rost/cnl-integrity-manifest/v2-structured"
                or manifest.get("translation_complete") is not True
                or manifest.get("contract") is not None or review.get("contract") is not None
                or manifest["structured_review"]["sha256"] != sha(sidecar)
                or manifest["source"]["sha256"] != expected["sourceSha256"]
                or sha(read(cnl, 2 * MIB)) != expected["cnlSha256"]):
            raise ValueError("A complete ordinary native CNL review is required")
        pins = []
        for pin in manifest["dependencies"]:
            path = Path(pin["path"])
            relative = (path if path.is_absolute() else cwd / path).relative_to(work.root).as_posix()
            if sha(read(checked(work.root, relative), 16 * MIB)) != pin["sha256"]:
                raise ValueError("Reviewed dependency changed")
            pins.append({"path": relative, "sha256": pin["sha256"], "kind": pin["kind"]})
        if sorted(pins, key=lambda pin: (pin["path"], pin["kind"])) != expected["dependencies"]:
            raise ValueError("Reviewed dependencies changed")
        edit = review.get("policy_edit")
        world = edit.get("captured_inputs_sha256") if isinstance(edit, dict) else None
        if (not isinstance(world, str) or not HEX.fullmatch(world)
                or edit.get("schema") != "rost/native-policy-edit-evidence/v1"):
            raise ValueError("The compiler did not attest the native world")
    if read(source) != raw or work.inputs(ir, cwd, source) != observed["inputs"]:
        raise ValueError("Reviewed inputs changed during attestation")
    return {"schema": "rost/native-reviewed-job-expectation/v1", "policy": str(source),
            "cwd": str(cwd), "policy_sha256": expected["sourceSha256"],
            "rost_sha256": engine, "world_sha256": world}


def roster_registry(work, library, out):
    registry = work.root / ".local/state/rost/solve-jobs"
    for part in (work.root / ".local", work.root / ".local/state",
                 work.root / ".local/state/rost", registry):
        if part.is_symlink() or (part.exists() and not part.is_dir()):
            raise ValueError("The private Rost registry is unavailable")
    if out.exists() or out.is_symlink():
        raise ValueError("This owned job directory already exists")
    paths = []
    if registry.exists():
        for entry in registry.glob("*.json"):
            paths.append(entry)
            if len(paths) > 256:
                raise ValueError("The private Rost registry requires attention")
    for entry in sorted(paths):
        prior = Path(json.loads(library["read_file"](entry, 8192))["out"])
        local = prior.relative_to(work.root).as_posix()
        directory = library["checked_path"](work.root, local, True)
        if directory == work.root / "workspace":
            raise ValueError("Unknown owned job directory")
        status = job_status(work, directory)
        if status["status"] not in TERMINAL or status.get("observed_status") == "recovery_required":
            raise ValueError("Another Rost job is active or needs recovery")
    return registry


def job_status(work, out):
    result = json.loads(work.command(["job", "status", "--out", str(out)], work.root, 65536))
    if result.get("schema") != "rost/solve-job/v1":
        raise ValueError("Unqualified job status")
    return result


def invocation_result(argv, cwd, expectation):
    # Preserve the installed runtime; never select a different solver or registry.
    env = {**os.environ, EXPECTATION: json.dumps(expectation, separators=(",", ":"))}
    with tempfile.TemporaryFile() as output:
        result = subprocess.run(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=output,
                                stderr=subprocess.DEVNULL, timeout=10, check=False)
        output.seek(0)
        raw = output.read(8193)
    if result.returncode or len(raw) > 8192:
        raise ValueError("The exact job start could not be confirmed")
    return json.loads(raw)


def anchored_receipt(work, library, observer, request, out, expectation, status):
    directory = library["checked_path"](work.root, out.relative_to(work.root).as_posix(), True)
    intent = json.loads(library["read_file"](directory / "intent.json", 256 * 1024))
    seconds = request["seconds"]
    deadline, begun = (intent[key] for key in ("maximum_deadline_utc", "created_utc"))
    if (intent["schema"] != "rost/solve-intent/v1" or intent.get("review_expectation") != expectation
            or any(intent[k] != expectation[k] for k in ("policy", "cwd", "policy_sha256", "rost_sha256"))
            or intent["seconds"] != seconds or intent["max_seconds"] != seconds
            or not all(type(t) in (int, float) and math.isfinite(t) and t > 0 for t in (deadline, begun))
            or deadline != begun + seconds or status.get("reserved_seconds") != seconds
            or status.get("maximum_deadline_utc") != deadline
            or status.get("observed_status") == "recovery_required"):
        raise ValueError("Owned runtime evidence does not match this request")
    state = status["status"]
    if state not in (*TERMINAL, "preparing", "starting", "running", "checking", "stopping"):
        raise ValueError("Owned runtime state is not confirmed")
    return {"out": request["out"], "reservedSeconds": seconds, "reviewDigest": request["reviewDigest"],
            "binding": observer["binding_for_intent"](intent),
            "status": "terminal" if state in TERMINAL else "running"}


@contextmanager
def dispatch_guard(home, create=False):
    """Read-only attestation need not create state; starting always holds the same host lock."""
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    lock = None
    try:
        for part in (".local", "state", "rost", "approved-launches"):
            if create:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            try:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            except FileNotFoundError:
                if create:
                    raise
                yield None
                return
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError("The owned launch registry is not private")
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            lock = os.open("dispatch.lock", flags, dir_fd=fd)
        except FileNotFoundError:
            names = os.listdir(fd)
            if "dispatch.lock" in names:
                lock = os.open("dispatch.lock", flags, dir_fd=fd)
            elif names:
                raise ValueError("The owned launch registry needs recovery")
            elif not create:
                # Actual dispatch creates the first lock and rechecks under it.
                yield None
                return
            else:
                try:
                    lock = os.open("dispatch.lock", flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
                except FileExistsError:
                    lock = os.open("dispatch.lock", flags, dir_fd=fd)
        info = os.fstat(lock)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError("The owned launch lock is not private")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("An owned roster dispatch is already in progress") from error
        link = os.stat("dispatch.lock", dir_fd=fd, follow_symlinks=False)
        if (link.st_dev, link.st_ino, link.st_nlink) != (info.st_dev, info.st_ino, 1):
            raise ValueError("The owned launch lock was replaced")
        yield fd
    finally:
        if lock is not None:
            os.close(lock)
        os.close(fd)


def read_dispatch(fd, name):
    try:
        handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(handle, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077 or not 0 < info.st_size <= 8192):
            raise ValueError("The owned launch record is not private or intact")
        raw = stream.read(8193)
        if len(raw) != info.st_size or os.fstat(stream.fileno()).st_ctime_ns != info.st_ctime_ns:
            raise ValueError("The owned launch record changed")
    value = json.loads(raw)
    if (not isinstance(value, dict) or set(value) != {"schema", "id", "out", "reviewDigest", "seconds", "expectation"}
            or value["schema"] != DISPATCH_SCHEMA or not HEX.fullmatch(value["id"])
            or value["out"] != "rost-reviewed-jobs/" + value["id"]
            or not HEX.fullmatch(value["reviewDigest"]) or type(value["seconds"]) is not int
            or not 10 <= value["seconds"] <= 86400):
        raise ValueError("Invalid owned launch record")
    return value


def reserve_dispatch(fd, request, expectation):
    if fd is None:
        raise ValueError("The owned launch lock is unavailable")
    record = {"schema": DISPATCH_SCHEMA, **{k: request[k] for k in ("id", "out", "reviewDigest", "seconds")},
              "expectation": expectation}
    raw = json.dumps(record, separators=(",", ":"), allow_nan=False).encode()
    if len(raw) > 8192:
        raise ValueError("The owned launch record exceeds its limit")
    # Never resurrect a consumed identity, even if its job directory was lost or restored.
    for name in ("dispatch-" + request["id"] + ".json", "active.json"):
        handle = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        with os.fdopen(handle, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.fsync(fd)


def check_dispatch(fd, work, library, observer, request, clear_terminal):
    if fd is None:
        return
    if read_dispatch(fd, "dispatch-" + request["id"] + ".json"):
        raise ValueError("This owned roster dispatch has already been recorded")
    prior = read_dispatch(fd, "active.json")
    if prior is None:
        return
    if read_dispatch(fd, "dispatch-" + prior["id"] + ".json") != prior:
        raise ValueError("The owned roster dispatch record needs recovery")
    try:
        directory = library["checked_path"](work.root, "workspace/" + prior["out"], True)
        receipt = anchored_receipt(work, library, observer, prior, directory, prior["expectation"],
                                   job_status(work, directory))
    except (ValueError, OSError, KeyError, TypeError) as error:
        raise ValueError("The preceding owned roster dispatch needs recovery") from error
    if receipt["status"] != "terminal":
        raise ValueError("Another owned roster job is active")
    if clear_terminal:
        os.unlink("active.json", dir_fd=fd)
        os.fsync(fd)


def run(request, library, observer, *, work=None, launch=invocation_result):
    work = work or library["Workbench"]()
    operation, seconds = request["operation"], request["seconds"]
    if (operation not in ("attest", "start", "observe", "observe_terminal") or type(seconds) is not int or not 10 <= seconds <= 86400
            or not HEX.fullmatch(request["id"]) or not HEX.fullmatch(request["reviewDigest"])
            or not HEX.fullmatch(request["engineSha256"]) or request["out"] != "rost-reviewed-jobs/" + request["id"]):
        raise ValueError("Invalid owned launch request")
    if work.version != request["launcherSha256"]:
        raise ValueError("The qualified Rost executable does not match the approved compiler")
    workspace = library["checked_path"](work.root, "workspace", True)
    out = workspace / request["out"]
    parent = out.parent
    if parent.exists() or parent.is_symlink():
        library["checked_path"](work.root, parent.relative_to(work.root).as_posix(), True)
    if operation == "observe_terminal":
        # An expired or changed policy cannot be re-attested. Use only the original
        # private, immutable dispatch and the matching current native job status.
        with dispatch_guard(work.root) as fd:
            prior = read_dispatch(fd, "dispatch-" + request["id"] + ".json") if fd is not None else None
            if (not prior or any(prior[k] != request[k] for k in ("id", "out", "reviewDigest", "seconds"))
                    or prior["expectation"].get("rost_sha256") != request["engineSha256"]):
                raise ValueError("The private terminal job proof is unavailable")
            directory = library["checked_path"](work.root, out.relative_to(work.root).as_posix(), True)
            receipt = anchored_receipt(work, library, observer, request, directory,
                                       prior["expectation"], job_status(work, directory))
            if receipt["status"] != "terminal":
                raise ValueError("The job is not terminal")
            return receipt
    if work.version != request["expected"]["compilerSha256"]:
        raise ValueError("The approved compiler does not match the qualified executable")
    if operation != "observe":
        doctor = json.loads(work.command(["doctor", "--json"], work.root, 2 * MIB))
        if doctor.get("schema") != "rost/doctor/v1" or doctor.get("status") != "ready" or doctor.get("ok") is not True:
            raise ValueError("Installed Rost runtime is not ready")
    expectation = reviewed_scope(work, library, request["expected"], request["caseMonth"], request["engineSha256"])
    if operation == "observe":
        directory = library["checked_path"](work.root, out.relative_to(work.root).as_posix(), True)
        return anchored_receipt(work, library, observer, request, out, expectation, job_status(work, directory))
    with dispatch_guard(work.root, create=operation == "start") as fd:
        registry = roster_registry(work, library, out)
        check_dispatch(fd, work, library, observer, request, clear_terminal=operation == "start")
        if operation == "attest":
            return {"ready": True}
        parent.mkdir(mode=0o700, exist_ok=True)
        library["checked_path"](work.root, parent.relative_to(work.root).as_posix(), True)
        argv = [work.rost, "job", "start", "--policy", expectation["policy"], "--out", str(out),
                "--seconds", str(seconds), "--max-seconds", str(seconds), "--background", "--registry", str(registry)]
        reserve_dispatch(fd, request, expectation)
        started = launch(argv, expectation["cwd"], expectation)
        if (started.get("schema") != "rost/solve-job/v1" or started.get("status") != "preparing"
                or started.get("out") != str(out) or started.get("reserved_seconds") != seconds):
            raise ValueError("The exact job start could not be confirmed")
        return anchored_receipt(work, library, observer, request, out, expectation, job_status(work, out))


if __name__ == "__main__":
    try:
        request = json.loads(base64.b64decode(sys.argv[1], validate=True))
        modules = []
        for argument in sys.argv[2:4]:
            module = {"__name__": "rost_host_library"}
            exec(compile(base64.b64decode(argument, validate=True), "pinned-host-library", "exec"), module)
            modules.append(module)
        print(json.dumps(run(request, *modules), allow_nan=False))
    except Exception:
        print(json.dumps({"error": "The owned Rost operation could not be verified. No retry was made."}))
        sys.exit(1)
