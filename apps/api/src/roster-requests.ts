import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import type {
  Actor,
  RosterDeclineEmail,
  RosterDoctorView,
  RosterMailPreview,
  RosterMailSelection,
  RosterManagerView,
  RosterPrivateRequestItem,
  RosterRequestDraft,
  RosterRequestItem,
} from "@rakazo/contracts";
import {
  ROSTER_MONTHLY_REQUEST_LIMIT,
  rosterDoctorAccess,
  rosterDoctors,
  rosterKind,
  rosterMailConfirm,
  rosterMailSelection,
  rosterMonth,
  rosterPasswordSignIn,
  rosterRegistration,
  rosterReview,
  rosterReviewStatus,
  rosterSubmission,
  rosterSubmissionBatch,
  rosterToken,
  rosterWindow,
} from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { CallRequestService } from "./call-requests.js";
import { CallRequestError } from "./call-requests.js";
import type { RosterRequestMail } from "./roster-request-mail.js";

const DAY = 86_400_000;
export const ROSTER_SESSION_SECONDS = (30 * DAY) / 1000;
const MAIL_RETRY_MS = 23 * 60 * 60 * 1000;
const SESSION_LIMIT = 10;
const scryptAsync = promisify(scrypt);
type Tx = Prisma.TransactionClient;
type Scope = Pick<Actor, "userId" | "spaceId">;
type Recipient = { id: string; code: string; name: string; email: string };
type DeclineReceipt = { acceptedAt: Date | null; firstAttemptAt: Date | null; recipient: string };
type DeclineRecipient = { active: boolean; email: string } | null;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");
const denied = () => new CallRequestError(403, "Manager access required");
const mustSignIn = () => new CallRequestError(401, "Sign in to view your roster requests");
const unavailableLink = () =>
  new CallRequestError(
    404,
    "This link is unavailable or expired. Ask your manager for a new link.",
  );
const notOpen = () =>
  new CallRequestError(409, "Requests for that month are not open to this account");
const matchHex = (left: string, right: string) =>
  timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));

const requestSelect = {
  id: true,
  name: true,
  type: true,
  date: true,
  endDate: true,
  reviewStatus: true,
  doctor: { select: { code: true } },
} as const;
const privateRequestSelect = { ...requestSelect, comment: true } as const;

function requestItem(row: {
  id: string;
  name: string;
  type: string;
  date: string;
  endDate: string | null;
  reviewStatus: string;
  doctor: { code: string } | null;
}): RosterRequestItem {
  return {
    id: row.id,
    name: row.name,
    date: row.date,
    endDate: row.endDate,
    doctorCode: row.doctor?.code ?? null,
    kind: rosterKind.safeParse(row.type).data ?? "other",
    status: rosterReviewStatus.parse(row.reviewStatus),
  };
}

function privateRequestItem(
  row: Parameters<typeof requestItem>[0] & { comment: string | null },
): RosterPrivateRequestItem {
  return { ...requestItem(row), comment: row.comment };
}

async function passwordKey(password: string, salt: string): Promise<Buffer> {
  return (await scryptAsync(password, Buffer.from(salt, "hex"), 64)) as Buffer;
}

async function spaceLock(tx: Tx, spaceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`roster-requests:${spaceId}`}, 0))`;
}

export class RosterRequests {
  constructor(
    private readonly db: PrismaClient,
    private readonly access: Pick<CallRequestService, "canManage">,
    private readonly options: { secret: string; webOrigin: string; mail?: RosterRequestMail },
    private readonly clock: () => number = Date.now,
  ) {}

  private mac(...parts: unknown[]) {
    return createHmac("sha256", this.options.secret).update(JSON.stringify(parts)).digest("hex");
  }

  private linkToken(id: string) {
    return this.mac("roster-link/v1", id);
  }
  private now() {
    return new Date(this.clock());
  }

  private async manager(db: Tx, actor: Scope) {
    if (!(await this.access.canManage(actor, db))) throw denied();
    const space = await db.space.findFirst({
      where: { id: actor.spaceId, deletingAt: null },
      select: { id: true },
    });
    if (!space) throw denied();
  }

  async doctors(actor: Scope, raw: unknown) {
    const { doctors } = rosterDoctors.parse(raw);
    if (
      new Set(doctors.map(({ code }) => code)).size !== doctors.length ||
      new Set(doctors.map(({ email }) => email)).size !== doctors.length
    )
      throw new CallRequestError(400, "Doctor codes and email addresses must be unique");
    return this.db.$transaction(
      async (tx) => {
        await spaceLock(tx, actor.spaceId);
        await this.manager(tx, actor);
        const existing = await tx.callDoctor.findMany({ where: { spaceId: actor.spaceId } });
        const byCode = new Map(existing.map((doctor) => [doctor.code, doctor]));
        const byEmail = new Map(existing.map((doctor) => [doctor.email.toLowerCase(), doctor]));
        const inserted = [];
        for (const doctor of doctors) {
          const current = byCode.get(doctor.code);
          if (
            (current && current.email.toLowerCase() !== doctor.email) ||
            (byEmail.has(doctor.email) && byEmail.get(doctor.email)?.code !== doctor.code)
          )
            throw new CallRequestError(
              409,
              "An existing doctor code or email is already bound to a different record",
            );
          if (!current) inserted.push({ ...doctor, spaceId: actor.spaceId });
          else if (current.name !== doctor.name)
            await tx.callDoctor.update({ where: { id: current.id }, data: { name: doctor.name } });
        }
        if (inserted.length) await tx.callDoctor.createMany({ data: inserted });
        return { count: doctors.length };
      },
      { timeout: 30_000 },
    );
  }

  async doctorAccess(actor: Scope, id: string, raw: unknown) {
    const { active } = rosterDoctorAccess.parse(raw);
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, actor.spaceId);
      await this.manager(tx, actor);
      const where = { id, spaceId: actor.spaceId };
      if (!(await tx.callDoctor.updateMany({ where, data: { active } })).count)
        throw new CallRequestError(404, "Doctor not found");
      if (!active) {
        await tx.rosterRequestSession.deleteMany({
          where: { spaceId: actor.spaceId, doctorId: id },
        });
        await tx.rosterRequestLink.updateMany({
          where: { spaceId: actor.spaceId, doctorId: id, expiresAt: { gt: this.now() } },
          data: { expiresAt: this.now() },
        });
      }
      return { ok: true };
    });
  }

  async window(actor: Scope, raw: unknown) {
    const { month, closesAt } = rosterWindow.parse(raw);
    const cutoff = new Date(closesAt);
    const endOfMonth = new Date(`${month}-01T00:00:00+08:00`);
    const [year, monthNumber] = month.split("-").map(Number) as [number, number];
    endOfMonth.setTime(Date.UTC(year, monthNumber, 1) - 8 * 3600_000);
    if (cutoff <= this.now() || cutoff > endOfMonth)
      throw new CallRequestError(
        400,
        "Choose a future cutoff no later than the end of the roster month (Hong Kong time)",
      );
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, actor.spaceId);
      await this.manager(tx, actor);
      const scope = { spaceId: actor.spaceId, month };
      const existing = await tx.rosterRequestWindow.findUnique({ where: { spaceId_month: scope } });
      if (existing && cutoff > existing.closesAt) {
        // A closed period never silently reactivates previously mailed links.
        const oldLinks = await tx.rosterRequestLink.count({ where: { batch: scope } });
        if (oldLinks)
          throw new CallRequestError(409, "The cutoff can only be shortened once links are issued");
      }
      await tx.rosterRequestWindow.upsert({
        where: { spaceId_month: scope },
        create: { ...scope, closesAt: cutoff },
        update: { closesAt: cutoff },
      });
      return { closesAt };
    });
  }

  private async selection(tx: Tx, actor: Scope, input: RosterMailSelection) {
    const { spaceId } = actor;
    const window = await tx.rosterRequestWindow.findUnique({
      where: { spaceId_month: { spaceId, month: input.month } },
    });
    if (!window || window.closesAt <= this.now())
      throw new CallRequestError(409, "Set a future cutoff for that month first");
    const eligible = await tx.callDoctor.findMany({
      where: {
        spaceId,
        active: true,
        ...(input.code ? { code: input.code } : {}),
        ...(input.kind === "invite" ? { passwordHash: null } : {}),
        links: {
          none: { expiresAt: { gt: this.now() }, batch: { month: input.month, kind: input.kind } },
        },
      },
      select: { id: true, code: true, name: true, email: true },
      orderBy: { code: "asc" },
      take: 101,
    });
    const recipients = eligible.slice(0, 100);
    const receipt = this.mac(
      "roster-mail-preview/v1",
      actor.userId,
      actor.spaceId,
      input,
      window.closesAt.toISOString(),
      recipients,
    );
    return { window, recipients, receipt, moreEligible: eligible.length > recipients.length };
  }

  async preview(actor: Scope, raw: unknown): Promise<RosterMailPreview> {
    const input = rosterMailSelection.parse(raw);
    return this.db.$transaction(async (tx) => {
      await this.manager(tx, actor);
      const { window, recipients, receipt, moreEligible } = await this.selection(tx, actor, input);
      return {
        recipients: recipients.map(({ code, name, email }) => ({ code, name, email })),
        receipt,
        moreEligible,
        expiresAt: new Date(
          Math.min(
            window.closesAt.getTime(),
            this.clock() + (input.kind === "invite" ? 7 : 30) * DAY,
          ),
        ).toISOString(),
      };
    });
  }

  async confirm(actor: Scope, raw: unknown) {
    if (!this.options.mail) throw new CallRequestError(409, "Roster email is not configured");
    const { receipt, ...input } = rosterMailConfirm.parse(raw);
    const { spaceId } = actor;
    const sender = this.options.mail.sender;
    const id = await this.db.$transaction(async (tx) => {
      await spaceLock(tx, spaceId);
      await this.manager(tx, actor);
      const draft = await this.selection(tx, actor, input);
      if (!draft.recipients.length || !matchHex(receipt, draft.receipt))
        throw new CallRequestError(
          409,
          "The recipient list changed. Preview it again before sending.",
        );
      const id = randomUUID();
      await tx.rosterRequestMailBatch.create({
        data: {
          id,
          spaceId,
          month: input.month,
          kind: input.kind,
          createdBy: actor.userId,
          createdAt: this.now(),
          sender,
          origin: this.options.webOrigin,
        },
      });
      const expiresAt = new Date(
        Math.min(
          draft.window.closesAt.getTime(),
          this.clock() + (input.kind === "invite" ? 7 : 30) * DAY,
        ),
      );
      await tx.rosterRequestLink.createMany({
        data: draft.recipients.map((doctor: Recipient) => {
          const linkId = randomUUID();
          return {
            id: linkId,
            spaceId,
            doctorId: doctor.id,
            batchId: id,
            recipient: doctor.email,
            tokenHash: hash(this.linkToken(linkId)),
            expiresAt,
          };
        }),
      });
      return id;
    });
    return this.send(actor, id);
  }

  async send(actor: Scope, id: string) {
    const { mail } = this.options;
    if (!mail) throw new CallRequestError(409, "Roster email is not configured");
    const batch = await this.db.$transaction(async (tx) => {
      await this.manager(tx, actor);
      return tx.rosterRequestMailBatch.findUnique({
        where: { id_spaceId: { id, spaceId: actor.spaceId } },
        include: { window: true, links: { include: { doctor: true }, orderBy: { id: "asc" } } },
      });
    });
    if (!batch) throw new CallRequestError(404, "Email batch not found");
    if (batch.acceptedAt) return { count: batch.links.length, accepted: true, batchId: id };
    if (
      batch.window.closesAt <= this.now() ||
      this.clock() - batch.createdAt.getTime() >= MAIL_RETRY_MS ||
      !batch.links.length ||
      batch.links.some(
        (link) =>
          !link.doctor.active ||
          link.expiresAt <= this.now() ||
          link.recipient !== link.doctor.email ||
          link.tokenHash !== hash(this.linkToken(link.id)),
      )
    )
      throw new CallRequestError(
        409,
        "This batch is no longer safe to retry. Review the recipients and issue new links when eligible.",
      );
    try {
      await mail.send(
        id,
        batch.links.map((link) => {
          const url = new URL(`/call-requests/${encodeURIComponent(batch.spaceId)}`, batch.origin);
          // Mail scanners may open the page. Only the explicit registration POST consumes a token.
          url.hash = new URLSearchParams({ token: this.linkToken(link.id) }).toString();
          return {
            from: batch.sender,
            to: [link.recipient],
            subject:
              batch.kind === "invite"
                ? "Invitation to Rost roster requests"
                : `Roster requests for ${batch.month}`,
            text: `Open your private Rost link for ${batch.month}:\n\n${url.href}\n\nThe link expires at ${link.expiresAt.toISOString()}. Do not forward it. Submit requests in the portal; do not reply to this email with leave details.`,
          };
        }),
      );
    } catch {
      return { count: batch.links.length, accepted: false, batchId: id };
    }
    await this.db.rosterRequestMailBatch.updateMany({
      where: { id, acceptedAt: null },
      data: { acceptedAt: this.now() },
    });
    return { count: batch.links.length, accepted: true, batchId: id };
  }

  private async rate(spaceId: string, subject: string, ip?: string, perSubject = 12) {
    if (
      !(await this.db.space.findFirst({
        where: { id: spaceId, deletingAt: null },
        select: { id: true },
      }))
    )
      throw mustSignIn();
    return this.db.$transaction(async (tx) => {
      const prefix = `roster-auth:${spaceId}:`;
      const keys = [
        [`${prefix}all`, 500],
        [`${prefix}${this.mac("subject", subject)}`, perSubject],
        ...(ip ? [[`${prefix}${this.mac("ip", ip)}`, 120] as const] : []),
      ] as const;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix}, 0))`;
      const now = this.clock();
      const cutoff = BigInt(now - 15 * 60_000);
      await tx.rateLimit.deleteMany({
        where: { key: { startsWith: prefix }, lastRequest: { lte: cutoff } },
      });
      const records = await tx.rateLimit.findMany({
        where: { key: { in: keys.map(([key]) => key) } },
      });
      if (
        keys.some(([key, limit]) => (records.find((row) => row.key === key)?.count ?? 0) >= limit)
      )
        throw new CallRequestError(429, "Too many attempts. Try again shortly.", 900);
      for (const [key] of keys)
        await tx.rateLimit.upsert({
          where: { key },
          create: { id: key, key, count: 1, lastRequest: BigInt(now) },
          update: { count: { increment: 1 } },
        });
    });
  }

  private async activeLink(db: Tx, spaceId: string, rawToken: string) {
    const link = await db.rosterRequestLink.findUnique({
      where: { tokenHash: hash(rosterToken.parse(rawToken)), spaceId },
      include: {
        doctor: { include: { space: { select: { deletingAt: true } } } },
        batch: { include: { window: true } },
      },
    });
    if (
      !link?.doctor.active ||
      link.doctor.space.deletingAt ||
      link.recipient !== link.doctor.email ||
      link.expiresAt <= this.now() ||
      link.batch.window.closesAt <= this.now()
    )
      throw unavailableLink();
    return link;
  }

  async link(spaceId: string, rawToken: string, cookie?: string) {
    const link = await this.activeLink(this.db, spaceId, rawToken);
    let remembered = false;
    if (cookie) {
      try {
        remembered = (await this.session(this.db, spaceId, cookie)).id === link.doctorId;
      } catch (error) {
        if (!(error instanceof CallRequestError) || error.status !== 401) throw error;
      }
    }
    return {
      month: link.batch.month,
      register: !link.doctor.passwordHash && !link.consumedAt,
      remembered,
    };
  }

  private async openSession(tx: Tx, spaceId: string, doctorId: string, previous?: string) {
    const cookie = token();
    const scoped = { spaceId, doctorId };
    await tx.rosterRequestSession.deleteMany({
      where: {
        ...scoped,
        OR: [
          { expiresAt: { lte: this.now() } },
          ...(previous ? [{ tokenHash: hash(previous) }] : []),
        ],
      },
    });
    const stale = await tx.rosterRequestSession.findMany({
      where: scoped,
      orderBy: { expiresAt: "desc" },
      skip: SESSION_LIMIT - 1,
      select: { tokenHash: true },
    });
    if (stale.length)
      await tx.rosterRequestSession.deleteMany({
        where: { tokenHash: { in: stale.map((row) => row.tokenHash) } },
      });
    await tx.rosterRequestSession.create({
      data: {
        ...scoped,
        tokenHash: hash(cookie),
        expiresAt: new Date(this.clock() + ROSTER_SESSION_SECONDS * 1000),
      },
    });
    return cookie;
  }

  async register(spaceId: string, raw: unknown, previous?: string, ip?: string) {
    const input = rosterRegistration.parse(raw);
    await this.rate(spaceId, input.token, ip);
    const salt = randomBytes(16).toString("hex");
    const passwordHash = `${salt}:${(await passwordKey(input.password, salt)).toString("hex")}`;
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, spaceId);
      const link = await this.activeLink(tx, spaceId, input.token);
      if (link.consumedAt || link.doctor.passwordHash) throw unavailableLink();
      if (
        await tx.callDoctor.findUnique({
          where: { spaceId_username: { spaceId, username: input.username } },
          select: { id: true },
        })
      )
        throw new CallRequestError(409, "That username is unavailable");
      await tx.callDoctor.update({
        where: { id: link.doctorId },
        data: { username: input.username, passwordHash },
      });
      await tx.rosterRequestLink.update({
        where: { id: link.id },
        data: { consumedAt: this.now() },
      });
      return {
        cookie: await this.openSession(tx, spaceId, link.doctorId, previous),
        month: link.batch.month,
      };
    });
  }

  async signIn(spaceId: string, raw: unknown, previous?: string, ip?: string) {
    const { username, password } = rosterPasswordSignIn.parse(raw);
    await this.rate(spaceId, username, ip);
    const where = { spaceId_username: { spaceId, username } };
    const doctor = await this.db.callDoctor.findUnique({
      where,
      select: { id: true, active: true, passwordHash: true },
    });
    const [salt, saved] = (doctor?.passwordHash ?? `${"0".repeat(32)}:${"0".repeat(128)}`).split(
      ":",
    ) as [string, string];
    const correct = matchHex((await passwordKey(password, salt)).toString("hex"), saved);
    if (!doctor?.active || !doctor.passwordHash || !correct)
      throw new CallRequestError(401, "Incorrect username or password");
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, spaceId);
      const current = await tx.callDoctor.findUnique({
        where,
        include: { space: { select: { deletingAt: true } } },
      });
      if (
        !current?.active ||
        current.space.deletingAt ||
        current.passwordHash !== doctor.passwordHash
      )
        throw mustSignIn();
      return { cookie: await this.openSession(tx, spaceId, current.id, previous) };
    });
  }

  async signOut(spaceId: string, cookie: string | undefined) {
    if (cookie)
      await this.db.rosterRequestSession.deleteMany({
        where: { spaceId, tokenHash: hash(cookie) },
      });
  }

  private async session(db: Tx, spaceId: string, cookie: string | undefined) {
    if (!cookie || !rosterToken.safeParse(cookie).success) throw mustSignIn();
    const session = await db.rosterRequestSession.findFirst({
      where: {
        spaceId,
        tokenHash: hash(cookie),
        expiresAt: { gt: this.now() },
        doctor: { active: true, space: { deletingAt: null } },
      },
      include: { doctor: { select: { id: true, code: true, name: true, email: true } } },
    });
    if (!session) throw mustSignIn();
    return session.doctor;
  }

  private async permittedWindows(db: Tx, spaceId: string, doctor: { id: string; email: string }) {
    return db.rosterRequestWindow.findMany({
      where: {
        spaceId,
        closesAt: { gt: this.now() },
        batches: {
          some: {
            links: {
              some: {
                doctorId: doctor.id,
                recipient: doctor.email,
                expiresAt: { gt: this.now() },
              },
            },
          },
        },
      },
      orderBy: { month: "asc" },
    });
  }

  async doctorView(spaceId: string, cookie?: string): Promise<RosterDoctorView> {
    return this.db.$transaction(
      async (tx) => {
        const doctor = await this.session(tx, spaceId, cookie);
        const windows = await this.permittedWindows(tx, spaceId, doctor);
        const requests = await tx.callRequest.findMany({
          where: {
            spaceId,
            doctorId: doctor.id,
            deletedAt: null,
            reviewStatus: { not: "unreviewed" },
          },
          select: privateRequestSelect,
          orderBy: [{ date: "desc" }, { id: "desc" }],
          take: 200,
        });
        // Keep workspace-wide data aggregated at the query boundary, and only for open months this doctor may access.
        const counts = windows.length
          ? await tx.callRequest.groupBy({
              by: ["date"],
              where: {
                spaceId,
                doctorId: { not: null },
                deletedAt: null,
                type: "prefer_call",
                reviewStatus: { in: ["pending", "approved"] },
                OR: windows.map(({ month }) => ({ date: { startsWith: `${month}-` } })),
              },
              _count: { _all: true },
              orderBy: { date: "asc" },
            })
          : [];
        return {
          name: doctor.name,
          windows: windows.map(({ month, closesAt }) => ({
            month,
            closesAt: closesAt.toISOString(),
          })),
          requests: requests.map(privateRequestItem),
          onCallCounts: counts.map(({ date, _count }) => ({ date, count: _count._all })),
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  }

  async submit(spaceId: string, cookie: string | undefined, raw: unknown) {
    const { month, ...request } = rosterSubmission.parse(raw);
    const [created] = await this.createRequests(spaceId, cookie, month, [request]);
    return created!;
  }

  async submitBatch(spaceId: string, cookie: string | undefined, raw: unknown) {
    const { month, requests } = rosterSubmissionBatch.parse(raw);
    return { requests: await this.createRequests(spaceId, cookie, month, requests) };
  }

  private async createRequests(
    spaceId: string,
    cookie: string | undefined,
    month: string,
    requests: RosterRequestDraft[],
  ) {
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, spaceId);
      const doctor = await this.session(tx, spaceId, cookie);
      if (
        !(await this.permittedWindows(tx, spaceId, doctor)).some((window) => window.month === month)
      )
        throw notOpen();
      const where = {
        spaceId,
        doctorId: doctor.id,
        date: { startsWith: `${month}-` },
        deletedAt: null,
        reviewStatus: { in: ["pending", "approved"] },
      };
      const existing = await tx.callRequest.findMany({
        where,
        take: ROSTER_MONTHLY_REQUEST_LIMIT,
        select: { type: true, date: true, endDate: true },
      });
      const signature = (kind: string, date: string, end?: string | null) =>
        `${kind}:${date}:${end !== date ? (end ?? "") : ""}`;
      const known = new Set(
        existing.map(({ type, date, endDate }) => signature(type, date, endDate)),
      );
      for (const [index, { kind, date, endDate }] of requests.entries()) {
        const key = signature(kind, date, endDate);
        if (known.has(key))
          throw new CallRequestError(
            409,
            requests.length === 1
              ? "You already submitted this request"
              : `Request ${index + 1} duplicates another request`,
          );
        known.add(key);
      }
      if (existing.length + requests.length > ROSTER_MONTHLY_REQUEST_LIMIT)
        throw new CallRequestError(
          409,
          `A maximum of ${ROSTER_MONTHLY_REQUEST_LIMIT} active requests is allowed per month`,
        );
      const created: RosterPrivateRequestItem[] = [];
      for (const { kind, date, endDate, comment } of requests) {
        const request = await tx.callRequest.create({
          data: {
            spaceId,
            doctorId: doctor.id,
            name: doctor.name,
            nameKey: doctor.code,
            date,
            endDate: endDate === date ? undefined : endDate,
            comment: comment || null,
            type: kind,
            reviewStatus: "pending",
          },
          select: privateRequestSelect,
        });
        created.push(privateRequestItem(request));
      }
      return created;
    });
  }

  async withdraw(spaceId: string, cookie: string | undefined, id: string) {
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, spaceId);
      const doctor = await this.session(tx, spaceId, cookie);
      const allowed = (await this.permittedWindows(tx, spaceId, doctor)).map(({ month }) => ({
        date: { startsWith: `${month}-` },
      }));
      const { count } = await tx.callRequest.updateMany({
        where: {
          id,
          spaceId,
          doctorId: doctor.id,
          deletedAt: null,
          reviewStatus: "pending",
          OR: allowed,
        },
        data: { deletedAt: this.now() },
      });
      if (!count) throw new CallRequestError(404, "Pending request not available for withdrawal");
      return { ok: true };
    });
  }

  async review(actor: Scope, id: string, raw: unknown) {
    const { status } = rosterReview.parse(raw);
    const notice = await this.db.$transaction(async (tx) => {
      await spaceLock(tx, actor.spaceId);
      await this.manager(tx, actor);
      const target = await tx.callRequest.findFirst({
        where: {
          id,
          spaceId: actor.spaceId,
          doctorId: { not: null },
          deletedAt: null,
          reviewStatus: { not: "unreviewed" },
        },
        select: {
          ...requestSelect,
          doctor: { select: { code: true, email: true } },
          declineMail: { select: { id: true } },
        },
      });
      if (!target?.doctor) throw new CallRequestError(404, "Request not found");
      if (target.reviewStatus === status)
        return status === "declined" ? target.declineMail?.id : undefined;
      if (status === "approved") {
        const approved = await this.rows(tx, actor.spaceId, target.date.slice(0, 7), true);
        if (
          conflicts([
            ...approved.filter((row) => row.id !== id),
            { ...requestItem(target), status },
          ]).some(({ requestIds }) => requestIds.includes(id))
        )
          throw new CallRequestError(
            409,
            "This conflicts with an approved request. Change the other decision first.",
          );
      }
      await tx.callRequest.update({
        where: { id, spaceId: actor.spaceId },
        data: { reviewStatus: status, reviewedAt: this.now(), reviewedByUserId: actor.userId },
      });
      if (status !== "declined") {
        await tx.rosterRequestDeclineMail.deleteMany({ where: { requestId: id } });
        return;
      }
      const message = await tx.rosterRequestDeclineMail.create({
        data: {
          id: randomUUID(),
          requestId: id,
          recipient: target.doctor.email,
          origin: this.options.webOrigin,
        },
        select: { id: true },
      });
      return message.id;
    });
    return {
      ok: true as const,
      rejectionEmail: notice
        ? await this.sendDeclineEmail(actor, id, notice)
        : ("not_requested" as const),
    };
  }

  private declineStatus(
    notice: DeclineReceipt | null,
    doctor: DeclineRecipient,
  ): RosterDeclineEmail {
    if (!notice) return "not_requested";
    if (notice.acceptedAt) return "accepted";
    if (!doctor?.active || notice.recipient !== doctor.email) return "unavailable";
    if (notice.firstAttemptAt && this.clock() - notice.firstAttemptAt.getTime() >= MAIL_RETRY_MS)
      return "expired";
    return "pending";
  }

  async retryDeclineEmail(actor: Scope, id: string) {
    const rejectionEmail = await this.sendDeclineEmail(actor, id);
    if (rejectionEmail === "not_requested")
      throw new CallRequestError(404, "No decline notification for this request");
    return { rejectionEmail };
  }

  private async sendDeclineEmail(
    actor: Scope,
    requestId: string,
    expectedId?: string,
  ): Promise<RosterDeclineEmail> {
    const mail = this.options.mail;
    const claim = await this.db.$transaction(async (tx) => {
      await spaceLock(tx, actor.spaceId);
      await this.manager(tx, actor);
      const request = await tx.callRequest.findFirst({
        where: { id: requestId, spaceId: actor.spaceId, deletedAt: null, reviewStatus: "declined" },
        select: { doctor: { select: { email: true, active: true } }, declineMail: true },
      });
      const notice = request?.declineMail;
      if (!notice || (expectedId && notice.id !== expectedId))
        return { status: "not_requested" as const };
      const status = this.declineStatus(notice, request.doctor);
      if (status !== "pending" || !mail) return { status };
      // Pin the sender and the provider retry window on the first attempt, not on the decision.
      const message = notice.firstAttemptAt
        ? notice
        : await tx.rosterRequestDeclineMail.update({
            where: { id: notice.id },
            data: { firstAttemptAt: this.now(), sender: mail.sender },
          });
      return { status, message };
    });
    const message = claim.message;
    if (!message?.sender || !mail) return claim.status;
    const link = new URL(`/call-requests/${encodeURIComponent(actor.spaceId)}`, message.origin)
      .href;
    try {
      await mail.send(`decline/${message.id}`, [
        {
          from: message.sender,
          to: [message.recipient],
          subject: "Roster request declined",
          text: `A roster request you submitted was declined. Sign in to view your request and its status:\n\n${link}\n\nPlease do not reply with personal details.`,
        },
      ]);
    } catch {
      return "pending";
    }
    await this.db.rosterRequestDeclineMail.updateMany({
      where: { id: message.id, acceptedAt: null },
      data: { acceptedAt: this.now() },
    });
    return "accepted";
  }

  private async rows(db: Tx, spaceId: string, month: string, approvedOnly = false) {
    return (
      await db.callRequest.findMany({
        where: {
          spaceId,
          date: { startsWith: `${month}-` },
          deletedAt: null,
          ...(approvedOnly ? { doctorId: { not: null }, reviewStatus: "approved" } : {}),
        },
        select: requestSelect,
        orderBy: [{ date: "asc" }, { id: "asc" }],
      })
    ).map(requestItem);
  }

  async manage(actor: Scope, rawMonth: string): Promise<RosterManagerView> {
    const month = rosterMonth.parse(rawMonth);
    const { spaceId } = actor;
    return this.db.$transaction(async (tx) => {
      await this.manager(tx, actor);
      const scope = { spaceId, month };
      const [window, records, doctors, batches, connector] = await Promise.all([
        tx.rosterRequestWindow.findUnique({ where: { spaceId_month: scope } }),
        tx.callRequest.findMany({
          where: { spaceId, date: { startsWith: `${month}-` }, deletedAt: null },
          orderBy: [{ date: "asc" }, { id: "asc" }],
          select: {
            ...privateRequestSelect,
            doctor: { select: { code: true, active: true, email: true } },
            declineMail: { select: { acceptedAt: true, firstAttemptAt: true, recipient: true } },
          },
        }),
        tx.callDoctor.findMany({
          where: { spaceId },
          orderBy: { code: "asc" },
          include: {
            links: {
              where: { batch: scope },
              include: { batch: true },
              orderBy: { expiresAt: "desc" },
            },
          },
        }),
        tx.rosterRequestMailBatch.findMany({
          where: scope,
          orderBy: { createdAt: "desc" },
          take: 30,
          include: { _count: { select: { links: true } } },
        }),
        tx.rosterRequestConnector.findUnique({ where: { spaceId }, select: { spaceId: true } }),
      ]);
      const requests = records.map((row) => ({
        ...privateRequestItem(row),
        rejectionEmail: this.declineStatus(row.declineMail, row.doctor),
      }));
      return {
        month,
        closesAt: window?.closesAt.toISOString() ?? null,
        emailEnabled: Boolean(this.options.mail),
        connectorEnabled: Boolean(connector),
        requests,
        conflicts: conflicts(requests),
        doctors: doctors.map(({ id, code, name, email, active, passwordHash, links }) => {
          const status = (kind: string) => {
            const link = links.find(({ batch }) => batch.kind === kind);
            if (!link) return "not_sent";
            if (!window || window.closesAt <= this.now() || link.expiresAt <= this.now())
              return "expired";
            return link.batch.acceptedAt ? "sent" : "pending";
          };
          const rows = requests.filter(
            (row) => row.doctorCode === code && row.status !== "unreviewed",
          );
          return {
            id,
            code,
            name,
            email,
            active,
            registered: Boolean(passwordHash),
            invitation: status("invite"),
            monthlyLink: status("monthly"),
            requests: rows.length,
            approved: rows.filter(({ status }) => status === "approved").length,
          };
        }),
        batches: batches.map((batch) => ({
          id: batch.id,
          count: batch._count.links,
          sent: Boolean(batch.acceptedAt),
          canRetry: !batch.acceptedAt && this.clock() - batch.createdAt.getTime() < MAIL_RETRY_MS,
        })),
      };
    });
  }

  async connector(actor: Scope, enabled: boolean) {
    return this.db.$transaction(async (tx) => {
      await spaceLock(tx, actor.spaceId);
      await this.manager(tx, actor);
      if (!enabled) {
        await tx.rosterRequestConnector.deleteMany({ where: { spaceId: actor.spaceId } });
        return { token: null };
      }
      const key = token();
      const data = { issuerUserId: actor.userId, tokenHash: hash(key) };
      await tx.rosterRequestConnector.upsert({
        where: { spaceId: actor.spaceId },
        create: { spaceId: actor.spaceId, ...data },
        update: data,
      });
      return { token: key };
    });
  }

  async integration(key: string, action: "prepare" | "review" | "approved", raw: unknown) {
    if (!rosterToken.safeParse(key).success) throw denied();
    return this.db.$transaction(async (tx) => {
      const connector = await tx.rosterRequestConnector.findUnique({
        where: { tokenHash: hash(key) },
      });
      if (!connector) throw denied();
      const actor = { spaceId: connector.spaceId, userId: connector.issuerUserId };
      await this.manager(tx, actor);
      if (action === "prepare") {
        const input = rosterMailSelection.parse(raw);
        const draft = await this.selection(tx, actor, input);
        const url = new URL("/app/call-requests", this.options.webOrigin);
        url.search = new URLSearchParams({
          rosterSpace: actor.spaceId,
          month: input.month,
          kind: input.kind,
          ...(input.code ? { code: input.code } : {}),
        }).toString();
        return {
          recipientCount: draft.recipients.length,
          moreEligible: draft.moreEligible,
          reviewUrl: url.href,
          sent: false,
        };
      }
      const month = rosterMonth.parse(raw);
      const rows = (await this.rows(tx, actor.spaceId, month, action === "approved")).filter(
        (row) => row.doctorCode && row.status !== "unreviewed",
      );
      return { month, rows, ...(action === "review" ? { conflicts: conflicts(rows) } : {}) };
    });
  }
}

export function conflicts(rows: RosterRequestItem[]) {
  const byDoctor = new Map<string, RosterRequestItem[]>();
  for (const row of rows) {
    if (!row.doctorCode || row.status === "declined") continue;
    const existing = byDoctor.get(row.doctorCode) ?? [];
    existing.push(row);
    byDoctor.set(row.doctorCode, existing);
  }
  const found: { doctorCode: string; requestIds: [string, string] }[] = [];
  for (const [doctorCode, requests] of byDoctor) {
    for (const [index, a] of requests.entries())
      for (const b of requests.slice(index + 1)) {
        const overlaps = a.date <= (b.endDate ?? b.date) && b.date <= (a.endDate ?? a.date);
        const opposed = (kind: string, other: string) =>
          ((kind === "leave" || kind === "no_duty") && other.startsWith("prefer_")) ||
          (kind === "no_call" && other === "prefer_call") ||
          (kind === "no_round" && other === "prefer_round");
        if (overlaps && (opposed(a.kind, b.kind) || opposed(b.kind, a.kind)))
          found.push({ doctorCode, requestIds: [a.id, b.id] });
      }
  }
  return found;
}
