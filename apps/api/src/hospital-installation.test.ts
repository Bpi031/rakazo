import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { hospitalGeneration, hospitalInstallation } from "./hospital-installation.js";
import type { HospitalStore } from "./hospital-store.js";

const owner: Actor = {
  userId: "owner",
  spaceId: "clinic",
  email: "owner@example.test",
  isDeploymentOwner: false,
};

function fixture(spaceId = "clinic") {
  const records = new Map();
  const deleteMany = vi.fn();
  const store = {
    spaceId,
    tx: {
      hospitalRecord: { deleteMany },
      teamMemberControl: { findUnique: async () => null },
      spaceMember: {
        findUnique: async ({ where }: { where: { spaceId_userId: { userId: string } } }) =>
          spaceId === "clinic"
            ? {
                organizationId: "org",
                member: { role: where.spaceId_userId.userId === "owner" ? "owner" : "member" },
              }
            : null,
      },
    },
    get: async (key: string) => records.get(key) ?? null,
    put: async (key: string, value: unknown) => {
      records.set(key, value);
    },
    read: async () => ({ roles: { scheduler: "roster" } }),
  } as unknown as HospitalStore;
  return { store, records, deleteMany };
}

describe("Hospital Workflows installation", () => {
  it("starts uninstalled, installs once per Space, and increments the generation across reinstalls", async () => {
    const { store, records, deleteMany } = fixture();
    expect(await hospitalInstallation(store, owner, "appStatus")).toEqual({
      installed: false,
      canManage: true,
      canManageDutyRequests: false,
    });
    expect(await hospitalGeneration(store)).toBeNull();
    await hospitalInstallation(store, owner, "installApp");
    await hospitalInstallation(store, owner, "installApp");
    expect(await hospitalGeneration(store)).toBe(1);
    expect(records.size).toBe(2);
    expect(await hospitalGeneration(fixture().store)).toBeNull();
    await hospitalInstallation(store, owner, "uninstallApp");
    expect(await hospitalGeneration(store)).toBeNull();
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        spaceId: "clinic",
        OR: ["session:", "otp:"].map((prefix) => ({ key: { startsWith: prefix } })),
      },
    });
    await hospitalInstallation(store, owner, "installApp");
    expect(await hospitalGeneration(store)).toBe(3);
  });

  it("does not allow a scheduler to install or a nonmember to get installation status", async () => {
    const { store } = fixture();
    const scheduler = { ...owner, userId: "scheduler" };
    await expect(hospitalInstallation(store, scheduler, "installApp")).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      hospitalInstallation(fixture("no-access").store, owner, "appStatus"),
    ).rejects.toMatchObject({ status: 404 });
    await hospitalInstallation(store, owner, "installApp");
    expect(await hospitalInstallation(store, scheduler, "appStatus")).toEqual({
      installed: true,
      canManage: false,
      canManageDutyRequests: true,
    });
  });
});
