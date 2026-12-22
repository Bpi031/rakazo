import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

const connection = process.env.VERIFY_DATABASE && process.env.DATABASE_MIGRATION_URL;

function migration(version: string) {
  return readFile(
    new URL(`../prisma/migrations/${version}/migration.sql`, import.meta.url),
    "utf8",
  );
}

describe.skipIf(!connection)("call request migration on existing rows", () => {
  it("backfills names while preserving requests, exclusions, and the legacy doctor roster", async () => {
    const pool = new Pool({ connectionString: connection || undefined, max: 1 });
    const schema = `call_requests_migration_${randomUUID().replaceAll("-", "")}`;
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(
        `CREATE TABLE "spaces" ("id" TEXT PRIMARY KEY); CREATE TABLE "user" ("id" TEXT PRIMARY KEY)`,
      );
      await client.query(await migration("20261116020000_call_requests"));
      await client.query(`
        INSERT INTO "spaces" VALUES ('clinic');
        INSERT INTO "call_doctors" ("id", "spaceId", "code", "name", "email", "updatedAt")
          VALUES ('doctor', 'clinic', 'D01', 'Ａｄａ  Chan', 'ada@example.test', '2026-11-11 00:00:00');
        INSERT INTO "call_requests"
          ("id", "doctorId", "spaceId", "date", "type", "shift", "text", "createdAt", "updatedAt", "deletedAt", "deletedByUserId")
          VALUES ('old', 'doctor', 'clinic', '2026-12-20', 'others', 'Night', 'Old detail',
            '2026-11-11 00:00:00', '2026-11-11 00:00:00', '2026-11-12 00:00:00', 'manager');
        INSERT INTO "call_request_logins" ("spaceId", "emailKey", "expiresAt", "sentAt", "windowStart")
          VALUES ('clinic', 'example-key', '2026-11-11 00:10:00', '2026-11-11 00:00:00', '2026-11-11 00:00:00');
        INSERT INTO "call_doctor_sessions" ("tokenHash", "doctorId", "spaceId", "expiresAt")
          VALUES ('example-token-hash', 'doctor', 'clinic', '2026-11-11 01:00:00');
      `);

      await client.query(await migration("20270104140000_public_call_requests"));
      const old = await client.query(`SELECT * FROM "call_requests" WHERE "id" = 'old'`);
      expect(old.rows).toMatchObject([
        {
          doctorId: "doctor",
          name: "Ａｄａ  Chan",
          nameKey: "ada chan",
          date: "2026-12-20",
          type: "others",
          shift: "Night",
          text: "Old detail",
          deletedAt: expect.any(Date),
          deletedByUserId: "manager",
          withdrawalTokenHash: null,
        },
      ]);
      expect((await client.query(`SELECT "code", "email" FROM "call_doctors"`)).rows).toEqual([
        { code: "D01", email: "ada@example.test" },
      ]);
      expect(
        (await client.query(`SELECT to_regclass('call_doctor_sessions') AS sessions`)).rows,
      ).toEqual([{ sessions: null }]);
      expect(
        (await client.query(`SELECT to_regclass('call_request_logins') AS logins`)).rows,
      ).toEqual([{ logins: null }]);
      await client.query(`
        INSERT INTO "call_requests"
          ("id", "spaceId", "name", "nameKey", "date", "type", "updatedAt", "withdrawalTokenHash")
          VALUES ('anonymous', 'clinic', 'Ada Chan', call_request_name_key('Ada Chan'), '2026-12-02', 'no_round', now(), 'example-token-hash');
      `);
      await client.query(await migration("20270104150000_call_request_portals"));
      expect(
        (
          await client.query(
            `SELECT "id", "portalId", "withdrawalTokenHash" FROM "call_requests" ORDER BY "id"`,
          )
        ).rows,
      ).toEqual([
        { id: "anonymous", portalId: null, withdrawalTokenHash: "example-token-hash" },
        { id: "old", portalId: null, withdrawalTokenHash: null },
      ]);
      await client.query(`
        INSERT INTO "user" VALUES ('manager');
        INSERT INTO "call_request_portals" ("id", "ownerUserId", "spaceId", "username", "passwordCiphertext")
          VALUES ('portal', 'manager', 'clinic', 'Doctors', 'ciphertext');
        INSERT INTO "call_requests"
          ("id", "spaceId", "name", "nameKey", "date", "type", "updatedAt", "portalId")
          VALUES ('new', 'clinic', 'Ada Chan', call_request_name_key('Ada Chan'), '2026-12-02', 'no_round', now(), 'portal');
        DELETE FROM "user" WHERE "id" = 'manager';
      `);
      expect(
        (await client.query(`SELECT "portalId" FROM "call_requests" WHERE "id" = 'new'`)).rows,
      ).toEqual([{ portalId: null }]);
      await client.query(`
        DELETE FROM "spaces" WHERE "id" = 'clinic';
      `);
      expect((await client.query(`SELECT "id" FROM "call_requests"`)).rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK");
      await client.query("RESET search_path");
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      client.release();
      await pool.end();
    }
  });
});
