"""Bounded process metadata only: never emit command arguments, paths or roster contents."""
import json
from pathlib import Path
import time
import psutil

def observe():
    jobs = []; known = True
    for index, process in enumerate(psutil.process_iter()):
        if index >= 4096: known = False; break
        try:
            argv = process.cmdline()
            names = {Path(item).name for item in argv[:8]}
            numerical = bool(names & {"rost", "solve_runtime.py", "roster-solve", "gurobi_cl", "rost_expert_gurobi.py"})
            if not numerical and "python" in process.name().lower():
                numerical = any("libgurobi" in Path(mapping.path).name.lower() for mapping in process.memory_maps())
            if numerical:
                jobs.append({"pid": process.pid, "kind": "numerical", "rssBytes": process.memory_info().rss,
                             "cpuSeconds": sum(process.cpu_times()[:2]), "elapsedSeconds": max(0, time.time() - process.create_time())})
        except psutil.NoSuchProcess: pass
        except (psutil.AccessDenied, OSError): known = False
    return {"jobsKnown": known, "solverJobs": jobs}

if __name__ == "__main__": print(json.dumps(observe()))
