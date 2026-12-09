"""Conservative liveness observation for idle suspension, never solver evidence."""
from __future__ import annotations

from pathlib import PurePath
import psutil


def observe(processes):
    unknown = False
    for process in processes:
        try:
            arguments = process.cmdline()
            if any(PurePath(arg).name in {"solve_runtime.py", "gurobi_runtime.py", "gurobi_solve.py"}
                   for arg in arguments):
                return "active"
        except psutil.NoSuchProcess:
            continue
        except (psutil.AccessDenied, OSError):
            unknown = True
    return "unknown" if unknown else "idle"


if __name__ == "__main__":
    try: print(observe(psutil.process_iter()))
    except Exception: print("unknown")
