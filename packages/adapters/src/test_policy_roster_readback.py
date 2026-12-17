from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

try:
    from docx import Document
    from openpyxl import Workbook
except ImportError:
    Document = Workbook = None


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return vars(module)


reader = load("policy-roster-readback")
observer = load("rost-job-observer")
policy = b"#!rost v0.1\n# synthetic roster for file readback\n"
rows = [{"person": "A", "date": "2027-01-01", "shift": "D"},
        {"person": "B", "date": "2027-01-02", "shift": "N"}]

WORKBOOK_DECODER = '''
import argparse
import json
from openpyxl import load_workbook
p = argparse.ArgumentParser()
p.add_argument("--workbook", required=True)
path = p.parse_args().workbook
workbook = load_workbook(path, read_only=True, data_only=False)
assert workbook.sheetnames == [TITLE]
sheet = workbook[TITLE]
assert sheet.sheet_state == "visible"
data = list(sheet.values)
assert data[0] == ("person", "date", "shift")
assert all(len(row) == 3 for row in data)
print(json.dumps({"schema": "rost/export-workbook-readback/v1",
                  "assignments": [dict(zip(data[0], row)) for row in data[1:]], "sections": {}}))
'''

DOCUMENT_DECODER = '''
import argparse
import json
from docx import Document
p = argparse.ArgumentParser()
p.add_argument("--document", required=True)
document = Document(p.parse_args().document)
assert [p.text for p in document.paragraphs if p.text] == ["Draft roster"]
assert len(document.tables) == 1
data = [tuple(c.text for c in row.cells) for row in document.tables[0].rows]
assert data[0] == ("person", "date", "shift")
assert all(len(row) == 3 for row in data)
print(json.dumps({"schema": "rost/export-document-readback/v1",
                  "assignments": [dict(zip(data[0], row)) for row in data[1:]]}))
'''

RENDERER = '''
import argparse
import json
from pathlib import Path
from docx import Document
from openpyxl import Workbook
p = argparse.ArgumentParser()
p.add_argument("--solution", type=Path, required=True)
p.add_argument("--output", type=Path, required=True)
args = p.parse_args()
values = json.loads(args.solution.read_bytes())["assignments"]
headers = ("person", "date", "shift")
table = [headers, *(tuple(row[key] for key in headers) for row in values)]
if args.output.suffix == ".docx":
    doc = Document()
    doc.add_heading("Draft roster", 0)
    grid = doc.add_table(rows=0, cols=3)
    for row in table:
        for cell, text in zip(grid.add_row().cells, row):
            cell.text = text
    doc.save(args.output)
else:
    workbook = Workbook()
    workbook.active.title = "Assignments" if args.output.stem == "assignment_draft" else "Call list"
    for row in table:
        workbook.active.append(row)
    workbook.save(args.output)
'''


@unittest.skipUnless(Document and Workbook and os.environ.get("ROST_VERIFY_EXPORT_TEST_FILE"),
                     "Office libraries and the local Rost comparison script are required")
class NativeDraftReadbackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.reviewed = self.root / "policy.rost"
        self.reviewed.write_bytes(policy)
        self.out = "rost-reviewed-jobs/" + "b" * 64
        self.job = self.root / self.out
        self.exports = self.job / "exports"
        self.exports.mkdir(parents=True)
        self.solution = self.job / "checked/synthetic/solution.json"
        self.solution.parent.mkdir(parents=True)
        self.solution.write_text(json.dumps({"schema": "rost/result/v1", "status": "feasible",
                                             "assignments": rows}))
        self.solution_sha256 = sha256(self.solution.read_bytes()).hexdigest()
        self.intent = {
            "schema": "rost/solve-intent/v1", "created_utc": 1000, "created_monotonic": 500,
            "maximum_deadline_utc": 1900, "seconds": 900, "max_seconds": 900,
            "rost_sha256": "a" * 64, "policy_sha256": sha256(policy).hexdigest(), "threads": 0, "seed": 0,
            "policy": str(self.reviewed),
            "review_expectation": {"schema": "rost/native-reviewed-job-expectation/v1"},
            "inputs": [{"path": str(self.reviewed), "sha256": sha256(policy).hexdigest()}],
        }
        self.intent_path = self.job / "intent.json"
        self.intent_path.write_text(json.dumps(self.intent))
        self.comparison = Path(os.environ["ROST_VERIFY_EXPORT_TEST_FILE"]).read_bytes()
        self.decoders = {
            "assignment_draft": ('TITLE = "Assignments"\n' + WORKBOOK_DECODER).encode(),
            "call_list_draft": ('TITLE = "Call list"\n' + WORKBOOK_DECODER).encode(),
            "roster_document": DOCUMENT_DECODER.encode(),
        }
        self.observed = {
            "schema": "rost/solve-job/v1", "status": "completed",
            "checked_candidate": {"solution": str(self.solution), "solution_sha256": self.solution_sha256},
        }

    def draft(self, kind, values=rows, title=None):
        path = self.exports / (kind + (".docx" if kind == "roster_document" else ".xlsx"))
        headers = ("person", "date", "shift")
        if kind == "roster_document":
            doc = Document()
            doc.add_heading(title or "Draft roster", 0)
            table = doc.add_table(rows=0, cols=3)
            for row in [headers, *(tuple(item[key] for key in headers) for item in values)]:
                for cell, item in zip(table.add_row().cells, row):
                    cell.text = item
            doc.save(path)
        else:
            workbook = Workbook()
            sheet = workbook.active
            sheet.title = title or ("Assignments" if kind == "assignment_draft" else "Call list")
            sheet.append(headers)
            for row in values:
                sheet.append(tuple(row[key] for key in headers))
            workbook.save(path)
        return path

    def read(self, kind, file=None, asset=None, **changes):
        def installed(relative, limit):
            name = relative.rsplit("/", 1)[-1]
            value = self.comparison if name == "verify_export.py" else self.decoders[name[:-3]]
            self.assertLessEqual(len(value), limit)
            return value
        def status(directory):
            self.assertEqual(directory, self.job)
            return self.observed
        return reader["readback"]({
            "kind": kind, "out": self.out, "filePath": (file or self.draft(kind)).relative_to(self.root).as_posix(),
            "binding": observer["binding_for_intent"](self.intent), "reviewDigest": "c" * 64,
            "solutionSha256": self.solution_sha256, "engineSha256": "a" * 64,
            "profile": "ordinary_native", "verifierSha256": sha256(self.comparison).hexdigest(),
            "decoderFile": kind + ".py", "decoderSha256": sha256(self.decoders[kind]).hexdigest(), **changes,
        }, observer, workspace=self.root, asset=asset or installed, status=status)

    def prepare(self, kind, asset=None, status=None, **changes):
        file = self.exports / (kind + (".docx" if kind == "roster_document" else ".xlsx"))
        renderer = RENDERER.encode()
        return reader["prepare_draft"]({
            "kind": kind, "out": self.out, "filePath": file.relative_to(self.root).as_posix(),
            "binding": observer["binding_for_intent"](self.intent), "reviewDigest": "c" * 64,
            "solutionSha256": self.solution_sha256, "engineSha256": "a" * 64,
            "profile": "ordinary_native", "verifierSha256": sha256(self.comparison).hexdigest(),
            "rendererFile": kind + ".py", "rendererSha256": sha256(renderer).hexdigest(), **changes,
        }, observer, workspace=self.root, asset=asset or (
            lambda name, _: self.comparison if name.endswith("verify_export.py") else renderer
        ), status=status or (lambda _: self.observed))

    def test_installed_renderer_rebuilds_each_missing_draft_for_independent_readback(self):
        self.exports.rmdir()
        for kind in self.decoders:
            with self.subTest(kind=kind):
                prepared = self.prepare(kind)
                file = self.root / prepared["filePath"]
                before = file.read_bytes()
                self.assertEqual(prepared["schema"], "rakazo/roster-draft-prepared/v1")
                self.assertNotIn("sha256", prepared)
                self.assertEqual(self.read(kind, file)["sha256"], sha256(before).hexdigest())
                self.assertEqual(self.prepare(kind), prepared)
                self.assertEqual(file.read_bytes(), before)

    def test_never_overwrites_an_existing_draft_or_uses_changed_assets(self):
        kind = "assignment_draft"
        file = self.draft(kind, values=[rows[0], rows[0]])
        before = file.read_bytes()
        self.prepare(kind)
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.read(kind, file)
        self.assertEqual(file.read_bytes(), before)
        with self.assertRaisesRegex(ValueError, "tool changed"):
            self.prepare(kind, asset=lambda name, _: self.comparison if name.endswith("verify_export.py")
                         else RENDERER.encode() + b"\n# not reviewed")

    def test_candidate_change_after_render_leaves_no_draft(self):
        seen = 0
        def status(_):
            nonlocal seen
            seen += 1
            if seen == 2:
                self.solution.write_bytes(b"later candidate")
            return self.observed
        with self.assertRaisesRegex(ValueError, "(?i)candidate"):
            self.prepare("call_list_draft", status=status)
        self.assertEqual(list(self.exports.iterdir()), [])

    def test_refuses_a_linked_export_directory(self):
        self.exports.rmdir()
        other = self.root / "other"
        other.mkdir()
        self.exports.symlink_to(other)
        with self.assertRaises(OSError):
            self.prepare("assignment_draft")
        self.assertEqual(list(other.iterdir()), [])

    def test_reads_actual_saved_xlsx_and_word_files_through_installed_decoders(self):
        for kind in self.decoders:
            with self.subTest(kind=kind):
                file = self.draft(kind)
                receipt = self.read(kind, file)
                self.assertEqual(receipt["kind"], kind)
                self.assertEqual(receipt["solutionSha256"], self.solution_sha256)
                self.assertEqual(receipt["sha256"], sha256(file.read_bytes()).hexdigest())

    def test_wrong_visible_cells_and_duplicate_assignments_do_not_match(self):
        for kind in self.decoders:
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, "does not match"):
                self.read(kind, self.draft(kind, values=[rows[0], rows[0]]))

    def test_correct_assignment_rows_in_wrong_draft_are_not_enough(self):
        for kind, title in [("call_list_draft", "Assignments"), ("roster_document", "Wrong title")]:
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                self.read(kind, self.draft(kind, title=title))

    def test_replaced_decoder_and_changed_review_input_fail_closed(self):
        kind = "assignment_draft"
        with self.assertRaisesRegex(ValueError, "readback tool changed"):
            self.read(kind, asset=lambda name, _: self.comparison if name.endswith("verify_export.py")
                      else self.decoders[kind] + b"\n# modified")
        self.reviewed.write_bytes(policy + b"# later manager edit\n")
        with self.assertRaisesRegex(ValueError, "inputs do not match"):
            self.read(kind)

    def test_cannot_substitute_a_different_candidate_or_follow_symlinks(self):
        with self.assertRaisesRegex(ValueError, "candidate changed"):
            self.read("assignment_draft", solutionSha256="f" * 64)
        real = self.draft("assignment_draft")
        alias = self.exports / "alias.xlsx"
        alias.symlink_to(real)
        with self.assertRaises(OSError):
            self.read("assignment_draft", alias)


if __name__ == "__main__":
    unittest.main()
