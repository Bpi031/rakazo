"""Rehearse a legacy gateway rollback and owned delivery in disposable offline staging."""

import argparse
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
import uuid

from gateway_staging_proxy_smoke import docker, pair_revision, read_evidence, verify_images
from gateway_legacy_fixture import LEGACY, read_legacy_source


ROOT = Path(__file__).resolve().parents[1]
AZURE = ROOT / "scripts/deployment/azure"
RUNTIME = AZURE / "runtime"
CHAT = "Legacy staging chat: deliver the existing synthetic roster."
sys.path.insert(0, str(AZURE))
try:
    from build import check_app_smoke, check_recovery_workbook
finally:
    sys.path.pop(0)


DRIVER = r'''
from contextlib import closing
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys

sys.path.insert(0, "/app")
phase = sys.argv[1]
message = json.load(sys.stdin)
if phase in ("seed", "rollback"):
    from types import ModuleType
    engine = ModuleType("legacy")
    engine.__file__ = "pinned-legacy-inference-gateway.py"
    exec(compile(message["legacy"], engine.__file__, "exec"), engine.__dict__)
else:
    import inference_gateway as engine
    from gateway.lifecycle import RequestActivity, TerminalReceipts, owner_of
    from gateway.rollback import review_backup

root = Path("/fixture")
key_file = root / "key"
jobs = root / "job-inventory.json"
chat_file = root / "saved-chat.json"
marker = root / "phase"
ledger_path = root / "inference.sqlite"
continuation_path = root / "continuations.sqlite"
expected_phase = {"upgrade": "seed", "rollback": "upgrade", "verify": "rollback"}
assert phase == "seed" and not marker.exists() or marker.read_text() == expected_phase[phase]

def digest(value):
    return hashlib.sha256(value).hexdigest()

retained = Path("/job-fixture/owned-recovery")
workspace = retained / "workspace"
jobdir = workspace / "case/existing-job"
candidate = jobdir / "checked/solution.json"
intent = json.loads((jobdir / "intent.json").read_text())
status = json.loads((jobdir / "fixture-status.json").read_text())
assert status["status"] == "completed"
assert digest(candidate.read_bytes()) == status["checked_candidate"]["solution_sha256"]
assert digest((workspace / "case.rost").read_bytes()) == intent["policy_sha256"]
assert digest(json.dumps(intent, sort_keys=True).encode()) == message["binding"]
job_files = [workspace / "case.rost", jobdir / "intent.json", jobdir / "fixture-status.json",
             candidate, retained / "draft.xlsx"]
files_digest = digest(json.dumps([digest(file.read_bytes()) for file in job_files]).encode())
assert digest((retained / "draft.xlsx").read_bytes()) == message["workbookSha256"]

scope = {"space": "gw05-space", "user": "gw05-user", "bot": "gw05-bot",
         "run": "staging", "model": "neon-legacy"}
row = {"model": scope["model"], "upstream_model": "vertex/gemini-4-neon",
       "provider": "requesty", "upstream_api": "chat_completions", "opaque_reasoning_replay": True,
       "base_url": "https://router.requesty.ai/v1", "credential_file": "/nonexistent"}
source = {"id": "synthetic-chat", "choices": [{"finish_reason": "tool_calls",
          "message": {"role": "assistant", "tool_calls": [{
              "id": "call-fixture", "type": "function",
              "function": {"name": "rakazo__workspace_read", "arguments": '{"path":"fixture.txt"}'},
              "extra_content": {"google": {"thought_signature": "AQID+/A="}},
          }]}}]}
if phase == "seed":
    with os.fdopen(os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
        stream.write(secrets.token_hex(32))
    jobs.write_text(json.dumps(message["jobs"], sort_keys=True))

key = key_file.read_text()
assert key_file.stat().st_mode & 0o777 == 0o600
ledger = engine.Ledger(ledger_path)
store = engine.Continuations(continuation_path)
if phase == "seed":
    response = engine.requesty_chat_response(source, upstream_model=row["upstream_model"])
    items = engine.wrap_reasoning(response, scope, row, key, store)["output"]
    assert items[0]["encrypted_content"].startswith(engine.REASONING_REFERENCE_PREFIX)
    items.append({"type": "function_call_output", "call_id": "call-fixture", "output": "checked fixture"})
    chat_file.write_text(json.dumps({"input": items}))
    assert "AQID+/A=" not in chat_file.read_text()
    call = ledger.reserve(scope, now=1000, output_tokens=10)
    ledger.settle(call, "transport_completed", {"input_tokens": 4, "output_tokens": 2})
    # Witnesses stay in staging state. The report never includes the key or saved history.
    (root / "identity.json").write_text(json.dumps({
        "key": digest(key.encode()), "jobs": digest(jobs.read_bytes()), "chat": digest(chat_file.read_bytes()),
        "jobFiles": files_digest,
    }))
    chat_file.with_suffix(".txt").write_text(message["chat"])

identity = json.loads((root / "identity.json").read_text())
assert hmac.compare_digest(digest(key.encode()), identity["key"])
assert digest(jobs.read_bytes()) == identity["jobs"]
assert files_digest == identity["jobFiles"]
assert digest(chat_file.read_bytes()) == identity["chat"]
saved = json.loads(chat_file.read_text())
restored = engine.restore_reasoning(saved, {**scope, "run": phase}, row, key, store)
outbound = engine.requesty_chat_request({**restored, "model": row["upstream_model"],
                                        "max_output_tokens": 128})
assert outbound["messages"][0] == source["choices"][0]["message"]
assert outbound["messages"][1]["tool_call_id"] == "call-fixture"
assert outbound["messages"][1]["content"] == "checked fixture"

if phase == "upgrade":
    request = ledger.reserve(scope, now=1000, output_tokens=20)
    receipts = TerminalReceipts(ledger.connect, lambda: 1000)
    activity = RequestActivity(lambda: 100, receipts)
    activity.begin("fixture-auth", request, "connecting", 105)
    activity.advance(request, "streaming", dispatched=True)
    activity.finish("fixture-auth", request, "outcome_unknown", ("delivery", "publish", "INFERENCE_DELIVERY_UNKNOWN"))
    (root / "request-id").write_text(request)
    with closing(ledger.connect()) as src, closing(sqlite3.connect(root / "backup.sqlite")) as dst:
        src.backup(dst)
    (root / "backup.sqlite").chmod(0o600)
    assert review_backup(root / "backup.sqlite")["legacyReader"] == "no_guarded_admission_recorded"

expected = (1, 2, 1) if phase == "seed" else (2, 22, 1)
usage = ledger.view(scope, [row["model"]], now=1000)["models"][0]
assert (usage["calls"], usage["outputReserved"], usage["knownUsageCalls"]) == expected
assert (usage["inputTokens"], usage["outputTokens"]) == (4, 2)
if phase == "verify":
    receipt = TerminalReceipts(ledger.connect, lambda: 1100).lookup(
        (root / "request-id").read_text(), owner_of("fixture-auth"))
    assert receipt["outcome"] == "outcome_unknown"

marker.write_text(phase)
print(json.dumps({"phase": phase, "legacyChat": chat_file.with_suffix(".txt").read_text(),
                  "jobInventorySha256": identity["jobs"], "jobFilesSha256": files_digest, "signingKeyUnchanged": True,
                  "privateReplayPassed": True, "knownOutputTokens": usage["outputTokens"],
                  "conservativeCharge": usage["outputReserved"],
                  "terminalUnknownPreserved": phase == "verify"}))
'''


def digest(data):
    return hashlib.sha256(data).hexdigest()


def run(args):
    report = read_evidence(args.build_report, args.build_sha256)
    pair = pair_revision(report)
    call = docker(args.docker_socket)
    verify_images(call, report)
    images = report["images"]
    test = report["test_app"]
    if (test["release_id"] != images["app"]["id"] or test["exported"] is not False
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", test["id"])):
        raise ValueError("unexpected packaged app test image")
    postgres = report["bases"]["postgres"]
    if not re.fullmatch(r"postgres@sha256:[a-f0-9]{64}", postgres):
        raise ValueError("unexpected packaged database image")
    local = ("--platform", "linux/amd64", "--pull", "never")
    local_offline = (*local, "--network", "none")
    runtime = "/opt/team/runtime"
    legacy = read_legacy_source()
    name = "rost-gw05-" + uuid.uuid4().hex[:12]
    phases = []
    with ExitStack() as cleanup:
        volume, job_volume = name + "-volume", name + "-job-volume"
        for target in (volume, job_volume):
            call("volume", "create", target)
            cleanup.callback(call, "volume", "rm", target)
        fixture_mount = f"type=volume,src={job_volume},dst=/job-fixture"
        recovery_source = (ROOT / "tools/gateway_owned_recovery_smoke.py").read_bytes()
        recovery = check_recovery_workbook(call(
            "run", "--rm", "-i", *local_offline, "--mount", fixture_mount, "--workdir", runtime,
            "--user", "0:0", "--entrypoint", "/opt/office-python/bin/python3", images["computer"]["id"],
            "-IB", "-", "--rost", "/opt/rost/bin/rost",
            "--skill", "/opt/rost/skills/rost", "--gateway", runtime + "/inference_gateway.py",
            "--observer", runtime + "/rost-job-observer.py", "--timeout-fixture", runtime + "/gateway_status_smoke.py",
            "--fixture-handoff", "--staged-workspace", timeout=150, data=recovery_source))
        jobs = {"completed": recovery["receipt"]["report"]["job"]["afterTimeout"],
                "unrelated": {"status": "running", "fixtureOnly": True}}
        checks = {"binding": jobs["completed"]["binding"], "workbookSha256": recovery["receipt"]["workbookSha256"]}
        jobs_digest = digest(json.dumps(jobs, sort_keys=True).encode())
        for phase in ("seed", "upgrade", "rollback", "verify"):
            proof = json.loads(call("run", "--rm", "-i", *local_offline,
                "--mount", f"type=volume,src={volume},dst=/fixture",
                "--mount", fixture_mount + ",readonly",
                "--user", "0:0", "--entrypoint", "python3", images["gateway"]["id"], "-IB", "-c", DRIVER, phase,
                data=json.dumps({**checks, "legacy": legacy.decode() if phase in ("seed", "rollback") else None,
                                 "jobs": jobs if phase == "seed" else None, "chat": CHAT}).encode()))
            if (proof["phase"] != phase or proof["jobInventorySha256"] != jobs_digest
                    or proof["legacyChat"] != CHAT or proof["signingKeyUnchanged"] is not True
                    or proof["privateReplayPassed"] is not True or proof["knownOutputTokens"] != 2
                    or proof["conservativeCharge"] != (2 if phase == "seed" else 22)
                    or proof["terminalUnknownPreserved"] is not (phase == "verify")
                    or (phases and proof["jobFilesSha256"] != phases[0]["jobFilesSha256"])):
                raise ValueError("missing rollback evidence in isolated staging")
            phases.append(proof)

        database = name + "-db"
        dbname = "rakazo_checkpoint_" + uuid.uuid4().hex
        dburl = f"postgresql://postgres:disposable-test-only@127.0.0.1:5432/{dbname}"
        appurl = f"postgresql://{dbname.replace('rakazo_checkpoint_', 'app_')}:{secrets.token_hex(16)}@127.0.0.1:5432/{dbname}"
        call("run", "-d", "--name", database, *local_offline, "-e", "POSTGRES_PASSWORD=disposable-test-only",
             "-e", f"POSTGRES_DB={dbname}", postgres)
        cleanup.callback(call, "rm", "-fv", database)
        for _ in range(30):
            try:
                call("exec", database, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", timeout=5)
                break
            except ValueError:
                time.sleep(1)
        else:
            raise ValueError("isolated database did not start")
        app = (*local, "--network", "container:" + database)
        call("run", "--rm", *app, "-e", f"DATABASE_URL={dburl}", test["id"],
             "pnpm", "--filter", "@rakazo/db", "exec", "prisma", "migrate", "deploy", timeout=100)
        source = (RUNTIME / "gateway_owned_delivery.postgres.test.ts").read_text()
        recovery["receipt"]["rollbackRehearsal"] = phases[-1]
        delivered = json.loads(call("run", "--rm", "-i", *app, "--user", "0:0", "--entrypoint", "node",
            "-e", "VERIFY_DATABASE=1", "-e", f"DATABASE_URL={appurl}", "-e", f"ROST_DELIVERY_FIXTURE_DB={dburl}",
            "-e", "ROST_DELIVERY_FIXTURE_PACKAGED=1", "-e", "ROST_GW05_REHEARSAL=1", test["id"],
            "--input-type=module", "-e", (RUNTIME / "gateway_vitest_smoke.mjs").read_text(), "delivery",
            data=json.dumps({"source": source, **recovery}).encode(), timeout=120))
        check_app_smoke(delivered, "delivery", source, workbook_sha=recovery["receipt"]["workbookSha256"])
    return {"schema": "rost/gateway-rollback-rehearsal/v1", "pairRevision": pair, "legacySourceCommit": LEGACY,
            "legacyGatewayImageTested": False, "externalNetwork": False, "synthetic": True,
            "phases": phases, "delivery": delivered,
            "checks": {"oldChatReopened": True, "checkpointRestored": True, "signingKeyUnchanged": True,
                       "usagePreserved": True, "jobInventoryUnchanged": True, "retainedJobFilesUnchanged": True,
                       "authenticatedDeliveries": 1,
                       "newSolverJobs": 0}, "rolloutAuthorized": False}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--docker-socket", type=Path, required=True)
    cli.add_argument("--build-report", type=Path, required=True)
    cli.add_argument("--build-sha256", required=True)
    cli.add_argument("--out", type=Path, required=True)
    args = cli.parse_args()
    with args.out.open("x") as stream:
        try:
            print(json.dumps(run(args), indent=2), file=stream)
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            cli.exit(1, f"GW05 rehearsal failed: {error}\n")
