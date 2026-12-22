import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

describe("organization doctor primary key", () => {
  it("uses the organization attached to the active Space and defaults the unconfigured label", async () => {
    const findUnique = vi.fn(async ({ where }: { where: { id: string } }) => ({
      organization: {
        metadata:
          where.id === "custom-space"
            ? JSON.stringify({
                wardAssignment: { doctorPrimaryKey: { field: "corpId", label: "Staff ID" } },
                unrelated: "organization-specific data",
              })
            : null,
      },
    }));
    const deps = {
      prisma: { space: { findUnique } },
      env: {
        defaultProvider: "fake",
        defaultModel: "fake-model",
        webOrigin: "http://127.0.0.1:5173",
        screenProxySecret: "fixture-secret",
        sandboxProvider: "fake",
      },
      dataDir: "/tmp/rakazo-router-test",
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    async function read(spaceId: string) {
      const actor: Actor = {
        userId: "same-doctor-reviewer",
        spaceId,
        email: "reviewer@rakazo.test",
        isDeploymentOwner: false,
      };
      const { response } = await handler.handle(
        new Request("http://127.0.0.1/rpc/spaceSettings/doctorPrimaryKey", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: null }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      expect(response?.status).toBe(200);
      return (await response!.json()).json;
    }
    expect(await read("custom-space")).toEqual({ field: "corpId", label: "Staff ID" });
    expect(await read("unconfigured-space")).toEqual({ field: "corpId", label: "Corp ID" });
    expect(findUnique.mock.calls.map(([{ where }]) => where.id)).toEqual([
      "custom-space",
      "unconfigured-space",
    ]);
  });
});
