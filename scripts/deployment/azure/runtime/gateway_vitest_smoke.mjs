// Run a streamed synthetic fixture inside the exact packaged app, with no host mounts.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const fixtures = {
  worker: { directory: "packages/adapters/src", env: "ROST_GATEWAY_SMOKE_REPORT", cases: 8 },
  delivery: { directory: "apps/api/src", env: "ROST_DELIVERY_FIXTURE_RECEIPT", cases: 1 },
};
const mode = process.argv[1];
if (!Object.hasOwn(fixtures, mode)) throw new Error("Unknown offline gateway smoke");
const spec = fixtures[mode];
const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
  size += chunk.length;
  if (size > 1024 * 1024) throw new Error("Offline fixture exceeds its finite input limit");
  chunks.push(chunk);
}
const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
if (typeof data.source !== "string" || !data.source.length || Buffer.byteLength(data.source) > 128 * 1024 ||
    !data.receipt || typeof data.receipt !== "object" || Array.isArray(data.receipt)) {
  throw new Error("Invalid offline fixture input");
}
let workbook;
if (mode === "delivery") {
  if (typeof data.workbookBase64 !== "string" || data.workbookBase64.length > 96 * 1024) {
    throw new Error("Invalid synthetic workbook envelope");
  }
  workbook = Buffer.from(data.workbookBase64, "base64");
  if (workbook.toString("base64") !== data.workbookBase64 || workbook.length < 4 ||
      sha(workbook) !== data.receipt.workbookSha256) throw new Error("Synthetic workbook digest mismatch");
}

const root = await mkdtemp(join(tmpdir(), "rost-gateway-vitest-"));
const test = `${spec.directory}/rost-gateway-${mode}-${randomUUID()}.test.ts`;
let written = false;
try {
  const receipt = join(root, "input.json");
  await writeFile(receipt, JSON.stringify(data.receipt), { flag: "wx", mode: 0o600 });
  const env = { ...process.env, NODE_ENV: "test", [spec.env]: receipt };
  if (workbook) {
    env.ROST_DELIVERY_FIXTURE_WORKBOOK = join(root, "verified.xlsx");
    await writeFile(env.ROST_DELIVERY_FIXTURE_WORKBOOK, workbook, { flag: "wx", mode: 0o600 });
  }
  await writeFile(test, data.source, { flag: "wx", mode: 0o600 });
  written = true;
  const output = join(root, "vitest.json");
  const result = spawnSync(resolve("node_modules/.bin/vitest"), ["run", "--no-file-parallelism",
    "--reporter=json", `--outputFile=${output}`, test], { env, timeout: 90_000, stdio: ["ignore", 2, 2] });
  const report = await readFile(output, "utf8").then(JSON.parse, () => null);
  if (result.status !== 0 || report?.success !== true || report.numTotalTests !== spec.cases ||
      report.numPassedTests !== spec.cases || report.testResults.length !== 1 ||
      resolve(report.testResults[0].name) !== resolve(test)) {
    const details = report?.testResults.flatMap((suite) => [suite.message,
      ...(suite.assertionResults ?? []).flatMap((item) => item.failureMessages ?? [])]);
    throw new Error("Offline gateway smoke did not pass: " + (details?.filter(Boolean).join("\n") ?? "").slice(0, 6000),
      { cause: result.error });
  }
  process.stdout.write(JSON.stringify({ schema: "rost/gateway-app-smoke/v1", mode, passed: spec.cases,
    sourceSha256: sha(data.source), liveProvider: false, solverStarted: false,
    ...(workbook ? { workbookSha256: sha(workbook) } : {}) }) + "\n");
} finally {
  if (written && await readFile(test, "utf8").catch(() => null) === data.source) await rm(test);
  await rm(root, { recursive: true, force: true });
}
