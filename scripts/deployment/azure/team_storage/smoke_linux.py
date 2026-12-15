"""Root-only isolated XFS loopback oracle; never touches an existing block device."""
import errno
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent

def run(*argv):
    result = subprocess.run(argv, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
    if result.returncode:
        print(result.stdout, flush=True)
        result.check_returncode()
    return result.stdout

def main():
    if os.geteuid() != 0: raise ValueError("isolated Linux root required")
    with tempfile.TemporaryDirectory(prefix="rost-quota-smoke-") as directory:
        root = Path(directory); root.chmod(0o755)
        kernel = root / "quota-kernel"
        run("cc", "-O2", "-Wall", "-Wextra", "-Werror", str(HERE / "quota_kernel.c"), "-o", str(kernel))
        image = root / "test.xfs"; image.touch(); os.truncate(image, 512 * 1024**2)
        run("mkfs.xfs", "-f", str(image))
        mount = root / "data"; mount.mkdir()
        run("mount", "-o", "loop,prjquota", str(image), str(mount))
        try:
            spec = importlib.util.spec_from_file_location("broker", HERE / "broker.py")
            module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
            broker = module.Broker(mount, root / "control", kernel)
            member = "a" * 64; other = "b" * 64; cap = 8 * 1024**2
            for home in ("one", "two"):
                result = broker.dispatch({"operation": "ensure", "member": member, "home": home, "bytes": cap})
                assert result["enforced"] and result["limitBytes"] == cap
            broker.dispatch({"operation": "ensure", "member": other, "home": "other", "bytes": cap})
            homes = mount / "members" / member / "homes"
            child = r'''
import errno, os, sys
os.setgid(1000); os.setuid(1000)
data = b"x" * 65536
count = 0
try:
    with open(sys.argv[1], "wb", buffering=0) as stream:
        for _ in range(256): stream.write(data); count += len(data)
except OSError as error:
    if error.errno not in (errno.EDQUOT, errno.ENOSPC): raise
    assert 0 < count < 16 * 1024**2
else: raise AssertionError("kernel did not stop non-root writer")
try:
    with open(sys.argv[2], "wb", buffering=0) as stream: stream.write(data)
except OSError as error:
    assert error.errno in (errno.EDQUOT, errno.ENOSPC)
else: raise AssertionError("second home escaped shared quota")
with open(sys.argv[3], "wb") as stream: stream.write(data)
os.unlink(sys.argv[1])
with open(sys.argv[2], "wb") as stream: stream.write(data)
'''
            run("python3", "-I", "-c", child, str(homes / "one/fill"), str(homes / "two/fill"),
                str(mount / "members" / other / "homes/other/fill"))
            for value in (0, -1, True, 1025, 1_000_000_000_001):
                try: broker.dispatch({"operation": "limit", "member": member, "bytes": value, "expectedBytes": cap})
                except ValueError: pass
                else: raise AssertionError("invalid quota admitted")
            try: broker.dispatch({"operation": "ensure", "member": other, "home": "one", "bytes": cap})
            except ValueError: pass
            else: raise AssertionError("cross-member mapping admitted")
            print(json.dumps({"status": "passed", "native_kernel": True, "nonroot_quota_denial": True,
                "shared_home_limit": True, "other_member_isolated": True, "deletion_releases_capacity": True}))
        finally:
            run("umount", str(mount))

if __name__ == "__main__": main()
