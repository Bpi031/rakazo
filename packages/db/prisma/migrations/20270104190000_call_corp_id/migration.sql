BEGIN;
ALTER TABLE "call_requests" ADD COLUMN "corpId" TEXT;
CREATE INDEX "call_requests_spaceId_corpId_date_deletedAt_idx" ON "call_requests"("spaceId","corpId","date","deletedAt");
COMMIT;
