ALTER TABLE "call_doctors" ADD COLUMN "username" TEXT, ADD COLUMN "passwordHash" TEXT;
CREATE UNIQUE INDEX "call_doctors_spaceId_username_key" ON "call_doctors"("spaceId", "username");

ALTER TABLE "call_requests"
  ADD COLUMN "endDate" TEXT,
  ADD COLUMN "reviewStatus" TEXT NOT NULL DEFAULT 'unreviewed',
  ADD COLUMN "reviewedByUserId" TEXT,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  DROP CONSTRAINT "call_requests_type_check",
  ADD CONSTRAINT "call_requests_type_check" CHECK ("type" IN ('no_duty', 'no_call', 'no_round', 'prefer_call', 'prefer_round', 'leave', 'others')),
  ADD CONSTRAINT "call_requests_review_status" CHECK ("reviewStatus" IN ('unreviewed', 'pending', 'approved', 'declined')),
  ADD CONSTRAINT "call_requests_end_date" CHECK ("endDate" IS NULL OR ("type" = 'leave' AND "endDate" >= "date" AND left("endDate", 7) = left("date", 7)));

CREATE TABLE "roster_request_windows" (
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "month" TEXT NOT NULL,
  "closesAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("spaceId", "month")
);

CREATE TABLE "roster_request_mail_batches" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('invite', 'monthly')),
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acceptedAt" TIMESTAMP(3),
  "sender" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  FOREIGN KEY ("spaceId", "month") REFERENCES "roster_request_windows"("spaceId", "month") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "roster_request_mail_batches_id_spaceId_key" ON "roster_request_mail_batches"("id", "spaceId");
CREATE INDEX "roster_request_mail_batches_spaceId_month_createdAt_idx" ON "roster_request_mail_batches"("spaceId", "month", "createdAt");

CREATE TABLE "roster_request_links" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "doctorId" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "recipient" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  FOREIGN KEY ("doctorId", "spaceId") REFERENCES "call_doctors"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY ("batchId", "spaceId") REFERENCES "roster_request_mail_batches"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "roster_request_links_spaceId_doctorId_expiresAt_idx" ON "roster_request_links"("spaceId", "doctorId", "expiresAt");
CREATE INDEX "roster_request_links_batchId_spaceId_idx" ON "roster_request_links"("batchId", "spaceId");

CREATE TABLE "roster_request_sessions" (
  "tokenHash" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL,
  "doctorId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  FOREIGN KEY ("doctorId", "spaceId") REFERENCES "call_doctors"("id", "spaceId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "roster_request_sessions_spaceId_doctorId_idx" ON "roster_request_sessions"("spaceId", "doctorId");

CREATE TABLE "roster_request_connectors" (
  "spaceId" TEXT PRIMARY KEY REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "issuerUserId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE
);
