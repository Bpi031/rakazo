"""Bounded local deployment regressions; never claims Azure or multi-tenant qualification."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
INCIDENT_SUITES = (
    "packages/adapters/src/codex-team-workspace.test.ts",
    "packages/adapters/src/codex-transport.test.ts",
    "packages/adapters/src/codex-question-validation.test.ts",
    "packages/adapters/src/runs/turn/run-turn-images.test.ts",
    "packages/db/src/threads/events.test.ts",
    "packages/core/src/runs/native-run-error.test.ts",
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--codex", type=Path)
    parser.add_argument("--worker-checkout", type=Path, help="Isolated current Rakazo tree with dependencies installed")
    parser.add_argument("--claude", type=Path)
    parser.add_argument("--licensed-rost", type=Path)
    parser.add_argument("--rost-source", type=Path, help="Optional separate Rost compiler checkout for host/skill checks")
    args = parser.parse_args()
    if (args.claude or args.licensed_rost) and not args.rost_source:
        parser.error("--claude and --licensed-rost require a separate --rost-source checkout")
    if args.out.exists(): raise ValueError("use a new evidence directory")
    args.out.mkdir(mode=0o700, parents=True)
    environment = os.environ.copy()
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    environment.pop("ROST_TEST_CURRENT_WORKER", None)
    worker = ROOT
    if args.licensed_rost: environment["ROST_RAKAZO_SMOKE_BIN"] = str(args.licensed_rost.resolve(strict=True))
    else: environment.pop("ROST_RAKAZO_SMOKE_BIN", None)
    commands = [
        ("python-regression", [sys.executable, "-m", "unittest", "tools.test_azure_deployment", "tools.test_team_deployment", "tools.test_rakazo_fleet", "-v"]),
        ("gateway-regression", [sys.executable, "-m", "unittest", "discover", "-s", "tools", "-p", "test_gateway*.py", "-v"]),
        ("guarded-handler", [sys.executable, "-m", "unittest", "discover", "-s", "tools", "-p", "test_guarded_gateway.py", "-v"]),
        ("node-protocol", ["node", "--test", "scripts/deployment/azure/test_codex.mjs", "scripts/deployment/azure/test_codex_features.mjs", "scripts/deployment/azure/test_native_codex.mjs"]),
        ("node-shell-output", ["node", "--test", "scripts/deployment/azure/test_shell_output.mjs"]),
        ("agent-report-source-boundary", [sys.executable, "-m", "unittest", "discover", "-s",
            "scripts/deployment/azure/rakazo/packages/adapters/src", "-p", "test_agent_report_reader.py", "-v"]),
        ("workbench-file-boundary", [sys.executable, "-m", "unittest", "discover", "-s",
            "scripts/deployment/azure/rakazo/packages/adapters/src", "-p", "test_workbench_files.py", "-v"]),
        ("native-file-boundary", [sys.executable, "-m", "unittest", "discover", "-s",
            "scripts/deployment/azure/rakazo/packages/adapters/src", "-p", "test_native_files.py", "-v"]),
        ("token-free-job-observer", [sys.executable, "-m", "unittest", "discover", "-s",
            "scripts/deployment/azure/rakazo/packages/adapters/src", "-p", "test_rost_job_observer.py", "-v"]),
    ]
    if args.worker_checkout:
        worker = args.worker_checkout.resolve(strict=True)
        if (worker / ".env").exists() or not (worker / "node_modules/.bin/vitest").is_file():
            parser.error("worker checkout must have Vitest installed and no .env")
        for name in INCIDENT_SUITES:
            if (worker / name).read_bytes() != (ROOT / name).read_bytes():
                parser.error(f"incident replay test differs from reviewed source: {name}")
        environment.update(ROST_TEST_RAKAZO_CHECKOUT=str(worker), ROST_TEST_CURRENT_WORKER="1")
        commands.append(("worker-incidents", ["node_modules/.bin/vitest", "run", *INCIDENT_SUITES]))
    if args.rost_source:
        rost_source = args.rost_source.resolve(strict=True)
        environment["ROST_SOURCE_CHECKOUT"] = str(rost_source)
        commands.append(("rost-image-contract", [sys.executable, str(rost_source / "tools/test_rost_rakazo_image.py")]))
    else:
        environment.pop("ROST_SOURCE_CHECKOUT", None)
    if args.codex:
        codex = str(args.codex.resolve(strict=True))
        commands.insert(0, ("codex-schema", [sys.executable, "tools/check_codex_protocol.py", "--codex", codex]))
        commands.extend([
            ("codex-handshake", [sys.executable, "scripts/deployment/azure/runtime/protocol_smoke.py", "--codex", codex]),
            ("codex-local-stub-text", [sys.executable, "tools/smoke_codex_offline.py", "--codex", codex]),
            ("codex-local-stub-image", [sys.executable, "tools/smoke_codex_offline.py", "--codex", codex, "--image"]),
            ("codex-local-stub-question", [sys.executable, "tools/smoke_codex_offline.py", "--codex", codex, "--question"]),
            ("codex-native-lifecycle", [sys.executable, "scripts/deployment/azure/runtime/native_protocol_smoke.py", "--codex", codex,
                                       *(["--source-first"] if args.rost_source else [])]),
        ])
    if args.claude:
        commands.append(("claude-source-first-discovery", [sys.executable,
            str(rost_source / "scripts/deployment/office_harness/probe_claude.py"),
            "--claude", str(args.claude.resolve(strict=True)), "--with-read-tool"]))
    report = {"schema": "rost/azure-local-checks/v1", "status": "running", "release_qualified": False,
              "azure_verified": False, "container_license_verified": False, "live_llm_used": False,
              "native_host_smoke_selected": bool(args.licensed_rost), "checks": []}
    schema_failed = False
    for name, command in commands:
        if schema_failed and name.startswith("codex-"):
            report["checks"].append({"name": name, "status": "blocked", "requires": "codex-schema"})
            continue
        started = time.monotonic(); print(f"[check] {name}", flush=True)
        with (args.out / f"{name}.log").open("wb") as log:
            try:
                result = subprocess.run(command, cwd=worker if name == "worker-incidents" else ROOT,
                                        env=environment, stdout=log, stderr=log, timeout=180)
                check = {"name": name, "returncode": result.returncode}
            except (OSError, subprocess.TimeoutExpired) as error:
                check = {"name": name, "status": "failed", "error_type": type(error).__name__}
        report["checks"].append({**check, "wall_s": time.monotonic() - started})
        if check.get("returncode") != 0:
            print(f"[failed] {name}: see {name}.log", flush=True)
            if args.licensed_rost:
                break
            if name == "codex-schema":
                schema_failed = True
    ok = len(report["checks"]) == len(commands) and all(x.get("returncode") == 0 for x in report["checks"])
    report["status"] = "passed_scoped_checks" if ok else "failed"
    (args.out / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Report: {args.out / 'report.json'}")
    return 0 if ok else 1


if __name__ == "__main__": raise SystemExit(main())
