import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { bootstrapUserSpace, createDb, runAsSystem } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANAGED_PROVIDER } from "../managed-services.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("remembering chat models (PostgreSQL)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("copies only valid choices to new bots in the same membership", async () => {
    vi.stubEnv("CODEX_DEPLOYMENTS", "fast,deep");
    vi.stubEnv("CODEX_DEFAULT_MODEL", "fast");
    vi.stubEnv(
      "CODEX_MODEL_REASONING",
      JSON.stringify({ deep: { levels: ["low", "high"], default: "low" } }),
    );
    const { prisma, pool } = createDb(process.env.DATABASE_URL!);
    const personal = () =>
      runAsSystem("test fixture", async () => {
        const userId = crypto.randomUUID();
        const user = await prisma.user.create({
          data: { id: userId, name: "Model tester", email: `${userId}@example.test` },
        });
        const { spaceId } = await bootstrapUserSpace(prisma, user);
        return { userId, spaceId, organizationId: spaceId };
      });
    const router = createRouter({
      prisma,
      env: { agentRuntime: "codex", sandboxProvider: "fake" },
    } as RouterDeps);
    const client = (identity: { userId: string; spaceId: string }) => {
      const actor: Actor = { ...identity, email: "fixture@example.test", isDeploymentOwner: false };
      return createRouterClient(router, { context: { actor } as never }).bots;
    };
    const identities: Awaited<ReturnType<typeof personal>>[] = [];
    const followsDefault = { modelProvider: null, modelId: null, thinkingLevel: null };
    const deep = {
      modelProvider: MANAGED_PROVIDER,
      modelId: "deep",
      thinkingLevel: "high" as const,
    };

    try {
      const first = await personal();
      identities.push(first);
      const second = await personal();
      identities.push(second);
      const otherSpace = await runAsSystem("test fixture", () =>
        prisma.space.create({
          data: { id: crypto.randomUUID(), organizationId: first.organizationId, name: "Other" },
        }),
      );
      await runAsSystem("test fixture", () =>
        prisma.spaceMember.create({
          data: {
            id: crypto.randomUUID(),
            organizationId: first.organizationId,
            spaceId: otherSpace.id,
            userId: first.userId,
            role: "owner",
            createdAt: new Date(),
          },
        }),
      );
      await runAsSystem("test fixture", () =>
        prisma.member.create({
          data: {
            id: crypto.randomUUID(),
            organizationId: first.organizationId,
            userId: second.userId,
            role: "member",
            createdAt: new Date(),
          },
        }),
      );
      const bots = client(first);
      const a = await bots.create({ name: "First" });
      const existing = await bots.create({ name: "Existing" });
      expect(a).toMatchObject(followsDefault);

      await bots.update({
        botId: a.id,
        ...deep,
        thinkingLevel: null,
        rememberModelChoice: true,
      });
      await bots.update({ botId: a.id, thinkingLevel: "high", rememberModelChoice: true });
      await expect(bots.get({ botId: a.id })).resolves.toMatchObject(deep);
      await expect(bots.get({ botId: existing.id })).resolves.toMatchObject(followsDefault);
      await expect(
        client(first).create({ name: "Inherits from new client" }),
      ).resolves.toMatchObject(deep);
      await expect(
        client({ userId: second.userId, spaceId: first.spaceId }).create({ name: "Other account" }),
      ).resolves.toMatchObject(followsDefault);
      await expect(
        client({ userId: first.userId, spaceId: otherSpace.id }).create({ name: "Other Space" }),
      ).resolves.toMatchObject(followsDefault);

      await expect(
        bots.update({ botId: a.id, thinkingLevel: "ultra", rememberModelChoice: true }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        bots.update({
          botId: a.id,
          thinkingLevel: "low",
          rememberModelChoice: true,
          expectedSettings: { thinkingLevel: "xhigh" },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await bots.update({ botId: existing.id, modelProvider: MANAGED_PROVIDER, modelId: "fast" });
      await expect(bots.create({ name: "Preference unchanged" })).resolves.toMatchObject(deep);

      vi.stubEnv("CODEX_MODEL_REASONING", '{ "deep": { "levels": ["low"], "default": "low" } }');
      await expect(bots.create({ name: "Retired effort" })).resolves.toMatchObject({
        ...deep,
        thinkingLevel: null,
      });
      vi.stubEnv("CODEX_MODEL_REASONING", "{}");
      vi.stubEnv("CODEX_DEPLOYMENTS", "fast");
      await expect(bots.create({ name: "Retired model" })).resolves.toMatchObject(followsDefault);

      await bots.update({ botId: a.id, ...followsDefault, rememberModelChoice: true });
      vi.stubEnv("CODEX_DEPLOYMENTS", "fast,deep");
      await expect(bots.create({ name: "Follows Space again" })).resolves.toMatchObject(
        followsDefault,
      );
    } finally {
      await runAsSystem("test cleanup", async () => {
        await prisma.organization.deleteMany({
          where: { id: { in: identities.map(({ organizationId }) => organizationId) } },
        });
        await prisma.user.deleteMany({
          where: { id: { in: identities.map(({ userId }) => userId) } },
        });
      });
      await prisma.$disconnect();
      await pool.end();
    }
  });
});
