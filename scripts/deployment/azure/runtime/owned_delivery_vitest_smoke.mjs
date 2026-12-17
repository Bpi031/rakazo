// Run the packaged owned-delivery fixture with a clean JSON report on stdout.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fixture = "packages/adapters/src/policy/roster-launch.postgres.test.ts";
const root = await mkdtemp(join(tmpdir(), "rost-owned-delivery-smoke-"));
try {
  const output = join(root, "vitest.json");
  const result = spawnSync(resolve("node_modules/.bin/vitest"), [
    "run", fixture, "--reporter=json", `--outputFile=${output}`, "-t", "\\(model-free\\)$",
  ], { stdio: ["ignore", 2, 2], timeout: 90_000 });
  if (result.status !== 0)
    throw new Error("Owned draft delivery fixture failed", { cause: result.error });
  if ((await stat(output)).size > 512 * 1024) throw new Error("Oversized delivery test report");
  const report = await readFile(output, "utf8");
  const suites = JSON.parse(report).testResults;
  if (!Array.isArray(suites) || suites.length !== 1 || resolve(suites[0].name) !== resolve(fixture))
    throw new Error("Unexpected delivery test result");
  await new Promise((done) => process.stdout.write(report, done));
} finally {
  await rm(root, { recursive: true, force: true });
}
