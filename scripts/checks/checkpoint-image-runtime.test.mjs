import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the shipped Compose API image includes and runs the direct checkpoint helper", () => {
  const source = readFileSync(new URL("../../infra/compose/Dockerfile", import.meta.url), "utf8");
  const runtime = source.split(/^FROM\s/m).at(-1);
  const commands = runtime.replace(/\\\r?\n/g, " ");
  const installs = commands.match(/\bapt-get install\b[^&;\r\n]*/g);
  assert.ok(installs?.some((command) => command.split(/\s+/).includes("python3")));
  assert.match(commands, /^USER node\r?\nRUN .*python3 -I .*\/checkpoint-files\.py\s+--direct\b/m);
});
