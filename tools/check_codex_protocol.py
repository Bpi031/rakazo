"""Compare a real Codex app-server with the reviewed protocol. Never update the baseline in place."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

AZURE = Path(__file__).resolve().parents[1] / "scripts/deployment/azure"
BASE = AZURE / "protocol"
SCHEMAS = ("DynamicToolCallParams.json", "DynamicToolCallResponse.json", *(
    f"v2/{name}.json" for name in (
        "ConfigRequirementsReadResponse", "FsChangedNotification", "FsWatchParams",
        "ModelListParams", "ReviewStartParams", "SkillsListParams", "ThreadCompactStartParams",
        "ThreadForkParams", "ThreadResumeParams", "ThreadStartParams", "TurnStartParams",
        "TurnSteerParams", "TurnSteerResponse", "TurnStartedNotification", "TurnCompletedNotification",
        "ItemStartedNotification", "ItemCompletedNotification", "AgentMessageDeltaNotification",
        "ThreadTokenUsageUpdatedNotification", "TurnPlanUpdatedNotification",
        "ServerRequestResolvedNotification", "ErrorNotification",
    )
))


def changes(before, after, path="$"):
    if type(before) is not type(after):
        yield path
    elif isinstance(before, dict):
        for key in sorted(before.keys() | after.keys()):
            child = f"{path}.{key}"
            if key not in before or key not in after:
                yield child
            else:
                yield from changes(before[key], after[key], child)
    elif before != after:
        yield path


def compare(generated, version, baseline=BASE, candidate=None):
    reviewed = json.loads((baseline / "manifest.json").read_bytes())
    generator = f"{version} app-server generate-json-schema --experimental"
    problems = []
    if reviewed["generator"] != generator:
        problems.append(f"CLI mismatch: expected {reviewed['generator']}, got {generator}")
    if set(reviewed["files"]) != set(SCHEMAS):
        problems.append("Reviewed protocol must cover the exact managed schema set")
    fingerprints = {}
    if candidate:
        candidate.mkdir(mode=0o700, parents=True, exist_ok=False)
    for name in SCHEMAS:
        actual, original = generated / name, baseline / name
        if not actual.is_file() or actual.is_symlink():
            problems.append(f"{name}: missing from generated protocol")
            continue
        data = actual.read_bytes()
        current = json.loads(data)
        fingerprints[name] = hashlib.sha256(data).hexdigest()
        if candidate:
            output = candidate / name
            output.parent.mkdir(exist_ok=True)
            output.write_bytes(data)
        if not original.is_file() or original.is_symlink():
            problems.append(f"{name}: missing from reviewed protocol")
            continue
        previous = original.read_bytes()
        if hashlib.sha256(previous).hexdigest() != reviewed["files"].get(name):
            problems.append(f"{name}: invalid baseline checksum")
        differences = list(changes(json.loads(previous), current))
        if differences:
            problems.append(f"{name}: {len(differences)} changes: {', '.join(differences[:6])}")
    if candidate and len(fingerprints) == len(SCHEMAS):
        (candidate / "manifest.json").write_text(json.dumps(
            {"generator": generator, "files": dict(sorted(fingerprints.items()))}, indent=2) + "\n")
    return problems


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", type=Path, required=True)
    parser.add_argument("--candidate-dir", type=Path, help="Write a separate proposal, even on version drift")
    args = parser.parse_args()
    binary = args.codex.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="codex-protocol-") as home:
        env = {"PATH": os.environ["PATH"], "HOME": home, "CODEX_HOME": home}
        version = subprocess.check_output([binary, "--version"], cwd=home, env=env,
                                          text=True, timeout=15).strip()
        if not re.fullmatch(r"codex-cli \d+\.\d+\.\d+(?:-[\w.-]+)?", version):
            raise ValueError("unexpected Codex version banner")
        generated = Path(home) / "generated"
        subprocess.run([binary, "app-server", "generate-json-schema", "--experimental",
                        "--out", generated], cwd=home, env=env, check=True, timeout=60)
        problems = compare(generated, version, candidate=args.candidate_dir)
    print(f"{version}: checked {len(SCHEMAS)} managed schemas")
    for problem in problems:
        print(problem)
    return int(bool(problems))


if __name__ == "__main__":
    raise SystemExit(main())
