"""Recover a synthetic checked fixture after a gateway timeout, without a solver."""

import argparse
import base64
from contextlib import nullcontext
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
AZURE = ROOT / "scripts/deployment/azure"
INSTALLED_SKILL = Path("/opt/rost/skills/rost")
POLICY = """#!rost v0.1
calendar:
    start = 2026-12-07
    end = 2026-12-08
shifts:
    shift night start=20:00 end=23:00
staff:
    person Alice tags worker
    person Bob tags worker
rules:
    hard cover_night:
        for each d in days:
            count({p in people where assigned(p, night, d)}) == 1
    hard first_night:
        assigned(Alice, night, 2026-12-07)
    hard second_night:
        assigned(Bob, night, 2026-12-08)
"""
ASSIGNMENTS = [("Alice", "2026-12-07", "night"), ("Bob", "2026-12-08", "night")]
COLUMNS = ("person", "date", "shift")
DECODER = """import argparse, json
from openpyxl import load_workbook
parser = argparse.ArgumentParser()
parser.add_argument('--workbook', required=True)
with open(parser.parse_args().workbook, 'rb') as source:
    book = load_workbook(source, read_only=True, data_only=True)
    try:
        if book.sheetnames != ['Roster']:
            raise ValueError('Invalid fixture sheet')
        rows = book['Roster'].iter_rows(values_only=True)
        fields = next(rows)
        if fields != ('person', 'date', 'shift'):
            raise ValueError('Invalid fixture columns')
        assignments = [dict(zip(fields, row)) for row in rows]
    finally:
        book.close()
print(json.dumps({'schema':'rost/export-workbook-readback/v1','assignments':assignments,'sections':{}}))
"""


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def write_json(path, value):
    path.write_text(json.dumps(value, allow_nan=False) + "\n", encoding="ascii")


def smoke(rost, *, gateway_path=None, observer_path=None, skill=None, timeout_fixture=None, handoff=None,
          staged_workspace=False):
    from openpyxl import Workbook, load_workbook

    rost = Path(rost).resolve(strict=True)
    require(rost.is_file() and os.access(rost, os.X_OK), "an explicit local Rost executable is required")
    gateway_path = gateway_path or AZURE / "runtime/inference_gateway.py"
    observer_path = observer_path or AZURE / "rakazo/packages/adapters/src/rost-job-observer.py"
    source = os.environ.get("ROST_SOURCE_CHECKOUT")
    skill = Path(skill) if skill is not None else Path(source) / "skills/rost" if source else INSTALLED_SKILL
    require((skill / "scripts/verify_export.py").is_file(), "provide the Rost skill with --skill or ROST_SOURCE_CHECKOUT")
    timeline = load("gateway_recovery_timeout_fixture", timeout_fixture or AZURE / "runtime/gateway_status_smoke.py")
    observer = load("gateway_recovery_observer", observer_path)
    if staged_workspace:
        # Only the disposable rehearsal mounts this path; never reuse an existing job tree.
        retained = Path("/job-fixture/owned-recovery")
        retained.mkdir(mode=0o700)
        location = nullcontext(retained)
    else:
        location = tempfile.TemporaryDirectory(prefix="rost-gateway-recovery-")
    with location as folder:
        root = Path(folder).resolve(strict=True)
        workspace = root / "workspace"
        job = workspace / "case" / "existing-job"
        checked = job / "checked"
        checked.mkdir(parents=True)
        policy, intent, candidate = workspace / "case.rost", job / "intent.json", checked / "solution.json"
        status_path = job / "fixture-status.json"
        policy.write_text(POLICY, encoding="ascii")
        write_json(candidate, {"schema": "rost/result/v1", "status": "feasible",
                               "assignments": [dict(zip(COLUMNS, row)) for row in ASSIGNMENTS]})
        start = int(time.time()) if handoff is not None else 1000
        write_json(intent, {"schema": "rost/solve-intent/v1", "created_utc": start, "created_monotonic": 10,
                            "policy_sha256": sha(policy), "rost_sha256": sha(rost), "maximum_deadline_utc": start + 300,
                            "max_seconds": 300, "seconds": 300, "threads": 1, "seed": 7})
        decoder = root / "decode.py"
        decoder.write_text(DECODER, encoding="ascii")
        command_categories = []
        env = {"PATH": os.defpath, "HOME": str(root), "ROST_AGENT_SKILL_DIR": str(skill),
               "ROST_AGENT_CACHE_DIR": str(root / "cache"), "PYTHONDONTWRITEBYTECODE": "1"}

        def command(kind, args, *, expected=0):
            if kind == "rost":
                require(args[0] in ("check", "cnl", "validate"), "fixture cannot dispatch a numerical job")
                argv = [str(rost), *args]
                command_categories.append(args[0])
            else:
                require(kind == "readback", "unexpected fixture action")
                argv = [sys.executable, "-B", str(skill / "scripts/verify_export.py"), *args]
                command_categories.append(kind)
            result = subprocess.run(argv, cwd=workspace, env=env, capture_output=True, timeout=20)
            require(result.returncode == expected, f"{command_categories[-1]} failed ({result.returncode})")
            return result.stdout

        check = json.loads(command("rost", ["check", str(policy), "--json"]))
        require(check["ok"] is True, "Rost rejected the fixture policy")
        command("rost", ["cnl", str(policy)])
        command("rost", ["cnl", str(policy), "--verify"])
        stable = {path: sha(path) for path in (policy, intent, candidate)}
        out = job.relative_to(workspace).as_posix()
        status_reads = []

        def observe():
            def status_only(argv, **_request):
                require(argv == ["/opt/rost/bin/rost", "job", "status", "--out", str(job)],
                        "fixture permits only a status read of the existing job")
                status_reads.append(1)
                return subprocess.CompletedProcess(argv, 0, status_path.read_bytes(), b"")

            with patch.object(observer.subprocess, "run", side_effect=status_only):
                return observer.observe(out, workspace=workspace)

        write_json(status_path, {"schema": "rost/solve-job/v1", "status": "running"})
        running = observe()
        write_json(status_path, {"schema": "rost/solve-job/v1", "status": "completed",
                                 "checked_candidate": {"solution": str(candidate), "solution_sha256": sha(candidate)}})
        completed = observe()
        # This is the timeout of the completion turn, not a timeout of the roster job.
        timeout = timeline.smoke(Path(gateway_path))
        after_timeout = observe()
        require(running["binding"] == completed["binding"] and completed == after_timeout
                and after_timeout["outcome"] == "candidate_needs_validation", "lost or changed terminal candidate")
        require(timeout["v2Terminal"]["error"]["code"] == "INFERENCE_MODEL_WAIT_EXPIRED"
                and timeout["upstreamRequests"] == 1, "gateway retry or incorrect failure")

        def recover(binding):
            require(binding == after_timeout["binding"], "recovery does not own this fixture")
            with (root / "recovery-claim").open("x", encoding="ascii") as claim:
                claim.write(binding)
            latest = observe()
            require(latest == after_timeout and all(sha(path) == digest for path, digest in stable.items()),
                    "recovery status or candidate changed")
            proof = json.loads(command("rost", ["validate", str(policy), "--solution", str(candidate), "--json"]))
            require(proof["ok"] is True and proof["validation_readback"]["solution_sha256"] == stable[candidate]
                    and proof["validation_readback"]["policy"]["source_sha256"] == stable[policy],
                    "independent validator did not bind this fixture")
            book = Workbook()
            sheet = book.active
            sheet.title = "Roster"
            sheet.append(COLUMNS)
            for row in json.loads(candidate.read_bytes())["assignments"]:
                sheet.append(tuple(row[name] for name in COLUMNS))
            workbook = root / "draft.xlsx"
            book.save(workbook)
            book.close()
            return workbook

        workbook = recover(completed["binding"])
        try:
            recover(completed["binding"])
        except FileExistsError:
            duplicate_blocked = True
        else:
            raise ValueError("duplicate completion reached validation")

        def readback(book, expected=0):
            return json.loads(command("readback", ["--solution", str(candidate), "--workbook", str(book),
                                                   "--decoder", str(decoder), "--decoder-timeout", "10"],
                                      expected=expected))

        read = readback(workbook)
        require(read["status"] == "matched" and read["workbook_inspected"] is True
                and read["authority"]["granted"] is False
                and read["workbook_sha256"] == sha(workbook) and read["solution_sha256"] == stable[candidate],
                "saved workbook did not round-trip")
        changed = root / "edited-copy.xlsx"
        edited = load_workbook(workbook)
        edited["Roster"]["A2"] = "Unmatched"
        edited.save(changed)
        edited.close()
        require(readback(changed, expected=1)["status"] == "mismatch", "changed workbook was accepted")
        require(command_categories.count("validate") == 1 and all(sha(path) == digest for path, digest in stable.items()),
                "fixture candidate drift or duplicate validation")
        report = {
            "schema": "rost/gateway-owned-recovery-smoke/v1", "synthetic": True,
            "gatewayTimeout": timeout["v2Terminal"], "gatewayDispatches": timeout["upstreamRequests"],
            "job": {"out": out, "before": running, "completed": completed, "afterTimeout": after_timeout},
            "statusReads": len(status_reads), "newSolverJobs": 0, "validationCalls": 1,
            "verifiedWorkbooks": 1, "editedWorkbookRejected": True, "duplicateRecoveryBlocked": duplicate_blocked,
            "providerCalled": False, "approvalGranted": False, "deliveryPublished": False,
        }
        if handoff is not None:
            handoff(report, workbook, read["workbook_sha256"])
        return report


def delivery_envelope(rost, **paths):
    envelope = {}

    def capture(report, workbook, digest):
        envelope.update(receipt={"report": report, "workbookSha256": digest},
                        workbookBase64=base64.b64encode(workbook.read_bytes()).decode("ascii"))

    smoke(rost, handoff=capture, **paths)
    return envelope


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rost", type=Path, required=True)
    parser.add_argument("--gateway", type=Path)
    parser.add_argument("--observer", type=Path)
    parser.add_argument("--skill", type=Path)
    parser.add_argument("--timeout-fixture", type=Path)
    parser.add_argument("--fixture-handoff", action="store_true", help="emit the verified synthetic workbook bytes")
    parser.add_argument("--staged-workspace", action="store_true", help="retain fixtures in the disposable job volume")
    args = parser.parse_args()
    action = delivery_envelope if args.fixture_handoff else smoke
    print(json.dumps(action(args.rost, gateway_path=args.gateway, observer_path=args.observer,
                            skill=args.skill, timeout_fixture=args.timeout_fixture,
                            staged_workspace=args.staged_workspace)))
