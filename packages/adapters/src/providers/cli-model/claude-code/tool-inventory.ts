/** The CLI lists each MCP tool as `mcp__<server>__<tool>`. */
export const TOOL_SERVER = "rakazo";
export const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`;

/**
 * A stdio MCP server that only lists Rakazo's tools to the CLI. It never runs one: the CLI runs
 * in `dontAsk` mode with nothing allowed and stops after one turn, so a tool call comes back to
 * Rakazo, which runs it with its own approvals.
 */
export const INVENTORY_SERVER = `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const tools = JSON.parse(readFileSync(process.argv[2], "utf8"));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (request === null || typeof request !== "object" || request.id === undefined) continue;
  const { id, method, params } = request;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "${TOOL_SERVER}", version: "1" },
    } });
  } else if (method === "tools/list") {
    send({ id, result: { tools } });
  } else if (method === "tools/call") {
    send({ id, result: { isError: true, content: [{ type: "text", text: "Rakazo runs its tools itself." }] } });
  } else if (method === "ping") {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

/** Read-only helpers the CLI adds for any MCP server; Rakazo's server offers no resources. */
const MCP_RESOURCE_TOOLS = new Set(["ListMcpResourcesTool", "ReadMcpResourceTool"]);
export const CLAUDE_TOOL_SETUP_ERROR =
  "ROST_CLAUDE_TOOL_SETUP: Claude Code could not load Rakazo's tools.";

/**
 * An init can precede a refreshed inventory. Reject unexpected capabilities immediately but
 * allow an incomplete inventory to become ready before inference starts.
 */
export function checkInit(
  event: Record<string, unknown>,
  offeredTools: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(event.tools) || !Array.isArray(event.mcp_servers)) return false;
  const tools = event.tools;
  if (
    tools.some(
      (name) =>
        typeof name === "string" && !name.startsWith(TOOL_PREFIX) && !MCP_RESOURCE_TOOLS.has(name),
    )
  ) {
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code started with its own tools enabled.");
  }
  if (
    tools.some(
      (name) => typeof name === "string" && name.startsWith(TOOL_PREFIX) && !offeredTools.has(name),
    )
  )
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code advertised an unexpected Rakazo tool.");
  const servers = event.mcp_servers;
  if (servers.some((entry) => entry?.name !== TOOL_SERVER))
    throw new Error("ROST_CLAUDE_TOOL_SETUP: Claude Code advertised an unexpected MCP server.");
  if (tools.some((name) => typeof name !== "string")) return false;
  if (offeredTools.size === 0) return servers.length === 0;
  const advertised = new Set(tools);
  return (
    servers.length === 1 &&
    servers[0]?.status === "connected" &&
    [...offeredTools].every((name) => advertised.has(name))
  );
}
