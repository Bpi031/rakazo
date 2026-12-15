"""Fail if the member image contains numerical capability or a mounted license."""
import importlib.util
import json
from pathlib import Path
import shutil

def main():
    for path in ("/opt/rost", "/opt/gurobi", "/opt/rost-python", "/run/rost-license/gurobi.lic"):
        if Path(path).exists(): raise ValueError("member image contains manager-only files")
    if any(shutil.which(name) for name in ("rost", "roster-solve", "gurobi_cl")):
        raise ValueError("member image exposes a numerical command")
    if importlib.util.find_spec("gurobipy") is not None: raise ValueError("member image contains Gurobi Python")
    print(json.dumps({"status": "member_without_solver_passed", "license_used": False}))

if __name__ == "__main__": main()
