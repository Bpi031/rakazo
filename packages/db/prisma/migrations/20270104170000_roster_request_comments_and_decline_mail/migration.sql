ALTER TABLE "call_requests"
  ADD COLUMN "comment" TEXT,
  ADD CONSTRAINT "call_requests_comment_length" CHECK ("comment" IS NULL OR length("comment") <= 500);

CREATE TABLE "roster_request_decline_mail" (
  "id" TEXT PRIMARY KEY,
  "requestId" TEXT NOT NULL REFERENCES "call_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "recipient" TEXT NOT NULL,
  "sender" TEXT,
  "origin" TEXT NOT NULL,
  "firstAttemptAt" TIMESTAMP(3),
  "acceptedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "roster_request_decline_mail_requestId_key" ON "roster_request_decline_mail"("requestId");
