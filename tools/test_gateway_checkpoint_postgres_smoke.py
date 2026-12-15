"""Verify the local checkpoint runner cannot report skipped tests as evidence."""

from copy import deepcopy
from pathlib import Path
import tempfile
import unittest

import gateway_checkpoint_postgres_smoke as smoke


class CheckpointPostgresSmokeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.report = {"success": True, "testResults": [
            {"name": str(self.root / file), "status": "passed", "assertionResults": [
                {"title": title, "status": "passed"}
                for title, count in smoke.REQUIRED_CASES.get(file, {"other case": 1}).items()
                for _ in range(count)
            ]} for file in smoke.SUITES
        ]}

    def test_optional_cases_can_skip_but_native_restore_must_run_for_both_scopes(self):
        workspace = self.report["testResults"][-1]["assertionResults"]
        workspace.append({"title": "optional benchmark", "status": "pending"})
        result = smoke.suite_results(self.report, self.root)
        self.assertEqual(result[smoke.SUITES[-1]], {"passed": 7, "skipped": 1})
        case = next(item for item in workspace if item["title"].startswith("rebuilds the native conversation"))
        case["status"] = "pending"
        with self.assertRaisesRegex(ValueError, "missing a required checkpoint regression"):
            smoke.suite_results(self.report, self.root)

    def test_missing_duplicate_and_skipped_suites_are_rejected(self):
        for mode in ("missing", "duplicate", "skipped"):
            with self.subTest(mode=mode), self.assertRaises(ValueError):
                report = deepcopy(self.report)
                cases = report["testResults"]
                if mode == "missing":
                    cases.pop(1)
                elif mode == "duplicate":
                    cases.append(cases[0])
                else:
                    cases[1]["assertionResults"][0]["status"] = "pending"
                smoke.suite_results(report, self.root)

    def test_isolated_checkout_with_a_dotenv_file_is_rejected_before_any_tool(self):
        (self.root / ".env").touch()
        with self.assertRaisesRegex(ValueError, "isolated Rakazo checkout"):
            smoke.prepare_paths(self.root, self.root)


if __name__ == "__main__":
    unittest.main()
