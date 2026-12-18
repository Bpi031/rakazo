import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

import roster_adjustment as adjust


POLICY = """#!rost v0.1
calendar:
    start = 2027-01-30
    end = 2027-01-31
shifts:
    shift Round start=09:00 end=13:00
staff:
    person Sample_A
    person Sample_B
rules:
    hard per_weekend:
        for each p in people:
            count({d in days where assigned(p, Round, d)}) >= 1
    soft preferred priority=high weight=3:
        assigned(Sample_B, Round, 2027-01-31)
"""


def row(person, day):
    return {"person": person, "shift": "Round", "date": f"2027-01-{day}"}


BASE = {"assignments": [row("Sample_A", 31), row("Sample_B", 30)],
        "status": "feasible", "optimality_proven": True}
REMOVE = {"month": "2027-01", "remove": [row("Sample_A", 31)], "add": []}
MOVE = {"month": "2027-01", "remove": [row("Sample_A", 31)], "add": [row("Sample_A", 30)]}


class AdjustmentTest(unittest.TestCase):
    def test_candidate_contains_no_solver_status_from_previous_result(self):
        data = adjust.candidate(*adjust.adjustment(BASE, MOVE))
        self.assertEqual(data, {"assignments": [row("Sample_A", 30), row("Sample_B", 30)]})
        self.assertTrue(BASE["optimality_proven"])

    def test_rejects_unknown_scope_duplicates_stale_and_invalid_identifiers(self):
        for change in [
            dict(REMOVE, month="2027-02"),
            dict(REMOVE, remove=[row("Sample_A", 31)] * 2),
            dict(REMOVE, remove=[row("Sample_A", 30)]),
            dict(REMOVE, remove=[row("Sample_A\ninvalid", 31)]),
            dict(REMOVE, add=[row("Sample_A", 31)]),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                adjust.adjustment(BASE, change)

    def test_does_not_combine_existing_business_objectives(self):
        with self.assertRaises(ValueError):
            adjust.repair_source(
                POLICY + "\nobjective:\n    soft_penalties\n", *adjust.adjustment(BASE, MOVE)
            )

    @unittest.skipUnless(shutil.which("rost"), "local Rost CLI is not installed")
    def test_off_request_is_not_a_rule_waiver_and_repair_is_compilable(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)

            def run(*args, ok=True):
                p = subprocess.run(
                    ["rost", *map(str, args)], cwd=folder, capture_output=True, text=True, timeout=30
                )
                self.assertEqual(p.returncode == 0, ok, p.stdout + p.stderr)
                return p.stdout

            self.assertTrue(json.loads(run("doctor", "--json"))["ok"])
            original = folder / "original.rost"
            original.write_text(POLICY, encoding="utf-8")
            run("check", original)
            run("cnl", original)
            run("cnl", original, "--verify")
            draft = folder / "candidate.json"
            draft.write_text(json.dumps(adjust.candidate(*adjust.adjustment(BASE, REMOVE))))
            failed = json.loads(run("validate", original, "--solution", draft, "--json", ok=False))
            self.assertFalse(failed["ok"])
            self.assertEqual([i["rule"] for i in failed["issues"]], ["per_weekend"])
            draft = folder / "manual_move.json"
            draft.write_text(json.dumps(adjust.candidate(*adjust.adjustment(BASE, MOVE))))
            self.assertTrue(json.loads(run("validate", original, "--solution", draft, "--json"))["ok"])
            repair = folder / "repair.rost"
            repair.write_text(adjust.repair_source(POLICY, *adjust.adjustment(BASE, MOVE)))
            run("check", repair)
            run("cnl", repair)
            run("cnl", repair, "--verify")
            self.assertIn("rost_adjustment_1", repair.with_suffix(".cnl").read_text())
            self.assertEqual(original.read_text(), POLICY)
            if os.environ.get("ROST_TEST_REPAIR_SOLVE") == "1":
                # This opt-in uses one fresh, tiny synthetic attempt on the
                # operator-configured runtime. There is no alternate backend.
                output = folder / "repair_result.json"
                run("solve", repair, "--time-limit", "5", "--output", output)
                run("validate", repair, "--solution", output, "--json")
                solved = json.loads(output.read_text())
                self.assertEqual(
                    adjust.assignments(solved["assignments"], "2027-01", 4),
                    {
                        ("Sample_A", "2027-01-30", "Round"),
                        ("Sample_B", "2027-01-30", "Round"),
                        ("Sample_B", "2027-01-31", "Round"),
                    },
                )


if __name__ == "__main__":
    unittest.main()
