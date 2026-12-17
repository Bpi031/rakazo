"""Read one private Rost job. No solving, control writes, licenses or model calls."""
import hashlib
import json
import math
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

JOB_STATUSES = frozenset(("reserved", "preparing", "starting", "running", "stopping", "checking",
                          "completed", "stopped", "failed", "recovery_required"))


def outcome(status):
    """Only a first-stage, native proof can diagnose the original hard model."""
    if status.get('observed_status') == 'recovery_required' or status.get('status') == 'recovery_required':
        return 'technical_failure'
    if status.get('status') not in ('completed', 'stopped', 'failed'):
        return 'running'
    if status.get('status') == 'failed':
        return 'technical_failure'
    terminal = status.get('native_terminal') or {}
    if status.get('checked_candidate'):
        return 'candidate_needs_validation'
    if (status.get('status') == 'completed' and terminal.get('status') == 'native_returned'
            and type(terminal.get('native_status')) is int and terminal['native_status'] == 3
            and type(terminal.get('stage')) is int and terminal['stage'] == 0
            and terminal.get('solution_count') == 0 and not terminal.get('reason')):
        return 'proven_infeasible'
    return 'no_candidate_unknown'


def verify_current_inputs(intent, root):
    ledger = Path(intent['policy']).with_suffix('.rost-relax.json')
    if ledger.exists() or ledger.is_symlink():
        raise ValueError('The effective policy changed after this job')
    if not isinstance(intent.get('inputs'), list) or not 1 <= len(intent['inputs']) <= 256:
        raise ValueError('Missing bounded input pins')
    total = 0
    for pin in intent['inputs']:
        path = Path(pin['path'])
        relative = path.relative_to(root)
        current = root
        for part in relative.parts:
            current = current / part
            if part in ('', '.', '..') or current.is_symlink():
                raise ValueError('Unstable input path')
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError('Input must be regular')
            raw = stream.read(16 * 1024**2 + 1)
        total += len(raw)
        if len(raw) > 16 * 1024**2 or total > 64 * 1024**2 or hashlib.sha256(raw).hexdigest() != pin['sha256']:
            raise ValueError('Current inputs do not match the terminal proof')


def solution_digest(path):
    if (path.resolve(strict=True) != path or not path.is_file()
            or path.stat().st_size > 256 * 1024**2):
        raise ValueError('unsupported candidate')
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def saved_candidate(directory, candidate):
    # Compact Rost status omits the private file name. Match only the pinned
    # bytes within this job, never an arbitrary or most-recent solution.
    checked = directory / 'checked'
    if checked.resolve(strict=True) != checked:
        raise ValueError('unsupported candidate directory')
    if 'solution' in candidate:
        path = Path(candidate['solution'])
        if (path.name == 'solution.json' and path.parent.parent == checked
                and solution_digest(path) == candidate['solution_sha256']):
            return path
    else:
        remaining = 512 * 1024**2
        with os.scandir(checked) as entries:
            for index, entry in enumerate(entries):
                if index >= 4096:
                    raise ValueError('candidate directory exceeds cap')
                if not entry.is_dir(follow_symlinks=False):
                    continue
                path = Path(entry.path) / 'solution.json'
                if path.is_symlink() or not path.is_file():
                    continue
                remaining -= path.stat().st_size
                if remaining < 0:
                    raise ValueError('candidate search exceeds cap')
                if solution_digest(path) == candidate['solution_sha256']:
                    return path
    raise ValueError('missing checked candidate')


def installed_file(path, limit, *, digest=False):
    # Only the operator-installed tree can attest a bundled executable.
    for parent in path.parents:
        meta = parent.lstat()
        if not stat.S_ISDIR(meta.st_mode) or meta.st_uid or meta.st_mode & 0o022:
            raise ValueError('untrusted install directory')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        meta = os.fstat(f.fileno())
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid or meta.st_mode & 0o022
                or not 0 < meta.st_size <= limit):
            raise ValueError('untrusted installed file')
        if not digest:
            return json.loads(f.read(limit + 1))
        sha = hashlib.sha256()
        size = 0
        while chunk := f.read(1024**2):
            size += len(chunk)
            if size > limit:
                raise ValueError('oversized launcher')
            sha.update(chunk)
        if size != meta.st_size or os.fstat(f.fileno()).st_ctime_ns != meta.st_ctime_ns:
            raise ValueError('launcher changed')
        return sha.hexdigest()


def installed_compiler(engine):
    if not isinstance(engine, str) or len(engine) != 64 or any(c not in '0123456789abcdef' for c in engine):
        raise ValueError('invalid packaged engine identity')
    base = Path('/opt/rost')
    launcher = installed_file(base / 'bin/rost', 128 * 1024**2, digest=True)
    if engine == launcher:
        return launcher
    build = installed_file(base / 'BUILD_PROVENANCE.json', 256 * 1024)
    if (build.get('schema') != 'rost/private-development-release/v1'
            or build.get('target') != 'x86_64-unknown-linux-gnu'
            or build.get('binaries', {}).get('rost') != engine):
        raise ValueError('unmatched packaged engine')
    return launcher


def checked_revision(proof, intent, status, root, directory):
    policy = Path(intent['policy'])
    cwd = Path(intent['cwd'])
    if (proof['policy'] != str(policy.relative_to(root.parent)) or
            proof['cwd'] != str(cwd.relative_to(root.parent)) or
            not cwd.resolve(strict=True).is_relative_to(root) or
            cwd != cwd.resolve(strict=True) or
            intent['policy_sha256'] != proof['source'] or
            (intent['rost_sha256'] != proof['compiler'] and
             installed_compiler(intent['rost_sha256']) != proof['compiler']) or
            status.get('status') not in ('running', 'checking', 'completed', 'stopped') or
            status.get('observed_status') == 'recovery_required'):
        raise ValueError('unmatched revision')
    verify_current_inputs(intent, root)
    pins = {(str(Path(p['path']).relative_to(root.parent)), p['sha256']) for p in intent['inputs']}
    expected = {(p['path'], p['sha256']) for p in proof['inputs']}
    if pins != expected | {(proof['policy'], proof['source'])}:
        raise ValueError('job inputs changed')
    if not (directory / 'worker.log').is_file():
        raise ValueError('execution not established')
    if outcome(status) != 'candidate_needs_validation':
        return {'revisionEvidence': 'applied'}
    candidate = status['checked_candidate']
    solution = saved_candidate(directory, candidate)
    with tempfile.TemporaryFile() as output:
        subprocess.run(['/opt/rost/bin/rost', 'validate', str(policy), '--solution', str(solution), '--json'],
                       cwd=cwd, stdin=subprocess.DEVNULL, stdout=output,
                       stderr=subprocess.DEVNULL, check=True, timeout=25)
        if output.tell() > 2 * 1024**2:
            raise ValueError('validation output exceeds cap')
        output.seek(0)
        result = json.load(output)
    receipt = result['validation_readback']
    actual = solution_digest(solution)
    verify_current_inputs(intent, root)
    if (result.get('ok') is not True or result.get('status') != 'valid'
            or result.get('schema') != 'rost/validation/v1'
            or receipt.get('schema') != 'rost/validation-readback/v1'
            or receipt['policy'].get('original_policy') is not True
            or receipt['policy']['source_sha256'] != proof['source']
            or receipt['solution_sha256'] != actual or candidate['solution_sha256'] != actual):
        raise ValueError('validation not bound to the saved candidate')
    return {'revisionEvidence': 'validated', 'solutionSha256': actual}


def binding_for_intent(intent):
    # Preparation can add captured inputs; bind only immutable reservation identity.
    identity = {key: intent[key] for key in (
        "schema", "created_utc", "created_monotonic", "policy_sha256", "rost_sha256",
        "maximum_deadline_utc", "max_seconds", "seconds", "threads", "seed")}
    return hashlib.sha256(json.dumps(identity, sort_keys=True, allow_nan=False).encode()).hexdigest()


def observe(relative, *, workspace=Path("/home/rakazo/workspace"), proof=None):
    parts = relative.split("/")
    if (not relative or len(relative) > 512 or any(p in ("", ".", "..") for p in parts)
            or any(ord(c) < 32 for c in relative) or relative.startswith("/")):
        raise ValueError("invalid relative job path")
    root = workspace.resolve(strict=True)
    directory = root.joinpath(*parts).resolve(strict=True)
    if directory == root or not directory.is_relative_to(root) or not directory.is_dir():
        raise ValueError("outside private workspace")
    intent_path = directory / "intent.json"
    if intent_path.is_symlink() or intent_path.stat().st_size > 262144:
        raise ValueError("invalid intent")
    intent = json.loads(intent_path.read_bytes())
    if intent.get("schema") != "rost/solve-intent/v1":
        raise ValueError("unsupported intent")
    if not isinstance(intent["maximum_deadline_utc"], (float, int)):
        raise ValueError("invalid deadline")
    binding = binding_for_intent(intent)
    result = subprocess.run(
        ["/opt/rost/bin/rost", "job", "status", "--out", str(directory)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=10, check=True,
    )
    if len(result.stdout) > 65536:
        raise ValueError("status cap")
    status = json.loads(result.stdout)
    if status.get("schema") != "rost/solve-job/v1":
        raise ValueError("unsupported status")
    if not isinstance(status.get("status"), str) or status["status"] not in JOB_STATUSES:
        raise ValueError("unsupported job status")
    if "observed_status" in status and status["observed_status"] != "recovery_required":
        raise ValueError("unsupported observed status")
    classification = outcome(status)
    evidence = {}
    elapsed = status.get('elapsed_wall_s')
    if (proof is None and status['status'] == 'completed' and classification == 'candidate_needs_validation'
            and type(elapsed) in (int, float) and math.isfinite(elapsed) and 0 < elapsed <= 604800):
        # Timing is advisory. Missing package metadata must never suppress a completion.
        try:
            compiler = installed_compiler(intent['rost_sha256'])
        except (ValueError, OSError, TypeError, AttributeError):
            compiler = None
        if compiler is not None:
            evidence['timing'] = {'compiler': compiler, 'source': intent['policy_sha256'],
                                  'elapsedSeconds': round(elapsed, 3), 'requestedSeconds': intent['seconds']}
    if proof is not None:
        if proof['binding'] != binding:
            raise ValueError('job identity changed')
        evidence.update(checked_revision(proof, intent, status, root, directory))
    if classification == 'proven_infeasible':
        verify_current_inputs(intent, root)
    return {**evidence, "binding": binding, "deadlineUtc": intent["maximum_deadline_utc"],
            "status": status.get("status"),
            "outcome": classification,
            **({"observedStatus": status["observed_status"]} if "observed_status" in status else {})}


if __name__ == "__main__":
    try:
        workspace = Path('/home/rakazo')
        for part in (sys.argv[2] if len(sys.argv) > 2 else 'workspace').split('/'):
            if part in ('', '.', '..'): raise ValueError('invalid observation root')
            workspace = workspace / part
            if workspace.is_symlink(): raise ValueError('invalid observation root')
        print(json.dumps(observe(sys.argv[1], workspace=workspace,
                                 proof=json.loads(sys.argv[3]) if len(sys.argv) > 3 else None), allow_nan=False))
    except Exception:
        # Never disclose paths, status contents or subprocess output on failure.
        print(json.dumps({"error": "owned_job_observation_unavailable"}))
        sys.exit(1)
