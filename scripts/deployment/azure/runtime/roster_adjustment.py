"""Prepare private native Rost candidates. Does not approve, solve or publish."""

import argparse
from datetime import date
import json
from pathlib import Path
import re


IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,79}")
MAX_FILE = 2 * 1024 * 1024
MAX_ASSIGNMENTS = 3000
MAX_CHANGES = 128


def read_bounded(path):
    with path.open("rb") as stream:
        raw = stream.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE:
        raise ValueError("Input is too large for the private adjustment helper.")
    return raw.decode("utf-8")


def assignments(rows, month, limit):
    if not isinstance(rows, list) or len(rows) > limit:
        raise ValueError("Unsupported assignment list.")
    result = set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"person", "date", "shift"}:
            raise ValueError("Expected exactly person, date and shift.")
        person, day, shift = row["person"], row["date"], row["shift"]
        if (
            not all(isinstance(s, str) for s in (person, day, shift))
            or not IDENT.fullmatch(person)
            or not IDENT.fullmatch(shift)
            or date.fromisoformat(day).isoformat() != day
            or day[:7] != month
        ):
            raise ValueError("Invalid person, date, duty or roster month.")
        item = person, day, shift
        if item in result:
            raise ValueError("Duplicate assignment.")
        result.add(item)
    return result


def adjustment(base, request):
    if not isinstance(request, dict) or set(request) != {"month", "add", "remove"}:
        raise ValueError("Use an exact month and explicit add/remove lists.")
    month = request["month"]
    if not isinstance(month, str) or not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
        raise ValueError("An explicit roster month is required.")
    if not isinstance(base, dict) or base.get("domain_delivery") is not None:
        raise ValueError("Only plain native Rost assignments are supported.")
    previous = assignments(base.get("assignments"), month, MAX_ASSIGNMENTS)
    add = assignments(request["add"], month, MAX_CHANGES)
    remove = assignments(request["remove"], month, MAX_CHANGES)
    if not previous or not (add or remove) or add & previous or not remove <= previous:
        raise ValueError("Empty or stale assignment edits. Recheck the previous roster.")
    return previous, add, remove


def candidate(previous, add, remove):
    # Never inherit solver status, objective values, gap or validity from the prior result.
    return {"assignments": [
        {"person": person, "date": day, "shift": shift}
        for person, day, shift in sorted(previous - remove | add)
    ]}


def balanced_sum(terms):
    if len(terms) == 1:
        return terms[0]
    mid = len(terms) // 2
    return f"({balanced_sum(terms[:mid])} + {balanced_sum(terms[mid:])})"


def repair_source(source, previous, add, remove):
    # Existing business objectives can share a stage with added terms. Never
    # silently blend them, or change an expert/composed source with this helper.
    sections = re.findall(r"^([\w-]+):", source, re.MULTILINE)
    if (not sections or sections[-1] != "rules" or len(set(sections)) != len(sections)
            or set(sections) - {"calendar", "shifts", "staff", "groups", "leave", "rules"}
            or "rost_adjustment_" in source):
        raise ValueError("Repair requires a plain Base source without an explicit objective.")
    rows = [
        f"    hard rost_adjustment_{index}:\n        {prefix}assigned({person}, {shift}, {day})"
        for index, (prefix, (person, day, shift)) in enumerate(
            [("", row) for row in sorted(add)] + [("not ", row) for row in sorted(remove)], 1
        )
    ]
    # |new triangle old| = |new| + |old| - 2 overlap. |old| is constant.
    fixed = {}
    for person, day, shift in sorted(previous):
        fixed.setdefault((person, shift), []).append(day)
    overlap = balanced_sum([
        f"count({{d in [{', '.join(days)}] where assigned({person}, {shift}, d)}})"
        for (person, shift), days in fixed.items()
    ])
    total = "sum(sum(count({d in days where assigned(p, s, d)}), {s in shifts}), {p in people})"
    # Explicit soft_penalties retains every original penalty tier ahead of the
    # final assignment-change objective. An objective value is not proof of a minimum.
    return (
        source.rstrip() + "\n\n" + "\n".join(rows)
        + f"\n\nobjective:\n    soft_penalties\n    minimize {total} - 2 * ({overlap})\n"
    )


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("operation", choices=["candidate", "repair-source"])
    cli.add_argument("--previous", type=Path, required=True)
    cli.add_argument("--changes", type=Path, required=True)
    cli.add_argument("--policy", type=Path)
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    base = json.loads(read_bounded(args.previous))
    request = json.loads(read_bounded(args.changes))
    change = adjustment(base, request)
    if args.operation == "candidate":
        result = json.dumps(candidate(*change), indent=2) + "\n"
    else:
        if not args.policy or args.output.suffix != ".rost":
            cli.error("repair-source requires --policy and a new .rost output.")
        result = repair_source(read_bounded(args.policy), *change)
    with args.output.open("x", encoding="utf-8") as stream:
        stream.write(result)


if __name__ == "__main__":
    main()
