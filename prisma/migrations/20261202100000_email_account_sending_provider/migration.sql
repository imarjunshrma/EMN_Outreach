-- Additive and nullable. No backfill: an SMTP mailbox's provider is never guessed; administrators select it.
ALTER TABLE "EmailAccount" ADD COLUMN IF NOT EXISTS "sendingProvider" TEXT;
