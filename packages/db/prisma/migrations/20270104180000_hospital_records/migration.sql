BEGIN;
CREATE TABLE "hospital_records" (
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "key" TEXT NOT NULL,
  "value" BYTEA NOT NULL,
  "expiresAt" TIMESTAMP(3),
  PRIMARY KEY ("spaceId", "key")
);
CREATE INDEX "hospital_records_expiresAt_idx" ON "hospital_records"("expiresAt");
COMMIT;
