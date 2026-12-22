CREATE TABLE "ward_directories" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL CHECK ("revision" > 0),
  "content" JSONB NOT NULL,
  CONSTRAINT "ward_directories_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ward_directories_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId")
    REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ward_directories_spaceId_userId_key" ON "ward_directories"("spaceId", "userId");

ALTER TABLE "ward_directories" ENABLE ROW LEVEL SECURITY;
CREATE POLICY ward_directories_tenant ON "ward_directories"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY ward_directories_system ON "ward_directories" USING ((SELECT app_rls_bypass()));
