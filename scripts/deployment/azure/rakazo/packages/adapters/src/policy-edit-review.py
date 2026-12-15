"""Compare saved native draft publications for a private manager workspace."""

import base64
import difflib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


EDIT_SCRIPTS = Path('/opt/rost/skills/rost/scripts')


def run(request, library, *, edit_scripts=EDIT_SCRIPTS, launch=None):
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(edit_scripts.resolve(strict=True)))
    try:
        from policy_edit_prepare import (compare_composed_publications, locate_policy_rule,
                                         prepare_edit, reviewed_native_invocation, verify_prepared_pins)
    finally:
        sys.path.pop(0)

    work = library['Workbench']()
    checked, read, sha = (library[name] for name in ('checked_path', 'read_file', 'sha'))
    workspace = checked(work.root, 'workspace', True)

    def local(name, directory=False):
        return checked(work.root, name, directory).relative_to(workspace).as_posix()

    def selection(value):
        result = {'policy': local(value['policy']), 'working_directory': local(value['workingDirectory'], True),
                  'publication': local(value['publication']), 'selections': [
                      {'kind': row['kind'], **{key: local(row[key]) for key in ('source', 'canonical', 'receipt')}}
                      for row in value['selections']]}
        if 'inputAudit' in value:
            result['input_audit'] = local(value['inputAudit'])
        return result

    def snapshot(value, evidence):
        policy, cwd = value['policy'], value['workingDirectory']
        path = checked(work.root, policy)
        directory = checked(work.root, cwd, True)
        ledger = path.with_suffix('.rost-relax.json')
        if ledger.exists() or ledger.is_symlink():
            raise ValueError('A relaxation ledger requires its separate reviewed workflow')
        source = read(path)
        ir = json.loads(work.command(['emit', str(path), '--format', 'ir'], directory))
        inputs = work.inputs(ir, directory, path)
        work.command(['check', str(path), '--json'], directory)
        source_pin, cnl_pin, manifest_pin = evidence['artifacts'][:3]
        cnl = read(checked(work.root, value['publication']), library['MAX_CNL'])
        manifest_path = checked(work.root, 'workspace/' + manifest_pin['path'])
        raw_manifest = read(manifest_path, 4 * 1024**2)
        if any(sha(raw) != pin['sha256'] for raw, pin in ((source, source_pin), (cnl, cnl_pin), (raw_manifest, manifest_pin))):
            raise ValueError('Saved and live sources or CNL do not match')
        dependencies = []
        for pin in json.loads(raw_manifest)['dependencies']:
            path = Path(pin['path'])
            if not path.is_absolute():
                path = directory / path
            relative = path.relative_to(work.root).as_posix()
            dependencies.append({'path': relative, 'sha256': pin['sha256'], 'kind': pin['kind']})
        # Preserve the existing owner-review source snapshot identity.
        return {'policy': policy, 'workingDirectory': cwd, 'sourceSha256': source_pin['sha256'],
                'compilerSha256': work.version, 'inputs': inputs,
                'dependencies': sorted(dependencies, key=lambda item: (item['path'], item['kind'])),
                'cnlSha256': cnl_pin['sha256'], 'cnlAssurance': 'structured_complete',
                'cnl': cnl.decode('utf8'), 'source': source.decode('utf8')}

    if request.get('operation') == 'edit_context':
        return locate_policy_rule(workspace, request['ruleId'], capture=selection(request['baseline']),
                                  run_checked=work.command)
    if request.get('operation') == 'compare_composed':
        return compare_composed_publications(workspace, run_checked=work.command, **{
            side: {field: local(path) for field, path in request[side].items()}
            for side in ('baseline', 'candidate')})

    candidate, baseline = request['candidate'], request.get('baseline')
    edit_request = {'candidate': selection(candidate), 'baseline': selection(baseline) if baseline else None,
                    'rule_id': request.get('ruleId'), 'run_checked': work.command}
    prepared = prepare_edit(workspace, request['mode'], **edit_request)
    after = snapshot(candidate, prepared['candidate'])
    before = snapshot(baseline, prepared['baseline']) if baseline else None
    if library['compiler_sha256'](Path(work.rost)) != work.version:
        raise ValueError('The installed Rost executable changed during policy review')
    verify_prepared_pins(workspace, prepared['candidate'], prepared['baseline'])

    def diff(key):
        return ''.join(difflib.unified_diff(before[key].splitlines(True) if before else [],
                                           after[key].splitlines(True)))

    snapshot = {'baseline': before, 'candidate': after, 'prepared': prepared,
                'sourceDiff': diff('source'), 'cnlDiff': diff('cnl')}
    snapshot_sha256 = sha(library['canonical'](snapshot))
    if request.get('operation') != 'start_edit_job':
        return {**snapshot, 'snapshotSha256': snapshot_sha256}

    if snapshot_sha256 != request['reviewedSnapshotSha256'] or work.version != request['reviewedCompilerSha256']:
        raise ValueError('The exact source, inputs or runtime changed after review')
    claim = request['claimId']
    if not isinstance(claim, str) or len(claim) != 64 or any(c not in '0123456789abcdef' for c in claim):
        raise ValueError('Expected a server-held solve claim')
    parent = workspace / 'rost-reviewed-jobs'
    parent.mkdir(mode=0o700, exist_ok=True)
    checked(work.root, 'workspace/rost-reviewed-jobs', True)
    if parent.stat().st_mode & 0o077 or parent.stat().st_uid != os.getuid():
        raise ValueError('The owned jobs directory must be private')
    owned_out = f'rost-reviewed-jobs/{claim}'
    invocation = reviewed_native_invocation(prepared, workspace, request['mode'], trusted_rost=work.rost,
        trusted_rost_sha256=work.version, authorized_seconds=request['seconds'], owned_out=owned_out,
        **edit_request)
    result = (launch or launch_native)(invocation, edit_scripts.parent)
    if (result.get('schema') != 'rost/solve-job/v1' or result.get('out') != str(workspace / owned_out)
            or result.get('status') != 'preparing' or result.get('reserved_seconds') != request['seconds']):
        raise ValueError('Owned native start could not be confirmed')
    return {'out': owned_out, 'reservedSeconds': request['seconds'], 'snapshotSha256': snapshot_sha256}


def launch_native(invocation, skill, *, runtime_python='/opt/rost-python/bin/python3'):
    # The process receives only the installed Rost runtime and its one exact
    # review binding. Python never runs or calls the numerical worker directly.
    env = {**os.environ, 'ROST_AGENT_SKILL_DIR': str(skill), 'ROST_RUNTIME_PYTHON': str(runtime_python),
           **invocation['env']}
    with tempfile.TemporaryFile() as output:
        process = subprocess.run(invocation['argv'], cwd=invocation['cwd'], env=env, stdin=subprocess.DEVNULL,
                                 stdout=output, stderr=subprocess.DEVNULL, timeout=10, check=False)
        output.seek(0)
        raw = output.read(8193)
        if process.returncode or len(raw) > 8192:
            raise ValueError('Owned native start could not be confirmed; inspect this claim before any action')
    return json.loads(raw)


if __name__ == '__main__':
    try:
        library = {'__name__': 'rost_review_library'}
        exec(compile(base64.b64decode(sys.argv[2], validate=True), 'pinned-review-library', 'exec'), library)
        result = run(json.loads(base64.b64decode(sys.argv[1], validate=True)), library)
        print(json.dumps(result, ensure_ascii=True, allow_nan=False))
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, ValueError) else 'Policy edit verification unavailable.'}))
        sys.exit(1)
