-- Additive counters for classified tracking-pixel requests. Existing rows start at 0; no backfill is possible
-- because earlier requests were not classified this way.
ALTER TABLE "OutboundEmail" ADD COLUMN IF NOT EXISTS "privacyProxyPixelRequestCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OutboundEmail" ADD COLUMN IF NOT EXISTS "imageProxyPixelRequestCount" INTEGER NOT NULL DEFAULT 0;
