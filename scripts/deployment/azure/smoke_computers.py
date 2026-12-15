"""Offline non-root read-only-root desktop/process smoke for both checked image roles."""
import argparse
import json
from pathlib import Path
import subprocess
import time
import uuid

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-report", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    built = json.loads(args.build_report.read_text())
    if built.get("status") != "built_unlicensed_smoke_passed": raise ValueError("checked image build required")
    args.out.mkdir(mode=0o700, exist_ok=False)
    report = {"status": "running", "roles": {}, "license_used": False, "live_model_used": False}
    def run(*command): return subprocess.check_output(command, text=True, stderr=subprocess.STDOUT, timeout=30)
    try:
        for name in ("member", "computer"):
            role = "manager" if name == "computer" else "member"
            image = built["images"][name]
            inspected = json.loads(run("docker", "image", "inspect", "--platform", "linux/amd64", image["tag"]))[0]
            if inspected["Id"] != image["id"]: raise ValueError("image identity drift")
            container = "rost-desktop-smoke-" + uuid.uuid4().hex[:12]
            try:
                run("docker", "run", "-d", "--name", container, "--platform", "linux/amd64", "--network", "none",
                    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--memory", "1g",
                    "--pids-limit", "256", "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777",
                    "--tmpfs", "/var/tmp:rw,nosuid,nodev,size=64m,mode=1777",
                    "--tmpfs", "/home/rakazo:rw,nosuid,nodev,size=128m,uid=1000,gid=1000,mode=750", image["tag"])
                ready = False
                for _ in range(40):
                    result = subprocess.run(["docker", "exec", container, "xdpyinfo", "-display", ":1"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                    if result.returncode == 0: ready = True; break
                    time.sleep(.5)
                if not ready: raise ValueError("desktop readiness deadline")
                process = json.loads(run("docker", "exec", "-u", "0:0", container, "/opt/office-python/bin/python3", "-B", "-I", "/opt/team/runtime/process_probe.py"))
                if process.get("jobsKnown") is not True or process.get("solverJobs") != []: raise ValueError("independent process readback unavailable")
                if role == "member":
                    run("docker", "exec", container, "/opt/office-python/bin/python3", "-B", "-I", "/opt/team/runtime/member_smoke.py")
                report["roles"][role] = {"desktop_ready": True, "readonly_root": True, "network": "none", "jobs_known": True, "image_id": image["id"]}
            finally:
                subprocess.run(["docker", "rm", "-fv", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
        report["status"] = "passed"
    except BaseException as error:
        report.update(status="failed", error_type=type(error).__name__)
        raise
    finally:
        (args.out / "report.json").write_text(json.dumps(report, indent=2) + "\n")

if __name__ == "__main__": main()
