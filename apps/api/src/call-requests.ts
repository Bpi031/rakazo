import { createHash, randomBytes } from "node:crypto";
import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type {
  Actor,
  CallRequestManagerView,
  CallRequestPublicRow,
  CallRequestPublicView,
  CallRequestRow,
  CallRequestSubmitted,
} from "@rakazo/contracts";
import {
  callRequestInput,
  callRequestKind,
  callRequestMonth,
  callRequestWithdrawalInput,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";

type Tx = Prisma.TransactionClient;
const CALL_REQUEST_MONTHLY_LIMIT = 5;

export class CallRequestError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function requireSpace(prisma: Pick<PrismaClient, "space">, spaceId: string) {
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { deletingAt: true },
  });
  if (!space || space.deletingAt) throw new CallRequestError(404, "Call requests are unavailable");
}

function publicRow(value: { id: string; name: string; createdAt: Date }): CallRequestPublicRow {
  return { id: value.id, name: value.name, submittedAt: value.createdAt.toISOString() };
}

export class CallRequestService {
  constructor(private readonly prisma: PrismaClient) {}

  async canManage(actor: Actor, prisma: PrismaClient | Tx = this.prisma): Promise<boolean> {
    try {
      const scope = await memberScope(prisma as PrismaClient, actor.userId, actor.spaceId);
      return managerRole(scope.role);
    } catch (error) {
      if (error instanceof TeamMembershipError) return false;
      throw error;
    }
  }

  private async requireManager(tx: Tx, actor: Actor) {
    if (!(await this.canManage(actor, tx)))
      throw new CallRequestError(403, "Manager access required");
    await requireSpace(tx, actor.spaceId);
  }

  async list(spaceId: string): Promise<CallRequestPublicView> {
    await requireSpace(this.prisma, spaceId);
    const requests = await this.prisma.callRequest.findMany({
      // Requests collected under the former private sign-in flow stay private.
      where: { spaceId, deletedAt: null, withdrawalTokenHash: { not: null } },
      select: { id: true, name: true, createdAt: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    return { requests: requests.map(publicRow) };
  }

  async submit(spaceId: string, raw: unknown): Promise<CallRequestSubmitted> {
    const { name, date, kind } = callRequestInput.parse(raw);
    const withdrawalToken = randomBytes(32).toString("hex");
    const request = await this.prisma.$transaction(
      async (tx) => {
        await requireSpace(tx, spaceId);
        const [identity] = await tx.$queryRaw<{ key: string }[]>`
        SELECT call_request_name_key(${name}) AS "key"
      `;
        const nameKey = identity!.key;
        // A per-person, per-month lock keeps concurrent submissions subject to the same quota.
        const month = date.slice(0, 7);
        const lockId = JSON.stringify(["call-requests", spaceId, nameKey, month]);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockId}, 0))`;
        const count = await tx.callRequest.count({
          where: { spaceId, nameKey, date: { startsWith: `${month}-` }, deletedAt: null },
        });
        if (count >= CALL_REQUEST_MONTHLY_LIMIT)
          throw new CallRequestError(409, "A maximum of 5 requests is allowed per month");
        return tx.callRequest.create({
          data: {
            spaceId,
            name,
            nameKey,
            date,
            type: kind,
            createdAt: new Date(),
            withdrawalTokenHash: hashToken(withdrawalToken),
          },
          select: { id: true, name: true, createdAt: true },
        });
      },
      { isolationLevel: "ReadCommitted" },
    );
    return { request: { ...publicRow(request), date, kind }, withdrawalToken };
  }

  async withdraw(spaceId: string, id: string, raw: unknown) {
    const { withdrawalToken } = callRequestWithdrawalInput.parse(raw);
    const result = await this.prisma.callRequest.updateMany({
      where: {
        id,
        spaceId,
        deletedAt: null,
        withdrawalTokenHash: hashToken(withdrawalToken),
        space: { deletingAt: null },
      },
      data: { deletedAt: new Date() },
    });
    if (!result.count) throw new CallRequestError(404, "Request not found");
    return { ok: true as const };
  }

  async manage(actor: Actor, rawMonth: string): Promise<CallRequestManagerView> {
    const month = callRequestMonth.parse(rawMonth);
    const { spaceId } = actor;
    return this.prisma.$transaction(async (tx) => {
      await this.requireManager(tx, actor);
      const records = await tx.callRequest.findMany({
        where: { spaceId, date: { startsWith: `${month}-` }, deletedAt: null },
        orderBy: [{ nameKey: "asc" }, { date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          nameKey: true,
          date: true,
          type: true,
          createdAt: true,
          shift: true,
          text: true,
        },
      });
      const names = new Map<string, string>();
      const requests = records.map((record): CallRequestRow => {
        const name = names.get(record.nameKey) ?? record.name;
        names.set(record.nameKey, name);
        return {
          ...publicRow(record),
          name,
          date: record.date,
          kind: record.type === "others" ? "other" : callRequestKind.parse(record.type),
          ...(record.shift || record.text
            ? { legacy: { shift: record.shift, text: record.text } }
            : {}),
        };
      });
      return { spaceId, month, requests };
    });
  }

  async managerRemove(actor: Actor, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.requireManager(tx, actor);
      const result = await tx.callRequest.updateMany({
        where: { id, spaceId: actor.spaceId, deletedAt: null },
        data: { deletedAt: new Date(), deletedByUserId: actor.userId },
      });
      if (!result.count) throw new CallRequestError(404, "Request not found");
      return { ok: true as const };
    });
  }
}
