"""Inspect an already started synthetic stack; never enable inference or launch work."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess


HTTP_CHECK = r"""
for (const url of ["http://127.0.0.1:5173/", "http://api:3100/health", "http://api:3100/ready", "http://inference:8080/health"]) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  const body = await response.text();
  if (response.status !== 200 || (url.endsWith("/") ? !body.includes("<html") : !JSON.parse(body).ok))
    throw new Error("synthetic startup HTTP check failed");
  console.log(JSON.stringify({ url, status: response.status, passed: true }));
}
"""


def disabled_routes(path):
    document = json.loads(path.read_text())
    if document.get("schema") not in ("rost/foundry-routes/v1", "rost/inference-routes/v2") or not document.get("routes"):
        raise ValueError("reviewed route configuration required")
    if any(row.get("enabled") is not False for row in document["routes"]):
        raise ValueError("this smoke requires every inference route to remain disabled")


def check_hospital_services(run, states, enabled):
    # Read only the effective flag from each running replica. Compose defaults
    # alone cannot detect an older worker or a service-specific override.
    probe = "process.stdout.write(String(process.env.HOSPITAL_WORKFLOWS_ENABLED === 'true'))"
    for row in states:
        if row["Service"] in ("api", "worker"):
            actual = run(["docker", "exec", row["ID"], "node", "-e", probe]).strip()
            if actual != ("true" if enabled else "false"):
                raise ValueError(f"Hospital Workflows setting differs on {row['Service']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compose", type=Path, required=True)
    parser.add_argument("--routes", type=Path, required=True)
    parser.add_argument("--build-report", type=Path, required=True)
    parser.add_argument("--hospital-workflows", action="store_true",
                        help="Expect Hospital Workflows on both API and worker (default: off)")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(mode=0o700, exist_ok=False)
    report = {"schema": "rost/control-plane-startup-smoke/v1", "status": "running",
              "live_llm_used": False, "solver_used": False, "azure_verified": False,
              "release_qualified": False}
    try:
        disabled_routes(args.routes)
        built = json.loads(args.build_report.read_text())
        if built.get("status") != "built_unlicensed_smoke_passed":
            raise ValueError("a successful scoped image build is required")

        def run(command):
            result = subprocess.run(command, text=True, capture_output=True, timeout=60)
            if result.returncode:
                # Docker errors can contain operator configuration; retain no raw stderr.
                raise ValueError("bounded Docker startup check failed")
            return result.stdout

        compose = ["docker", "compose", "-f", str(args.compose.resolve())]
        lines = run([*compose, "ps", "--all", "--format", "json"]).splitlines()
        states = [json.loads(line) for line in lines if line.strip()]
        expected = {"postgres", "api", "worker", "web", "supervisor", "inference"}
        if {row["Service"] for row in states} != expected or any(row["State"] != "running" for row in states):
            raise ValueError("all six scoped services must be running")
        for row in states:
            if row["Service"] == "postgres":
                if row.get("Health") != "healthy": raise ValueError("database is not healthy")
                continue
            role = {"api": "app", "worker": "app", "web": "app", "inference": "gateway"}.get(row["Service"], row["Service"])
            actual = run(["docker", "inspect", "--format", "{{.Image}}", row["ID"]]).strip()
            # Containerd may record an image-index digest; resolve that immutable ID
            # to AMD64 rather than accepting a matching but mutable tag.
            image = json.loads(run(["docker", "image", "inspect", "--platform", "linux/amd64", actual]))[0]
            expected_image = built["images"][role]
            if (image["Id"] != expected_image.get("platform_id", expected_image["id"])
                    or "platform_id" in expected_image and actual != expected_image["id"]
                    or image["Architecture"] != "amd64" or image["Os"] != "linux"):
                raise ValueError("running image identity differs from the checked build")
        check_hospital_services(run, states, args.hospital_workflows)
        report["hospital_workflows_enabled"] = args.hospital_workflows
        if "worker ready" not in run([*compose, "logs", "--no-color", "--tail", "50", "worker"]):
            raise ValueError("worker readiness was not observed")
        checks = [json.loads(line) for line in run([*compose, "exec", "-T", "web", "node", "--input-type=module", "-e", HTTP_CHECK]).splitlines()]
        report.update(status="passed_synthetic_startup", services=[
            {key: row.get(key) for key in ("Service", "State", "Health")} for row in states], http=checks)
    except Exception as error:
        report.update(status="failed", error=str(error))
    (args.out / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Startup smoke: {args.out / 'report.json'}")
    return 0 if report["status"] == "passed_synthetic_startup" else 1


if __name__ == "__main__":
    raise SystemExit(main())
