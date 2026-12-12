-- Campaigns whose per-lead emails are written by the connected Claude client
ALTER TABLE "Campaign" ADD COLUMN "claudeWritten" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Campaign" ADD COLUMN "writingPrompt" TEXT;
