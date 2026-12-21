import { RPCHandler } from "@orpc/server/fetch";
import type { Actor, WardDirectorySnapshot } from "@rakazo/contracts";
import { accountPreferencesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  userId: "ward-owner",
  spaceId: "ward-space",
  email: "ward-owner@rakazo.test",
  isDeploymentOwner: false,
};
const snapshot: WardDirectorySnapshot = {
  revision: 0,
  doctors: [{ corpId: "TST-1", name: "Example Doctor" }],
  attributes: [
    {
      id: "planned-leave",
      label: "Planned Leave",
      type: "text",
      period: "monthly",
      onWorksheet: true,
      checkOnUpload: true,
    },
  ],
  attributeValues: [
    { corpId: "TST-1", attributeId: "planned-leave", month: "2026-11", value: "10AM" },
  ],
};

function fixture() {
  const findUnique = vi.fn();
  const createManyAndReturn = vi.fn();
  const updateManyAndReturn = vi.fn();
  const publishSpaceChange = vi.fn();
  const deps = {
    prisma: { wardDirectory: { findUnique, createManyAndReturn, updateManyAndReturn } },
    events: { publishSpaceChange },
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
  async function rpc(procedure: string, input: unknown = null, signedIn = true) {
    const { response } = await handler.handle(
      new Request(`http://127.0.0.1/rpc/spaceSettings/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: input }),
      }),
      { prefix: "/rpc", context: { actor: signedIn ? actor : null } },
    );
    return { status: response?.status, body: (await response!.json()).json };
  }
  return { findUnique, createManyAndReturn, updateManyAndReturn, publishSpaceChange, rpc };
}

describe("doctor contact list storage", () => {
  it("requires authentication and reads only the actor's directory in the active Space", async () => {
    const { findUnique, rpc } = fixture();
    findUnique.mockResolvedValueOnce(null);
    expect((await rpc("wardDirectory", null, false)).status).toBe(401);
    expect((await rpc("saveWardDirectory", snapshot, false)).status).toBe(401);
    expect(findUnique).not.toHaveBeenCalled();
    expect(await rpc("wardDirectory")).toEqual({ status: 200, body: null });
    expect(findUnique).toHaveBeenCalledWith({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { id: true, revision: true, directoryData: true },
    });
  });

  it("initializes once, fences later writes by revision and signals only successful changes", async () => {
    const { findUnique, createManyAndReturn, updateManyAndReturn, publishSpaceChange, rpc } =
      fixture();
    const { revision, ...directoryData } = snapshot;
    createManyAndReturn.mockResolvedValueOnce([
      { id: "directory-row", revision: 1, directoryData },
    ]);
    createManyAndReturn.mockResolvedValueOnce([]);
    expect(await rpc("saveWardDirectory", snapshot)).toEqual({
      status: 200,
      body: { ...snapshot, revision: 1 },
    });
    expect(createManyAndReturn).toHaveBeenCalledWith({
      data: { spaceId: actor.spaceId, userId: actor.userId, revision: 1, directoryData },
      skipDuplicates: true,
      select: { id: true, revision: true, directoryData: true },
    });
    expect((await rpc("saveWardDirectory", snapshot)).status).toBe(409);

    findUnique.mockResolvedValue({ id: "directory-row", revision: 1 });
    updateManyAndReturn.mockResolvedValueOnce([
      { id: "directory-row", revision: 2, directoryData },
    ]);
    updateManyAndReturn.mockResolvedValueOnce([]);
    expect((await rpc("saveWardDirectory", { ...snapshot, revision: 1 })).status).toBe(200);
    expect((await rpc("saveWardDirectory", { ...snapshot, revision: 1 })).status).toBe(409);
    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: "directory-row", spaceId: actor.spaceId, userId: actor.userId, revision: 1 },
      data: { revision: 2, directoryData },
      select: { id: true, revision: true, directoryData: true },
    });
    expect(publishSpaceChange.mock.calls).toEqual([
      [accountPreferencesChangesScope(actor.userId), "preferences"],
      [accountPreferencesChangesScope(actor.userId), "preferences"],
    ]);
  });

  it("rejects caller-selected scopes and invalid directory rows before storing them", async () => {
    const { createManyAndReturn, rpc } = fixture();
    expect((await rpc("saveWardDirectory", { ...snapshot, spaceId: "other-space" })).status).toBe(
      400,
    );
    expect((await rpc("saveWardDirectory", { ...snapshot, doctors: [] })).status).toBe(400);
    expect(
      (
        await rpc("saveWardDirectory", {
          ...snapshot,
          attributeValues: [...snapshot.attributeValues, ...snapshot.attributeValues],
        })
      ).status,
    ).toBe(400);
    expect(createManyAndReturn).not.toHaveBeenCalled();
  });
});
