import type { Prisma } from "@rakazo/db";

export type NativeAttempt = { runId: string; leaseOwner: string; leaseFence: number };

export class SteeringRequeued extends Error {
  constructor() {
    super("Unsent follow-up returned to the queue");
    this.name = "SteeringRequeued";
  }
}

export class NativeAttemptLostError extends Error {
  constructor() {
    super("Native attempt ownership changed");
    this.name = "NativeAttemptLostError";
  }
}

export function assertLiveNativeAttempt(
  attempt: NativeAttempt,
  run: { status: string; leaseOwner: string | null; leaseFence: number },
) {
  if (
    run.status !== "running" ||
    run.leaseOwner !== attempt.leaseOwner ||
    run.leaseFence !== attempt.leaseFence
  )
    throw new NativeAttemptLostError();
}

export async function lockNativeAttempt(
  tx: Prisma.TransactionClient,
  attempt: NativeAttempt,
  run: { spaceId: string; threadId: string },
  allowCleanup = false,
) {
  // Hold the run row until the native record write commits, like turn checkpoint writes.
  const locked = await tx.run.updateMany({
    where: {
      id: attempt.runId,
      spaceId: run.spaceId,
      threadId: run.threadId,
      leaseFence: attempt.leaseFence,
      ...(allowCleanup
        ? {
            OR: [
              { leaseOwner: attempt.leaseOwner },
              { leaseOwner: null, status: { not: "running" } },
            ],
          }
        : { leaseOwner: attempt.leaseOwner, status: "running" }),
    },
    data: { leaseFence: attempt.leaseFence },
  });
  if (locked.count !== 1) throw new NativeAttemptLostError();
}
