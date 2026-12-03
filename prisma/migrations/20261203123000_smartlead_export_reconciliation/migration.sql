CREATE TABLE "SmartleadExportRecipient" (
    "workspaceId" UUID NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "campaignId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "nextCheckAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "SmartleadExportRecipient_pkey" PRIMARY KEY ("workspaceId", "campaignId", "email")
);
CREATE INDEX "SmartleadExportRecipient_nextCheckAt_idx" ON "SmartleadExportRecipient"("nextCheckAt");
