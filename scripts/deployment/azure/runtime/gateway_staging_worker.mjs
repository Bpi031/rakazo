// Test-side driver for the installed Rakazo worker's real status reader.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { gatewayStatusReader } from "/app/packages/adapters/src/codex-gateway-status.mjs";

const base = "http://127.0.0.1:18081/v1";
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const proof = {
  workerSourceSha: sha("/app/packages/adapters/src/codex-transport.mjs"),
  workerStatusSha: sha("/app/packages/adapters/src/codex-gateway-status.mjs"),
  active: 0,
  terminal: 0,
  requests: { v1: 0, discover: 0, exact: 0 },
};
let current;

function reader(capability) {
  return gatewayStatusReader({
    base,
    configuredBase: base,
    capability,
    fetcher: (url, options) => {
      const path = new URL(url).pathname;
      const kind = path === "/v1/status" ? "v1" : path === "/v2/status" ? "discover" : "exact";
      proof.requests[kind]++;
      return fetch(url, options);
    },
    readJson: async (response, maxBytes) => {
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > maxBytes) throw new Error("oversized fixture status");
      return JSON.parse(Buffer.from(bytes));
    },
    deadline: () => AbortSignal.timeout(2500),
    maxRemainingMs: 300000,
  });
}

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/proof") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(proof));
    return;
  }
  if (req.method !== "POST" || req.url !== "/observe") {
    res.writeHead(404).end();
    return;
  }
  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) throw new Error("oversized control frame");
    }
    const { capability, receipt, outcome } = JSON.parse(body);
    if (outcome === "active") {
      if (current || proof.active >= 4) throw new Error("unexpected fixture sequence");
      const poll = reader(capability);
      const seen = await poll();
      if (seen?.phase !== "waiting_provider" || seen.requestId !== receipt)
        throw new Error("worker missed the active receipt");
      current = { receipt, poll };
      proof.active++;
    } else {
      if (current?.receipt !== receipt) throw new Error("unmatched terminal observation");
      const seen = await current.poll();
      if (seen?.phase !== "terminal" || seen.outcome !== outcome)
        throw new Error("worker missed the exact terminal receipt");
      current = undefined;
      proof.terminal++;
    }
    res.writeHead(204).end();
  } catch {
    // Never log the synthetic signed capability or any observed body.
    res.writeHead(409).end();
  }
}).listen(18082, "127.0.0.1");
