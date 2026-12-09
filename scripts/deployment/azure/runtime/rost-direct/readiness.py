"""Return only the decision fields for a managed roster turn."""
import json
import subprocess
import tempfile


MAX_BYTES = 4 * 1024 * 1024
ROST = "/opt/rost/bin/rost"


def summarize(report):
    if not isinstance(report, dict) or report.get("schema") != "rost/doctor/v1":
        raise ValueError("unsupported readiness report")
    checks = report.get("readiness")
    if not isinstance(checks, dict):
        raise ValueError("incomplete readiness report")
    tools = checks.get("required_tools") is True
    skill = checks.get("agent_skill") is True
    ready = report.get("status") == "ready" and report.get("ok") is True and tools and skill
    return {
        "status": "ready" if ready else "runtime_not_ready",
        "required_tools_ready": tools,
        "installed_bundle_current": skill,
    }


def main():
    try:
        with tempfile.TemporaryFile() as output:
            proc = subprocess.run([ROST, "doctor", "--json"], stdin=subprocess.DEVNULL,
                                  stdout=output, stderr=subprocess.DEVNULL, timeout=30)
            output.seek(0)
            raw = output.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ValueError("readiness report exceeded allowance")
        result = summarize(json.loads(raw))
        if proc.returncode:
            result["status"] = "runtime_not_ready"
    except (OSError, ValueError, RecursionError, subprocess.TimeoutExpired):
        result = {"status": "readiness_unavailable"}
    if result["status"] != "ready":
        result["action"] = "Stop this attempt and report a Rost runtime issue to the operator."
    print(json.dumps(result))
    return 0 if result["status"] == "ready" else 1


if __name__ == "__main__":
    raise SystemExit(main())
