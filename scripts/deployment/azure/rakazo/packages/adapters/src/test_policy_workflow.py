import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

HERE = Path(__file__).parent


def module(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


workflow = module('policy_workflow', 'policy-workflow.py')
base = module('priority_base', 'policy-priority-helper.py')


class PolicyWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'workspace').mkdir()
        for name, text in [('old.rost', 'hard original'), ('new.rost', 'hard corrected'), ('staff.json', '[]')]:
            (self.root / 'workspace' / name).write_text(text)
        owner = self

        class FakeWorkbench:
            root = owner.root
            version = 'a' * 64

            def inspect(self, policy, cwd):
                raw = base.read_file(base.checked_path(self.root, policy))
                return {'inputs': []}, {}, raw

            def inputs(self, *args):
                return []

            def command(self, args, cwd):
                owner.commands.append(args)
                output = Path(args[args.index('--output') + 1])
                if '--verify' not in args:
                    output.write_text('Reviewed ' + Path(args[1]).read_text())
                    dependency = self.root / 'workspace/staff.json'
                    manifest = {'schema': 'rost/cnl-integrity-manifest/v2-structured', 'translation_complete': True,
                        'source': {'sha256': base.sha(Path(args[1]).read_bytes())}, 'cnl': {'sha256': base.sha(output.read_bytes())}, 'dependencies': [
                        {'path': str(dependency), 'kind': 'staff', 'sha256': base.sha(dependency.read_bytes())}]}
                    Path(str(output) + '.manifest.json').write_text(json.dumps(manifest))
                return b''

        self.commands = []
        self.library = vars(base).copy()
        self.library['Workbench'] = FakeWorkbench
        self.request = {'operation': 'capture', 'baseline': 'workspace/old.rost', 'baselineWorkingDirectory': 'workspace',
                        'policy': 'workspace/new.rost', 'workingDirectory': 'workspace'}

    def test_review_captures_exact_source_cnl_and_dependency_hashes_without_solver(self):
        before = {p.name: p.read_bytes() for p in (self.root / 'workspace').iterdir()}
        result = workflow.run(self.request, self.library)
        self.assertIn('+hard corrected', result['sourceDiff'])
        self.assertEqual(result['candidate']['dependencies'][0]['sha256'], hashlib.sha256(b'[]').hexdigest())
        self.assertTrue(all(c[0] == 'cnl' for c in self.commands))
        self.assertEqual(before, {p.name: p.read_bytes() for p in (self.root / 'workspace').iterdir()})

    def test_forbids_same_file_and_outside_paths(self):
        with self.assertRaises(ValueError):
            workflow.run({**self.request, 'policy': 'workspace/old.rost'}, self.library)
        with self.assertRaises(ValueError):
            workflow.run({**self.request, 'policy': '../outside'}, self.library)

    def test_symlink_policy_is_not_reviewable(self):
        (self.root / 'workspace/link.rost').symlink_to(self.root / 'workspace/new.rost')
        with self.assertRaises(ValueError):
            workflow.run({**self.request, 'policy': 'workspace/link.rost'}, self.library)

    def test_diagnosis_requires_finite_explicit_allowance_before_process(self):
        for seconds in [0, -1, 301, 1.5, True, float('inf')]:
            with self.assertRaises(ValueError):
                workflow.run({'operation': 'diagnose', 'seconds': seconds}, self.library)
        self.assertEqual(self.commands, [])

    def test_unknown_incomplete_or_unbound_manifest_is_rejected(self):
        command = self.library['Workbench'].command
        for replacement in [{'schema': 'unknown'}, {'translation_complete': False}, {'source': {'sha256': '0' * 64}}]:
            def modified(work, args, cwd):
                result = command(work, args, cwd)
                file = Path(args[args.index('--output') + 1] + '.manifest.json')
                value = json.loads(file.read_text())
                file.write_text(json.dumps({**value, **replacement}))
                return result
            self.library['Workbench'].command = modified
            with self.assertRaises(ValueError):
                workflow.run(self.request, self.library)
        self.library['Workbench'].command = command


@unittest.skipUnless(os.environ.get('ROST_PRIORITY_TEST_BIN') or Path('/opt/rost/bin/rost').exists(), 'installed compiler required')
class InstalledCompilerTests(unittest.TestCase):
    def test_edit_reviews_use_the_same_source_snapshot_and_refuse_replaced_selected_input(self):
        edit_review = module('edit_review', 'policy-edit-review.py')
        fixtures = module('priority_fixtures', 'test_policy_priority_helper.py')
        scripts = Path(os.environ.get('ROST_POLICY_EDIT_TEST_SCRIPTS', str(edit_review.EDIT_SCRIPTS)))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            workspace = root / 'workspace'
            workspace.mkdir()
            work = base.Workbench(root, os.environ.get('ROST_PRIORITY_TEST_BIN', '/opt/rost/bin/rost'))
            library = {**vars(base), 'Workbench': lambda: work}

            def fixture(folder, day, tier='normal'):
                case = workspace / folder
                case.mkdir()
                policy = fixtures.SOURCE.replace('calendar:', 'import "leave-data.json" as leave_data\ncalendar:')
                (case / 'policy.rost').write_text(policy.replace('priority=normal:', f'priority={tier}:'))
                raw = f'Person,Date\nA,{day}\n'.encode()
                (case / 'leave.csv').write_bytes(raw)
                facts = {'schema': 'rost/leave/v1', 'entries': [{'person_id': 'A', 'start': day, 'end': day}]}
                encoded = json.dumps(facts, sort_keys=True, separators=(',', ':')).encode()
                (case / 'leave-data.json').write_bytes(encoded)
                (case / 'receipt.json').write_text(json.dumps({'schema': 'rost/ingestion-receipt/v1', 'kind': 'leave',
                    'ok': True, 'rows_rejected': 0, 'source_sha256': base.sha(raw), 'canonical_sha256': base.sha(encoded),
                    'mapping': {'person_id': 'Person', 'start': 'Date', 'end': 'Date'}}))
                work.command(['cnl', str(case / 'policy.rost'), '--output', str(case / 'policy.cnl')], case)
                prefix = f'workspace/{folder}'
                return {'policy': prefix + '/policy.rost', 'publication': prefix + '/policy.cnl', 'workingDirectory': prefix,
                        'selections': [{'kind': 'leave', 'source': prefix + '/leave.csv',
                                        'canonical': prefix + '/leave-data.json', 'receipt': prefix + '/receipt.json'}]}

            old = fixture('baseline', '2026-10-01')
            rule = fixture('rule', '2026-10-01', 'high')
            facts = fixture('facts', '2026-10-02')
            context = edit_review.run({'operation': 'edit_context', 'baseline': old, 'ruleId': 'fairness'},
                                      library, edit_scripts=scripts)
            self.assertEqual(context['status'], 'located')
            self.assertEqual(context['rule']['id'], 'rule:fairness')
            self.assertEqual([row['id'] for row in context['related_rules']['entries']],
                             ['rule:balance', 'rule:coverage'])
            # An existing source approval can be used as the baseline for the new edit path.
            legacy = workflow.run({'operation': 'capture', 'baseline': facts['policy'], 'baselineWorkingDirectory': facts['workingDirectory'],
                                   'policy': old['policy'], 'workingDirectory': old['workingDirectory']}, library)
            for mode, candidate, extra, status in (
                ('new_policy', old, {}, 'full_review_required'),
                ('named_rule_change', rule, {'baseline': old, 'ruleId': 'fairness'}, 'delta_review_required'),
                ('facts_only', facts, {'baseline': old}, 'no_rule_drift'),
                ('facts_only', rule, {'baseline': old}, 'review_required'),
            ):
                with self.subTest(mode=mode, status=status):
                    snapshot = edit_review.run({'mode': mode, 'candidate': candidate, **extra}, library, edit_scripts=scripts)
                    self.assertEqual(snapshot[("candidate" if not extra else "baseline")], legacy['candidate'])
                    self.assertEqual(snapshot['prepared']['delta']['status'], status)
                    self.assertFalse(snapshot['prepared']['delta']['approval_granted'])
            (workspace / 'facts/leave.csv').write_text('Not the selected input\n')
            with self.assertRaisesRegex(ValueError, 'do not match'):
                edit_review.run({'mode': 'facts_only', 'candidate': facts, 'baseline': old}, library, edit_scripts=scripts)

            calls = []
            request = {'mode': 'new_policy', 'candidate': old}
            snapshot = edit_review.run(request, library, edit_scripts=scripts)
            job_request = {**request, 'operation': 'start_edit_job', 'claimId': 'd' * 64, 'seconds': 20,
                           'reviewedSnapshotSha256': snapshot['snapshotSha256'], 'reviewedCompilerSha256': work.version}

            def launch(invocation, _skill):
                calls.append(invocation)
                out = invocation['argv'][invocation['argv'].index('--out') + 1]
                return {'schema': 'rost/solve-job/v1', 'out': out, 'status': 'preparing', 'reserved_seconds': 20}

            with self.assertRaisesRegex(ValueError, 'changed after review'):
                edit_review.run({**job_request, 'reviewedSnapshotSha256': 'f' * 64}, library, edit_scripts=scripts, launch=launch)
            self.assertEqual(calls, [])
            response = edit_review.run(job_request, library, edit_scripts=scripts, launch=launch)
            self.assertEqual(response['out'], 'rost-reviewed-jobs/' + 'd' * 64)
            self.assertEqual(response['reservedSeconds'], 20)
            self.assertEqual(len(calls), 1)
            expectation = json.loads(calls[0]['env']['ROST_INTERNAL_NATIVE_REVIEW_EXPECTATION'])
            self.assertEqual(expectation['world_sha256'], snapshot['prepared']['candidate']['world_sha256'])

    def test_real_cnl_manifest_capture_without_solve(self):
        fixtures = module('priority_fixtures', 'test_policy_priority_helper.py')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            work = root / 'workspace'
            work.mkdir()
            (work / 'old.rost').write_text(fixtures.SOURCE)
            (work / 'new.rost').write_text(fixtures.SOURCE.replace('}) >= 1', '}) >= 2', 1))
            binary = os.environ.get('ROST_PRIORITY_TEST_BIN', '/opt/rost/bin/rost')
            library = vars(base).copy()
            library['Workbench'] = lambda: base.Workbench(root, binary)
            request = {'operation': 'capture', 'baseline': 'workspace/old.rost', 'baselineWorkingDirectory': 'workspace',
                       'policy': 'workspace/new.rost', 'workingDirectory': 'workspace'}
            before = {p.name: p.read_bytes() for p in work.iterdir()}
            first = workflow.run(request, library)
            self.assertEqual(first, workflow.run(request, library))
            self.assertIn('>= 2', first['sourceDiff'])
            self.assertNotEqual(first['candidate']['cnlSha256'], first['baseline']['cnlSha256'])
            self.assertEqual(before, {p.name: p.read_bytes() for p in work.iterdir()})


if __name__ == '__main__':
    unittest.main()
