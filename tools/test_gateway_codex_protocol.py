"""Upgrade checks must distinguish protocol drift from formatting changes."""
import json
from pathlib import Path
import shutil
import tempfile
import unittest

from tools import check_codex_protocol as protocol
from scripts.deployment.azure.runtime.codex_session import CODEX_VERSION


class ManagedProtocolTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.generated = self.root / "generated"
        shutil.copytree(protocol.BASE, self.generated)
        (self.generated / "manifest.json").unlink()
        self.version = f"codex-cli {CODEX_VERSION}"
        self.steer = self.generated / "v2/TurnSteerParams.json"

    def test_equivalent_generated_json_is_accepted(self):
        self.steer.write_text(json.dumps(json.loads(self.steer.read_bytes()), sort_keys=True))
        self.assertEqual(protocol.compare(self.generated, self.version), [])

    def test_drift_names_field_and_proposes_separate_files(self):
        changed = json.loads(self.steer.read_bytes())
        del changed["properties"]["expectedTurnId"]
        self.steer.write_text(json.dumps(changed))
        candidate = self.root / "review"
        problems = protocol.compare(self.generated, "codex-cli 0.0.1", candidate=candidate)
        self.assertEqual(len(problems), 2)
        self.assertIn("CLI mismatch", problems[0])
        self.assertIn("$.properties.expectedTurnId", problems[1])
        self.assertEqual(protocol.compare(self.generated, "codex-cli 0.0.1", baseline=candidate), [])
        with self.assertRaises(FileExistsError):
            protocol.compare(self.generated, self.version, candidate=candidate)

    def test_missing_schema_cannot_produce_complete_proposal(self):
        self.steer.unlink()
        candidate = self.root / "review"
        problems = protocol.compare(self.generated, self.version, candidate=candidate)
        self.assertEqual(problems, ["v2/TurnSteerParams.json: missing from generated protocol"])
        self.assertFalse((candidate / "manifest.json").exists())

    def test_reviewed_set_and_checksums_cannot_silently_shrink(self):
        reviewed = self.root / "reviewed"
        shutil.copytree(protocol.BASE, reviewed)
        manifest = reviewed / "manifest.json"
        record = json.loads(manifest.read_bytes())
        del record["files"]["v2/TurnCompletedNotification.json"]
        manifest.write_text(json.dumps(record))
        problems = protocol.compare(self.generated, self.version, baseline=reviewed)
        self.assertEqual(len(problems), 2)
        self.assertIn("exact managed schema set", problems[0])
        self.assertIn("TurnCompletedNotification.json: invalid baseline checksum", problems[1])
