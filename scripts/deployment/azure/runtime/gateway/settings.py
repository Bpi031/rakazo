"""Shared bounded gateway settings read at process startup."""

import os
import re


def bounded_setting(name, default, minimum, maximum):
    value = os.environ.get(name, str(default))
    if not re.fullmatch(r"[0-9]+", value): raise ValueError("invalid inference limit")
    value = int(value)
    if not minimum <= value <= maximum: raise ValueError("inference limit out of range")
    return value


MAX_OUTPUT = bounded_setting("ROST_INFERENCE_MAX_OUTPUT_TOKENS", 8192, 16, 8192)
