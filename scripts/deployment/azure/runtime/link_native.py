"""Require the wheel's native core to match the authorized installer; drop its demo license."""
import hashlib
from pathlib import Path
import sys
import sysconfig


def main(version="13.0.3"):
    abi = {"13.0.3": "130", "14.0.0": "140"}[version]
    bundled = Path(sysconfig.get_paths()["purelib"]) / "gurobipy/.libs"
    native = Path("/opt/gurobi/lib") / f"libgurobi.so.{version}"
    wheel = bundled / f"libgurobi{abi}.so"
    def sha(path):
        with path.open("rb") as stream: return hashlib.file_digest(stream, "sha256").hexdigest()
    if sha(wheel) != sha(native): raise ValueError("wheel and installer native cores differ")
    wheel.unlink(); wheel.symlink_to(native)
    (bundled / "gurobi.lic").unlink(missing_ok=True)


if __name__ == "__main__": main(*sys.argv[1:])
