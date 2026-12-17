"""Read the canonical calendar of the exact already-reviewed native model."""
import base64
from datetime import date
import json
import sys


def run(request, library):
    value, ir, _ = library["Workbench"]().inspect(request["policy"], request["workingDirectory"])
    pin_fields = ("sourceSha256", "compilerSha256", "inputs")
    if any(value[field] != request["expected"][field] for field in pin_fields):
        raise ValueError("Policy or inputs changed while checking the roster month")
    calendar = ir["calendar"]
    start = date.fromisoformat(calendar["start"])
    end = date.fromisoformat(calendar["end"])
    if (
        start.isoformat() != calendar["start"]
        or end.isoformat() != calendar["end"]
        or start > end
        or (start.year, start.month) != (end.year, end.month)
    ):
        raise ValueError("This reviewed roster does not have a single calendar month")
    return {"month": start.isoformat()[:7]}


if __name__ == "__main__":
    try:
        library = {"__name__": "rost_read_only"}
        exec(compile(base64.b64decode(sys.argv[2], validate=True), "review-library", "exec"), library)
        request = json.loads(base64.b64decode(sys.argv[1], validate=True))
        print(json.dumps(run(request, library), allow_nan=False))
    except (KeyError, OSError, TypeError, ValueError):
        print(json.dumps({"error": "The reviewed roster month could not be verified."}))
        sys.exit(1)
