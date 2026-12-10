"""Render a private, static department report from allowlisted operator evidence."""

import argparse
import base64
from datetime import datetime, timedelta, timezone
import hashlib
from html import escape
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from release_manifest import load_signed  # noqa: E402
from release_package import distinct_object  # noqa: E402


SCHEMA = "rakazo/arcane-gateway-observation/v1"
AGE = timedelta(minutes=15)
DEPARTMENT = re.compile(r"[a-z][a-z0-9-]{1,31}")
IMAGE = re.compile(r"sha256:[a-f0-9]{64}")
COMMIT = re.compile(r"[a-f0-9]{40}")
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]{1,24})?")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
ROUTES = {"disabled": "Guarded route disabled", "isolated-pilot": "Isolated pilot",
          "new-sessions": "New sessions only"}
SCRIPT = """(() => {
  function refresh() {
    const now = Date.now();
    for (const item of document.querySelectorAll('[data-active-until]')) {
      const valid = now < Number(item.dataset.activeUntil);
      item.querySelector('[data-fresh]').hidden = !valid;
      item.querySelector('[data-expired]').hidden = valid;
    }
  }
  refresh();
  setInterval(refresh, 1000);
})();"""
STYLES = """
*{box-sizing:border-box}
body{margin:0;font:15px/1.55 system-ui,sans-serif;color:#17221f;background:#f6f8f7}
main{max-width:68rem;margin:0 auto;padding:2rem 1rem 3rem}
header{display:flex;align-items:flex-end;justify-content:space-between;gap:1rem;flex-wrap:wrap}
h1{font-size:1.65rem;margin:.15rem 0}h2{font-size:1.05rem;margin:1.4rem 0 .45rem}
p{margin:.15rem 0;color:#4b5b55}.tag{font-weight:600;color:#1c5343}
dl{margin:0;border-top:1px solid #cedbd4;background:white}
.row{display:grid;grid-template-columns:minmax(8rem,1fr) minmax(0,2.2fr);gap:.8rem;
padding:.5rem .65rem;border-bottom:1px solid #dbe4df}
dt{font-weight:600;color:#34443e}dd{margin:0;overflow-wrap:anywhere}a{color:#155b7c}
.warn{font-weight:650;color:#884122}time{font-variant-numeric:tabular-nums}
[hidden]{display:none!important}
@media(max-width:29rem){main{padding-top:1.2rem}.row{grid-template-columns:1fr;gap:.1rem}}
"""


def shape(value, fields):
    if not isinstance(value, dict) or value.keys() != set(fields.split()):
        raise ValueError("invalid observation fields")


def matches(pattern, value):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise ValueError("invalid observation identity")
    return value


def instant(value):
    return datetime.strptime(matches(TIMESTAMP, value), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def integer(value, maximum):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError("invalid timing aggregate")
    return value


def observation(document, department, now):
    shape(document, "schema department observedAt running rollout metrics rollback")
    if document["schema"] != SCHEMA or matches(DEPARTMENT, document["department"]) != department:
        raise ValueError("observation does not belong to this department")
    observed = instant(document["observedAt"])
    if observed > now:
        raise ValueError("observation date is in the future")
    running = document["running"]
    if running is not None:
        shape(running, "image expectedImage workerCommit codex healthy")
        for name in ("image", "expectedImage"):
            matches(IMAGE, running[name])
        matches(COMMIT, running["workerCommit"])
        matches(VERSION, running["codex"])
        if type(running["healthy"]) is not bool:
            raise ValueError("missing health observation")
    rollout = document["rollout"]
    shape(rollout, "legacyAvailable route candidateImage liveQualified pilotPassed approved ciRun")
    if any(type(rollout[k]) is not bool for k in ("legacyAvailable", "liveQualified", "pilotPassed", "approved")):
        raise ValueError("missing rollout gate observation")
    if not isinstance(rollout["route"], str) or rollout["route"] not in ROUTES:
        raise ValueError("invalid guarded route state")
    if rollout["candidateImage"] is not None:
        matches(IMAGE, rollout["candidateImage"])
    if rollout["ciRun"] is not None and not integer(rollout["ciRun"], 10**15):
        raise ValueError("invalid CI run number")
    metrics = document["metrics"]
    if metrics is not None:
        shape(metrics, "image from until requests nonCompletions timeouts p95Ms")
        matches(IMAGE, metrics["image"])
        start, end = instant(metrics["from"]), instant(metrics["until"])
        if not start < end <= observed or end - start > timedelta(days=1):
            raise ValueError("invalid timing observation window")
        count = integer(metrics["requests"], 4096)
        missing = integer(metrics["nonCompletions"], count)
        integer(metrics["timeouts"], missing)
        integer(metrics["p95Ms"], 86_400_000)
    rollback = document["rollback"]
    if rollback is not None:
        shape(rollback, "image verifiedAt compatible")
        matches(IMAGE, rollback["image"])
        if instant(rollback["verifiedAt"]) > observed or type(rollback["compatible"]) is not bool:
            raise ValueError("invalid rollback observation")
    return observed


def safe_file(path, limit):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("use a private, owner-readable observation file")
        value = stream.read(limit + 1)
        if len(value) > limit:
            raise ValueError("observation too large")
        return json.loads(value, object_pairs_hook=distinct_object)


def candidate_status(candidate, rollout):
    if candidate is None:
        return "No verified candidate", None
    digest = candidate["images"]["inference"].rsplit("@", 1)[1]
    if digest != rollout["candidateImage"]:
        return "Candidate digest does not match the reviewed release", None
    return "Build and signature verified", digest


def decoration(label, value):
    return f'<div class="row"><dt>{escape(label)}</dt><dd>{value}</dd></div>'


def render(document, department, *, now, candidate=None):
    matches(DEPARTMENT, department)
    observed = observation(document, department, now)
    running, rollout, metrics, rollback = (document[k] for k in ("running", "rollout", "metrics", "rollback"))
    status = ("Unavailable" if running is None else
              "Running image does not match expected release" if running["image"] != running["expectedImage"] else
              "Healthy" if running["healthy"] else "Unhealthy")
    eligibility = status == "Healthy" and rollout["legacyAvailable"] and rollback is not None and rollback["compatible"]
    build_status, candidate_image = candidate_status(candidate, rollout)
    gates = {"Live qualification": rollout["liveQualified"], "Pilot comparison": rollout["pilotPassed"],
             "Department approval": rollout["approved"]}
    promotion = ("Evidence recorded for operator review" if candidate_image and eligibility and all(gates.values())
                 else "Promotion held")
    if candidate_image is None:
        gates = dict.fromkeys(gates, False)
    metrics_match = running is not None and metrics is not None and metrics["image"] == running["image"]
    metrics_ready = metrics_match and metrics["requests"] >= 20
    script_hash = base64.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode()

    def field(label, value):
        return decoration(label, escape(str(value)))

    def guarded(label, html, expires):
        expiry = int(expires.timestamp() * 1000)
        return decoration(label, f'<span data-active-until="{expiry}"><span data-expired class="warn">Stale or unavailable'
                          f'</span><span data-fresh hidden>{html}</span></span>')

    expiry = observed + AGE
    release = f'<h2>Gateway</h2><dl>{guarded("Health", escape(status), expiry)}'
    release += field("Observed (UTC)", document["observedAt"])
    if running:
        release += field("Running image", running["image"][:19])
        release += field("Worker / Codex", running["workerCommit"][:12] + " / " + running["codex"])
    release += "</dl>"
    builds = f'<h2>Candidate</h2><dl>{field("Build", build_status)}{guarded("Rollout", escape(promotion), expiry)}'
    if candidate_image:
        builds += field("Candidate image", candidate_image[:19])
        builds += field("Rakazo commit", candidate["rakazo_commit"][:12])
        if rollout["ciRun"]:
            url = f'https://github.com/Bpi031/rakazo/actions/runs/{rollout["ciRun"]}'
            builds += decoration("CI", f'<a href="{url}" rel="noreferrer">View CI run</a>')
    for key, gate in gates.items():
        builds += guarded(key, "Recorded" if gate else "Not verified", expiry)
    builds += guarded("Guarded route", ROUTES[rollout["route"]], expiry)
    builds += guarded("Legacy route", "Available" if rollout["legacyAvailable"] else "Unavailable", expiry) + "</dl>"
    telemetry = "<h2>Request health</h2><dl>"
    if metrics_ready:
        window = f'{metrics["from"]} to {metrics["until"]}'
        values = f'{metrics["p95Ms"]} ms p95; {metrics["nonCompletions"]} non-completions; {metrics["timeouts"]} timeouts'
        telemetry += field("Window (UTC)", window)
        telemetry += guarded(f'{metrics["requests"]} requests', escape(values), min(expiry, instant(metrics["until"]) + AGE))
    else:
        telemetry += field("Timing", "Not measured")
    telemetry += "</dl>"
    recovery = "<h2>Rollback</h2><dl>"
    if rollback and rollback["compatible"]:
        recovery += field("Last verified image", rollback["image"][:19]) + field("Verified (UTC)", rollback["verifiedAt"])
        recovery += guarded("Compatibility", "Recorded", expiry)
    else:
        recovery += field("Compatibility", "Rollback not verified")
    recovery += "</dl>"
    title = f"{escape(department)} gateway release"
    return (f'<!doctype html>\n<html lang="en"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
            f'style-src \'unsafe-inline\'; script-src \'sha256-{script_hash}\'; base-uri \'none\'; form-action \'none\'">'
            f'<title>{title}</title><style>{STYLES}</style></head><body><main>'
            f'<header><div><p>Rakazo IT Operations</p><h1>{title}</h1></div><span class="tag">Read-only</span></header>'
            f'{release}{builds}{telemetry}{recovery}</main><script>{SCRIPT}</script></body></html>\n')


def publish(path, body, department):
    parent = path.parent
    if (path.name != "index.html" or parent.name != department or parent != parent.resolve(strict=True)
            or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o077):
        raise ValueError("output must be index.html in an owner-only directory named for the department")
    if path.is_symlink() or path.exists() and not path.is_file():
        raise ValueError("unsafe report destination")
    with tempfile.NamedTemporaryFile(dir=parent, prefix=".release-status-", mode="w", encoding="utf-8", delete=False) as tmp:
        staged = Path(tmp.name)
        try:
            tmp.write(body)
            tmp.close()
            os.replace(staged, path)
        finally:
            staged.unlink(missing_ok=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--department", required=True)
    cli.add_argument("--observation", type=Path, required=True)
    cli.add_argument("--candidate", type=Path)
    cli.add_argument("--public-key", type=Path)
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    if (args.candidate is None) != (args.public_key is None):
        cli.error("--candidate requires its trusted public key")
    try:
        doc = safe_file(args.observation, 16384)
        candidate = load_signed(args.candidate, args.public_key)[0] if args.candidate else None
        report = render(doc, args.department, now=datetime.now(timezone.utc), candidate=candidate)
        publish(args.output.absolute(), report, args.department)
    except (ValueError, TypeError, OSError, subprocess.SubprocessError):
        cli.exit(2, "Gateway report withheld: invalid, untrusted, or unavailable evidence.\n")


if __name__ == "__main__":
    main()
