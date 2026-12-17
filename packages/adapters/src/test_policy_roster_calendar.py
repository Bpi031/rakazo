import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("calendar_capture", Path(__file__).with_name("policy-roster-calendar.py"))
calendar_capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(calendar_capture)


class RosterCalendarTests(unittest.TestCase):
    def capture(self, start, end, **changed):
        expected = {"sourceSha256": "a" * 64, "compilerSha256": "b" * 64, "inputs": []}

        def inspect(policy, cwd):
            self.assertEqual((policy, cwd), ("workspace/fixture.rost", "workspace"))
            return {**expected, **changed}, {"calendar": {"start": start, "end": end}}, b""

        class Workbench:
            pass

        workbench = Workbench()
        workbench.inspect = inspect
        return calendar_capture.run(
            {"policy": "workspace/fixture.rost", "workingDirectory": "workspace", "expected": expected},
            {"Workbench": lambda: workbench},
        )

    def test_month_comes_from_the_native_calendar_not_the_filename(self):
        self.assertEqual(self.capture("2027-01-01", "2027-01-31"), {"month": "2027-01"})

    def test_refuses_a_changed_policy_compiler_or_input(self):
        for changed in ({"sourceSha256": "c" * 64}, {"compilerSha256": "a" * 64},
                        {"inputs": [{"path": "fixture.csv", "sha256": "e" * 64}]}):
            with self.subTest(changed=changed), self.assertRaisesRegex(ValueError, "changed"):
                self.capture("2027-01-01", "2027-01-31", **changed)

    def test_rejects_ambiguous_and_malformed_dates(self):
        for start, end in (("2026-12-30", "2027-01-02"), ("2027-01-31", "2027-01-01"),
                           ("2027-02-01", "2027-02-29"), ("20270101", "20270131")):
            with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                self.capture(start, end)

    @unittest.skipUnless(os.environ.get("ROST_PRIORITY_TEST_BIN"), "set ROST_PRIORITY_TEST_BIN for a native IR check")
    def test_compiled_native_calendar_is_used_without_solving(self):
        spec = importlib.util.spec_from_file_location("review_library", Path(__file__).with_name("policy-priority-helper.py"))
        review = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(review)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "workspace").mkdir()
            policy = "workspace/not-a-month.rost"
            (root / policy).write_text(
                "#!rost v0.1\ncalendar:\n    start = 2027-01-01\n    end = 2027-01-31\n"
                "shifts:\n    shift D start=08:00 end=16:00\nstaff:\n    person P tags worker\n"
                "rules:\n    hard coverage:\n        count({p in people where assigned(p, D, 2027-01-01)}) >= 1\n"
            )
            tool = review.Workbench(root, os.environ["ROST_PRIORITY_TEST_BIN"])
            initial, _, _ = tool.inspect(policy, "workspace")
            got = calendar_capture.run(
                {"policy": policy, "workingDirectory": "workspace", "expected": initial},
                {"Workbench": lambda: tool},
            )
            self.assertEqual(got, {"month": "2027-01"})
