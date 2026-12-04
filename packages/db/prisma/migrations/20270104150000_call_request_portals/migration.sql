BEGIN;

CREATE TABLE "call_request_portals" (
  "id" TEXT NOT NULL,
  "ownerUserId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "passwordCiphertext" TEXT NOT NULL,
  CONSTRAINT "call_request_portals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "call_request_portals_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "call_request_portals_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "call_request_portals_ownerUserId_key" ON "call_request_portals"("ownerUserId");
CREATE INDEX "call_request_portals_spaceId_idx" ON "call_request_portals"("spaceId");

ALTER TABLE "call_requests"
  ADD COLUMN "portalId" TEXT,
  ADD CONSTRAINT "call_requests_portalId_fkey" FOREIGN KEY ("portalId") REFERENCES "call_request_portals"("id") ON DELETE SET NULL ON UPDATE CASCADE;

DROP INDEX "call_requests_spaceId_deletedAt_createdAt_id_idx";
CREATE INDEX "call_requests_portalId_deletedAt_createdAt_id_idx" ON "call_requests"("portalId", "deletedAt", "createdAt", "id");

COMMIT;
