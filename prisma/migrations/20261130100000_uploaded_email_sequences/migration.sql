CREATE UNIQUE INDEX "Lead_workspaceId_id_key" ON "Lead" ("workspaceId", "id");

CREATE TABLE "EmailSequenceUpload" (
  "id" UUID PRIMARY KEY,
  "workspaceId" UUID NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE,
  "fileName" TEXT NOT NULL,
  "summary" JSONB NOT NULL,
  "errors" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("workspaceId", "id")
);
CREATE INDEX "EmailSequenceUpload_workspaceId_createdAt_idx" ON "EmailSequenceUpload" ("workspaceId", "createdAt");

CREATE TABLE "UploadedEmailSequence" (
  "workspaceId" UUID NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE,
  "uploadId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "email" TEXT NOT NULL,
  "messages" JSONB NOT NULL,
  PRIMARY KEY ("uploadId", "leadId"),
  UNIQUE ("uploadId", "email"),
  FOREIGN KEY ("workspaceId", "leadId") REFERENCES "Lead"("workspaceId", "id") ON DELETE CASCADE,
  FOREIGN KEY ("workspaceId", "uploadId") REFERENCES "EmailSequenceUpload"("workspaceId", "id") ON DELETE CASCADE
);
CREATE INDEX "UploadedEmailSequence_workspaceId_leadId_idx" ON "UploadedEmailSequence" ("workspaceId", "leadId");

ALTER TABLE "Campaign" ADD COLUMN "emailSequenceUploadId" UUID;
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_emailSequenceUpload_fkey"
  FOREIGN KEY ("workspaceId", "emailSequenceUploadId") REFERENCES "EmailSequenceUpload"("workspaceId", "id") ON DELETE NO ACTION;
CREATE INDEX "Campaign_workspaceId_emailSequenceUploadId_idx" ON "Campaign" ("workspaceId", "emailSequenceUploadId");
