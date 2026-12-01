import { managerRole, memberScope, TeamMembershipError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";

export class CallRequestError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 429,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export class CallRequestService {
  constructor(private readonly prisma: PrismaClient) {}

  async canManage(
    actor: Pick<Actor, "userId" | "spaceId">,
    prisma: PrismaClient | Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    try {
      const scope = await memberScope(prisma as PrismaClient, actor.userId, actor.spaceId);
      return managerRole(scope.role);
    } catch (error) {
      if (error instanceof TeamMembershipError) return false;
      throw error;
    }
  }
}
