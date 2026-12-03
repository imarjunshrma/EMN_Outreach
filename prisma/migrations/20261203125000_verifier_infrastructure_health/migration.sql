CREATE TABLE "VerifierHealthRun" (
  "id" UUID PRIMARY KEY,
  "workspaceId" UUID NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "jobId" TEXT NOT NULL UNIQUE,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "VerifierHealthRun_workspaceId_createdAt_idx" ON "VerifierHealthRun"("workspaceId", "createdAt");
