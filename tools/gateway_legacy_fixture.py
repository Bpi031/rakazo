"""Load the reviewed pre-rewrite gateway only for offline compatibility tests."""

import hashlib
from pathlib import Path


# Copied from Rost's former deployment tree at this exact commit.
LEGACY = "13f35b975212d02addf42c2ebb5067107dc6ad47"
LEGACY_SHA256 = "393018df829036e66354064fa0c63b590084b970ecf3afef23ee81626c6de92a"


def read_legacy_source():
    data = (Path(__file__).resolve().parent / "fixtures/gateway/legacy_inference_gateway.py").read_bytes()
    if hashlib.sha256(data).hexdigest() != LEGACY_SHA256:
        raise ValueError("the pinned legacy gateway fixture changed")
    return data
