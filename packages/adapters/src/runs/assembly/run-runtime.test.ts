import { phoneCallSettings, uploadSizeFromEnv } from "@rakazo/core";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { createThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { setupLeaves } from "../../leave-system/leave-connector.test-support.js";
import { mcpStdioOptionsFromEnv } from "../../mcp/mcp-connector.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import { webOriginFromEnv } from "../../server/server-foundation.js";
import { workspaceSaveLimits } from "../../storage/workspace-save-policy.js";
import { deploymentLabsFromEnv } from "../labs-env.js";
import { createConnectorRuntime, runRuntimeEnvFromProcess } from "./run-runtime.js";

// What the worker read inline before it shared the runtime builder with the API.
function previousWorkerValues(source: NodeJS.ProcessEnv) {
  const { key, configured, provider, model } = resolveDeploymentModel(source);
  return {
    dataDir: source.DATA_DIR ?? "./data",
    encryptionKey: resolveEncryptionKey(source),
    composioApiKey: source.COMPOSIO_API_KEY,
    cursorApiKey: source.CURSOR_API_KEY,
    deploymentModelKey: key,
    deploymentModelConfigured: configured,
    // The API's ambient team-chat judge settings, which the worker's jobs now use too.
    defaultProvider: provider,
    defaultModel: model,
    teamChatJudgeProvider: source.TEAM_CHAT_JUDGE_PROVIDER?.trim() || undefined,
    teamChatJudgeModel: source.TEAM_CHAT_JUDGE_MODEL?.trim() || undefined,
    mcpStdioEnabled: source.MCP_STDIO_ENABLED === "true",
    mcpStdioAllowedCommands: (source.MCP_STDIO_ALLOWED_COMMANDS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    mcpStdio: mcpStdioOptionsFromEnv(source),
    mcpAllowPrivateEndpoint: source.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    pipedreamClientId: source.PIPEDREAM_CLIENT_ID,
    pipedreamClientSecret: source.PIPEDREAM_CLIENT_SECRET,
    pipedreamProjectId: source.PIPEDREAM_PROJECT_ID,
    pipedreamEnvironment: source.PIPEDREAM_ENVIRONMENT,
    deploymentLabs: deploymentLabsFromEnv(source),
    ...phoneCallSettings(source),
    maxUploadSizeBytes: uploadSizeFromEnv(source),
    workspaceSaveLimits: workspaceSaveLimits(source),
    inboundEmailDomain: source.INBOUND_EMAIL_DOMAIN?.trim().toLowerCase() || undefined,
    webOrigin: webOriginFromEnv(source),
  };
}

describe("runRuntimeEnvFromProcess", () => {
  it.each<NodeJS.ProcessEnv>([
    { NODE_ENV: "test" },
    {
      NODE_ENV: "test",
      DATA_DIR: "/var/rakazo",
      ENCRYPTION_KEY: "offline-encryption-key-at-least-32-chars",
      COMPOSIO_API_KEY: " composio-key ",
      CURSOR_API_KEY: " cursor-key ",
      PI_DEFAULT_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      MCP_STDIO_ENABLED: "true",
      MCP_STDIO_ALLOWED_COMMANDS: " npx, uvx ,,",
      MCP_STDIO_IDLE_MS: "1000",
      MCP_ALLOW_PRIVATE_ENDPOINT: "true",
      PIPEDREAM_CLIENT_ID: " client ",
      PIPEDREAM_CLIENT_SECRET: "secret",
      PIPEDREAM_PROJECT_ID: "project",
      PIPEDREAM_ENVIRONMENT: "production",
      TICKET_BOARD_ENABLED: "true",
      PHONE_CALLS_ENABLED: "true",
      PHONE_CALL_RING_SECONDS: "30",
      MAX_UPLOAD_SIZE_MB: "20",
      WORKSPACE_SAVE_MAX_GB: "20",
      INBOUND_EMAIL_DOMAIN: " Bots.Example.Test ",
      TEAM_CHAT_JUDGE_PROVIDER: " openrouter ",
      TEAM_CHAT_JUDGE_MODEL: "small-model",
    },
    { NODE_ENV: "test", INBOUND_EMAIL_DOMAIN: "  ", PIPEDREAM_ENVIRONMENT: "staging" },
  ])("reads the values the worker read before (%#)", (source) => {
    const {
      maxAttachmentsPerMessage: _,
      hospitalWorkflowsEnabled: _hospital,
      ...env
    } = runRuntimeEnvFromProcess(source);
    expect(env).toEqual(previousWorkerValues(source));
  });

  it("enables hospital tools only for a deployment with hospital workflows", () => {
    const enabled = (value?: string) =>
      runRuntimeEnvFromProcess({ NODE_ENV: "test", HOSPITAL_WORKFLOWS_ENABLED: value })
        .hospitalWorkflowsEnabled;
    expect(enabled()).toBe(false);
    expect(enabled("false")).toBe(false);
    expect(enabled("true")).toBe(true);
  });

  it("registers the Leave MCP in the run connector only when hospital workflows are enabled", async () => {
    const { prisma, context, tools } = await setupLeaves();
    Object.assign(prisma, {
      integrationProviderConfig: { findUnique: vi.fn(async () => null) },
    });
    const tool = tools.find((item) => item.route?.toolName === "list_leave_doctors")!;
    const fetch = vi.fn(async () => {
      throw new Error("Unexpected network access");
    });
    const unexpected = vi.fn(() => {
      throw new Error("Unexpected artifact or job operation");
    });
    for (const enabled of [false, true]) {
      const runtime = createConnectorRuntime(
        {
          ...runRuntimeEnvFromProcess({ NODE_ENV: "test" }),
          hospitalWorkflowsEnabled: enabled,
          encryptionKey: "synthetic-secret",
        },
        {
          prisma,
          artifacts: {
            describe: unexpected,
            put: unexpected,
            get: unexpected,
            remove: unexpected,
          },
          secrets: new EncryptedSecretStore("synthetic-secret"),
          events: createThreadEvents(prisma),
          jobs: {
            enqueue: unexpected,
            enqueueIn: unexpected,
            cancel: unexpected,
            cancelIn: unexpected,
          },
        },
        { network: { fetch } },
      );
      try {
        const events = [];
        for await (const event of runtime.stack.connector.execute(
          {
            tool: tool.name,
            route: tool.route,
            executionId: "runtime-registration",
            args: { month: "2027-04" },
          },
          context,
        ))
          events.push(event);
        expect(events).toMatchObject(
          enabled
            ? [
                {
                  type: "result",
                  data: { scope: "leave_doctors", doctors: [{ doctorId: "doctor" }] },
                },
              ]
            : [{ type: "error", message: "unknown connector leave_system" }],
        );
      } finally {
        await runtime.mcp.close();
      }
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("reads the configured attachment count for the worker", () => {
    expect(
      runRuntimeEnvFromProcess({ NODE_ENV: "test", MAX_ATTACHMENTS_PER_MESSAGE: "7" })
        .maxAttachmentsPerMessage,
    ).toBe(7);
  });

  it("reads the computer save limit and rejects a bad one", () => {
    const env = (WORKSPACE_SAVE_MAX_GB?: string) =>
      runRuntimeEnvFromProcess({ NODE_ENV: "test", WORKSPACE_SAVE_MAX_GB });
    expect(env("20").workspaceSaveLimits.maxBytes).toBe(20 * 1024 ** 3);
    expect(env().workspaceSaveLimits.maxBytes).toBe(5 * 1024 ** 3);
    expect(() => env("0")).toThrow("WORKSPACE_SAVE_MAX_GB");
  });
});
