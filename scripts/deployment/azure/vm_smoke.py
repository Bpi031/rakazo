"""Explicit licensed AMD64 container checks, without LLM calls or deployment promotion."""
import argparse
import json
from pathlib import Path
import subprocess
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--license", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--solver-image", default="rost-gurobi:0.1.7-dev.2-team1")
    parser.add_argument("--manager-image", default="rost-rakazo-codex:0.1.7-dev.2-team1")
    args = parser.parse_args()
    license_path = args.license.resolve(strict=True)
    if args.out.exists(): raise ValueError("use new evidence directory")
    args.out.mkdir(mode=0o700, parents=True)
    result = {"status": "running", "release_qualified": False, "live_llm_used": False, "checks": []}
    try:
        for name, image in (("solver", args.solver_image), ("computer", args.manager_image)):
            command = ["docker", "run", "--rm", "--platform", "linux/amd64", "--network", "none",
                "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "256",
                "--memory", "2g", "--mount", f"type=bind,src={license_path},dst=/run/rost-license/gurobi.lic,readonly",
                "--entrypoint", "/opt/rost-python/bin/python3", image, "-B", "-I", "/opt/rost/deploy/container_check.py", "--smoke"]
            started = time.monotonic()
            with (args.out / f"{name}.log").open("wb") as log:
                run = subprocess.run(command, stdout=log, stderr=log, timeout=180)
            result["checks"].append({"name": name, "returncode": run.returncode, "wall_s": time.monotonic() - started})
            if run.returncode: raise RuntimeError("licensed image smoke failed; inspect private logs")
        result["status"] = "licensed_synthetic_smoke_passed"
    except BaseException as error:
        result.update(status="failed", error_type=type(error).__name__)
        raise
    finally:
        (args.out / "report.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__": main()
