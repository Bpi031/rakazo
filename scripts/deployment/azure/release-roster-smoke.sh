#!/bin/sh
set -eu
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
cd "$directory"
cp "$ROST_AGENT_SKILL_DIR/templates/start_here_feasible.rost" policy.rost
rost doctor --json > doctor.json
python3 - "$1" <<'PY'
import hashlib
import json
from pathlib import Path
import sys

with open('doctor.json') as stream:
    doc = json.load(stream)
if (doc.get('schema') != 'rost/doctor/v1' or doc.get('ok') is not True
        or doc.get('readiness', {}).get('agent_skill') is not True
        or doc.get('rost', {}).get('version') != sys.argv[1]):
    raise SystemExit('Supplied Rost tools or installed skill are not ready')
with open('/opt/rost/package/BUILD_PROVENANCE.json') as stream:
    provenance = json.load(stream)
loaded = Path(doc['rost']['current_exe']).resolve(strict=True)
for name, expected in provenance['binaries'].items():
    # Sealed bundles spawn the actual GNU executables from a single private directory.
    # Direct bundles use this same layout beside the executing binary.
    payload = loaded.with_name(name)
    with payload.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
            raise SystemExit('Running Rost payload does not match the supplied provenance')
PY
rost check policy.rost
rost cnl policy.rost
rost cnl policy.rost --verify
rost solve policy.rost --time-limit 20 --output solution.json
test -s solution.json
rost validate policy.rost --solution solution.json --json > validation.json
python3 - <<'PY'
import json

with open('validation.json') as stream:
    doc = json.load(stream)
if doc.get('schema') != 'rost/validation/v1' or doc.get('status') != 'valid':
    raise SystemExit('Independent validation did not accept the native smoke solution')
PY
