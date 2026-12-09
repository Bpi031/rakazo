BEGIN;

-- Use the same normalization for backfilled requests and new submissions.
CREATE FUNCTION call_request_name_key(value TEXT) RETURNS TEXT
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT lower(btrim(regexp_replace(normalize(value, NFKC), '[[:space:]]+', ' ', 'g')))
$$;

ALTER TABLE "call_requests"
  ADD COLUMN "name" TEXT,
  ADD COLUMN "nameKey" TEXT,
  ADD COLUMN "withdrawalTokenHash" TEXT,
  ALTER COLUMN "doctorId" DROP NOT NULL;

UPDATE "call_requests" AS request
SET "name" = doctor."name", "nameKey" = call_request_name_key(doctor."name")
FROM "call_doctors" AS doctor
WHERE request."doctorId" = doctor."id" AND request."spaceId" = doctor."spaceId";

ALTER TABLE "call_requests"
  ALTER COLUMN "name" SET NOT NULL,
  ALTER COLUMN "nameKey" SET NOT NULL,
  ADD CONSTRAINT "call_requests_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  DROP CONSTRAINT "call_requests_type_check",
  ADD CONSTRAINT "call_requests_type_check" CHECK ("type" IN ('no_duty', 'no_call', 'no_round', 'prefer_call', 'prefer_round', 'others'));

CREATE INDEX "call_requests_spaceId_nameKey_date_deletedAt_idx" ON "call_requests"("spaceId", "nameKey", "date", "deletedAt");
CREATE INDEX "call_requests_spaceId_deletedAt_createdAt_id_idx" ON "call_requests"("spaceId", "deletedAt", "createdAt", "id");

-- Requests and the historical roster stay intact. Old challenges and sessions no longer authenticate.
DROP TABLE "call_doctor_sessions", "call_request_logins";

COMMIT;
