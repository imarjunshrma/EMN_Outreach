-- Support fresh source lookup and bounded preparation recovery without rewriting existing records.
CREATE INDEX "ResearchEvidence_workspaceId_url_fetchedAt_idx" ON "ResearchEvidence"("workspaceId", "url", "fetchedAt" DESC);
CREATE INDEX "PersonalizationBatch_status_createdAt_idx" ON "PersonalizationBatch"("status", "createdAt");
