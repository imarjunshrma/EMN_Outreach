-- Additive, nullable diagnostic column. No backfill, no lock-heavy rewrite, compatible with the previous release.
-- Rollback (only after rolling code back): ALTER TABLE "Campaign" DROP COLUMN IF EXISTS "schedulerState";
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "schedulerState" JSONB;
