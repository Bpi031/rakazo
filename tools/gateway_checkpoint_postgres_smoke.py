"""Run Rakazo's checkpoint or recovery-delivery smoke in a fresh local PostgreSQL cluster."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
from urllib.parse import urlencode
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from gateway_owned_recovery_smoke import delivery_envelope
finally:
    sys.path.pop(0)


SUITES = (
    "packages/db/src/checkpoint-migration.postgres.test.ts",
    "packages/db/src/checkpoint-retention.postgres.test.ts",
    "packages/adapters/src/checkpoint-service.postgres.test.ts",
    "packages/adapters/src/checkpoint-workspace.postgres.test.ts",
)
REQUIRED_CASES = {
    SUITES[0]: {"backfills an initial branch without changing sequences or deleting legacy data": 1},
    SUITES[2]: {"restores immutable reply blocks and remaps their references to the cloned prefix": 1,
                "rejects a late answer and a late workbook from the restored-away run": 1},
    SUITES[3]: {"restores only the owning Team Bot directory and leaves shared and peer files unchanged": 1,
                "restores Git history, staged edits and workbook bytes without checkpointing Git locks": 2,
                "rebuilds the native conversation after rollback and an intervening Claude turn": 2,
                "fences an in-flight completion and workbook across an interrupted file restore": 2},
}
PORT = 5432  # Private per-run socket directory. PostgreSQL never binds a TCP port.
CREATE_DATABASE = """
import pg from 'pg';
import { setTimeout } from 'node:timers/promises';
const deadline = Date.now() + 15000;
let client;
for (;;) {
  client = new pg.Client({ connectionString: process.env.FIXTURE_ADMIN_URL, connectionTimeoutMillis: 1000 });
  try { await client.connect(); break; } catch (error) {
    await client.end();
    if (Date.now() >= deadline || !['ENOENT', 'ECONNREFUSED', '57P03'].includes(error.code)) throw error;
    await setTimeout(100);
  }
}
try {
  const { rows: [identity] } = await client.query(`SELECT
    current_setting('data_directory') AS data,
    current_setting('listen_addresses') AS listen,
    current_setting('unix_socket_directories') AS socket,
    version() AS version`);
  if (identity.data !== process.env.FIXTURE_DATA || identity.listen !== '' ||
      identity.socket !== process.env.FIXTURE_SOCKET) throw new Error('Unexpected fixture database identity');
  const database = process.env.FIXTURE_DATABASE;
  if (!/^rakazo_checkpoint_[a-f0-9]{32}$/.test(database)) throw new Error('Invalid fixture database name');
  await client.query(`CREATE DATABASE "${database}"`);
  console.log(JSON.stringify({ version: identity.version }));
} finally { await client.end(); }
"""


def command(args, *, env, cwd, timeout, input_text=None):
    source = {"stdin": subprocess.DEVNULL} if input_text is None else {"input": input_text}
    result = subprocess.run([str(part) for part in args], env=env, cwd=cwd, **source,
                            capture_output=True, text=True, timeout=timeout, check=False)
    if result.returncode:
        detail = (result.stdout + result.stderr).strip()[-6000:]
        raise ValueError(f"{Path(args[0]).name} failed ({result.returncode}): {detail}")
    return result.stdout


def prepare_paths(checkout, pg_bin):
    checkout, pg_bin = Path(checkout).resolve(strict=True), Path(pg_bin).resolve(strict=True)
    if any(env_file.exists() or env_file.is_symlink() for env_file in
           (checkout / ".env", checkout / "packages/db/.env")):
        raise ValueError("use an isolated Rakazo checkout without an .env file")
    prisma = checkout / "packages/db/node_modules/.bin/prisma"
    vitest = checkout / "node_modules/.bin/vitest"
    pg = {name: pg_bin / name for name in ("initdb", "postgres")}
    if any(not path.is_file() or not os.access(path, os.X_OK) for path in (prisma, vitest, *pg.values())):
        raise ValueError("the checkout needs installed Prisma and Vitest, and the fixture needs PostgreSQL binaries")
    if any(not (checkout / name).is_file() for name in SUITES):
        raise ValueError("the checkout is missing its PostgreSQL checkpoint suites")
    return checkout, prisma, vitest, pg


def suite_results(report, checkout):
    suites = {}
    for suite in report.get("testResults", []):
        relative = Path(suite["name"]).resolve().relative_to(checkout).as_posix()
        counts, passed_cases = {}, {}
        for assertion in suite["assertionResults"]:
            status = assertion["status"]
            counts[status] = counts.get(status, 0) + 1
            if status == "passed":
                title = assertion["title"]
                passed_cases[title] = passed_cases.get(title, 0) + 1
        if (relative not in SUITES or relative in suites or suite["status"] != "passed"
                or not counts.get("passed") or set(counts) - {"passed", "pending", "skipped"}):
            raise ValueError("a requested checkpoint suite did not execute successfully")
        if any(passed_cases.get(title) != count for title, count in REQUIRED_CASES.get(relative, {}).items()):
            raise ValueError(f"missing a required checkpoint regression in {relative}")
        suites[relative] = {"passed": counts["passed"],
                            "skipped": counts.get("pending", 0) + counts.get("skipped", 0)}
    if set(suites) != set(SUITES) or report.get("success") is not True:
        raise ValueError("missing successful reports for all four requested checkpoint suites")
    return suites


def verified_delivery(checkout, node, env, database_url, rost, run_id):
    runtime = Path(__file__).resolve().parents[1] / "scripts/deployment/azure/runtime"
    fixture = (runtime / "gateway_owned_delivery.postgres.test.ts").read_text(encoding="utf-8")
    runtime_url = database_url.replace(f"//fixture_{run_id}@", f"//app_{run_id}:{uuid4().hex}@", 1)
    if runtime_url == database_url:
        raise ValueError("expected a distinct disposable runtime database login")
    envelope = delivery_envelope(rost)
    proof = json.loads(command([node, "--input-type=module", "-e", (runtime / "gateway_vitest_smoke.mjs").read_text(),
                                "delivery"], input_text=json.dumps({"source": fixture, **envelope}),
                               cwd=checkout, timeout=110, env={**env, "VERIFY_DATABASE": "1",
                                    "DATABASE_URL": runtime_url, "ROST_DELIVERY_FIXTURE_DB": database_url}))
    expected = {"schema": "rost/gateway-app-smoke/v1", "mode": "delivery", "passed": 1,
                "sourceSha256": hashlib.sha256(fixture.encode()).hexdigest(),
                "workbookSha256": envelope["receipt"]["workbookSha256"], "liveProvider": False, "solverStarted": False}
    if proof != expected:
        raise ValueError("the authenticated recovery case did not return its bound proof")
    return {"recoveryCasePassed": True, "suiteSha256": expected["sourceSha256"],
            "restrictedDatabaseRole": True, "queuedCompletionTurns": 1,
            "authenticatedDeliveries": 1, "signedOutRejected": True, "wrongAccountRejected": True,
            "editedWorkbookRejected": True, "newSolverJobs": 0}


def smoke(checkout, pg_bin, *, rost_delivery=None):
    checkout, prisma, vitest, pg = prepare_paths(checkout, pg_bin)
    node = shutil.which("node")
    if node is None:
        raise ValueError("Node.js is required to run the existing Rakazo checkout")
    run_id = uuid4().hex
    owner, database = f"fixture_{run_id}", f"rakazo_checkpoint_{run_id}"
    with tempfile.TemporaryDirectory(prefix="rost-pg-", dir="/tmp") as directory:
        root = Path(directory).resolve()
        home, data, socket = (root / entry for entry in ("home", "data", "socket"))
        home.mkdir(mode=0o700)
        socket.mkdir(mode=0o700)
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": str(home), "TMPDIR": str(root),
               "LC_ALL": "C", "CI": "true", "NODE_ENV": "test", "CHECKPOINT_TEST_DARWIN_FIXTURE": "1"}
        query = urlencode({"host": str(socket)})

        def url(db):
            # The host query option directs both Node pg and Prisma to the private Unix socket.
            return f"postgresql://{owner}@localhost:{PORT}/{db}?{query}"

        command([pg["initdb"], "-D", data, "--username", owner, "--auth-local=trust", "--auth-host=reject",
                 "--locale=C", "--encoding=UTF8", "--no-sync"], env=env, cwd=root, timeout=40)
        server = subprocess.Popen([pg["postgres"], "-D", data, "-p", str(PORT), "-k", socket,
                                   "-c", "listen_addresses="], env=env, cwd=root, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            db = checkout / "packages/db"
            identity = json.loads(command([node, "--input-type=module", "-e", CREATE_DATABASE], cwd=db, timeout=20,
                                          env={**env, "FIXTURE_ADMIN_URL": url("postgres"),
                                               "FIXTURE_DATA": str(data), "FIXTURE_SOCKET": str(socket),
                                               "FIXTURE_DATABASE": database}))
            command([prisma, "migrate", "deploy"], cwd=db, timeout=80,
                    env={**env, "DATABASE_MIGRATION_URL": url(database), "DATABASE_URL": url(database)})
            if rost_delivery is None:
                output = root / "vitest.json"
                command([vitest, "run", "--no-file-parallelism", "--reporter=json", f"--outputFile={output}", *SUITES],
                        cwd=checkout, timeout=300, env={**env, "CHECKPOINT_TEST_DATABASE_URL": url(database)})
                evidence = {"schema": "rost/gateway-local-postgres-checkpoint-smoke/v1",
                            "suites": suite_results(json.loads(output.read_bytes()), checkout),
                            "suiteSha256": {name: hashlib.sha256((checkout / name).read_bytes()).hexdigest()
                                            for name in SUITES}}
            else:
                evidence = {"schema": "rost/gateway-local-postgres-delivery-smoke/v1",
                            **verified_delivery(checkout, node, env, url(database), rost_delivery, run_id)}
        finally:
            if server.poll() is None:
                server.send_signal(signal.SIGINT)
                try:
                    server.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
    return {**evidence, "postgresVersion": identity["version"],
            "databaseTransport": "private-unix-socket", "platform": sys.platform,
            "packaged": False, "liveProvider": False, "solverStarted": False, "productionTouched": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rakazo", required=True, type=Path, help="disposable checkout with dependencies installed")
    parser.add_argument("--postgres-bin", required=True, type=Path)
    parser.add_argument("--rost-delivery", type=Path, metavar="ROST",
                        help="run the authenticated delivery smoke instead; Rost only checks and validates")
    arguments = parser.parse_args()
    try:
        print(json.dumps(smoke(arguments.rakazo, arguments.postgres_bin, rost_delivery=arguments.rost_delivery), indent=2))
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        parser.exit(2, str(exc) + "\n")
