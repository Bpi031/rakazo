import { strict as assert } from "node:assert";
import { test } from "node:test";
import { recoveryHandler } from "./rakazo/apps/api/src/first-feasible-http.ts";

const ORIGIN = "https://rost.invalid";
const PATH = "/api/rost-recovery/private_job";

function fixture() {
  const effects = [];
  const handler = recoveryHandler({
    actor: async request => {
      const userId = request.headers.get("cookie")?.slice("session=".length);
      return userId ? { userId } : null;
    },
    resolve: async (actor, jobId) => jobId === "private_job" && ["manager", "member"].includes(actor.userId) ? {
      mayDecide: actor.userId === "manager",
      status: async after => ({ cursor: after, authority_granted: false, assignments: [] }),
      respond: async command => {
        effects.push(command);
        if (command.revision !== 1) throw new Error("stale");
        return { revision: 2, authority_granted: false };
      },
    } : null,
    allowedOrigin: origin => origin === ORIGIN,
  });
  const read = (user, path = PATH) => handler(new Request(ORIGIN + path, {
    headers: user ? { cookie: `session=${user}` } : {},
  }));
  const write = (user, value, headers = {}) => handler(new Request(ORIGIN + PATH, {
    method: "POST", headers: { cookie: `session=${user}`, origin: ORIGIN,
      "content-type": "application/json", ...headers }, body: JSON.stringify(value),
  }));
  return { effects, read, write };
}

const choice = { action: "choose", key: "click_1", option: "reviewed", revision: 1 };

test("progress is actor-scoped, cursor-based and read-only", async () => {
  const { read, effects } = fixture();
  assert.equal((await read(null)).status, 401);
  assert.equal((await read("other-workspace")).status, 404);
  assert.equal((await read("manager", "/api/rost-recovery/renamed_job")).status, 404);
  assert.equal((await read("manager", PATH + "?after=-1")).status, 400);
  const response = await read("member", PATH + "?after=13");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    snapshot: { cursor: 13, authority_granted: false, assignments: [] }, mayDecide: false,
  });
  assert.deepEqual(effects, []);
});

test("only a same-origin manager browser can submit a bounded exact command", async () => {
  const { write, effects } = fixture();
  assert.equal((await write("member", choice)).status, 403);
  assert.equal((await write("manager", choice, { origin: "https://untrusted.invalid" })).status, 403);
  assert.equal((await write("manager", choice, { authorization: "Bearer invalid" })).status, 403);
  assert.equal((await write("manager", { ...choice, path: "../other" })).status, 400);
  assert.equal((await write("manager", { ...choice, option: "../other" })).status, 400);
  assert.equal((await write("manager", { ...choice, key: "x".repeat(5000) })).status, 400);
  assert.deepEqual(effects, []);
  assert.equal((await write("manager", choice)).status, 200);
  assert.deepEqual(effects, [choice]);
  assert.equal((await write("manager", { ...choice, revision: 0 })).status, 409);
  assert.equal((await write("manager", { action: "cancel", revision: 1, key: "cancel_1" })).status, 200);
});
