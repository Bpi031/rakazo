ALTER TABLE "bots" ADD COLUMN "profile" TEXT;
ALTER TABLE "bots" ALTER COLUMN "profile" SET DEFAULT 'general';
ALTER TABLE "bots" ADD CONSTRAINT "bots_profile_check"
  CHECK ("profile" IN ('general', 'roster'));
