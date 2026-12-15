CREATE TYPE "ProspectAddressStatus" AS ENUM ('VERIFIED', 'NEEDS_REVIEW', 'MISMATCH');

CREATE TABLE "ProspectAddressAssessment" (
  "id" UUID NOT NULL,
  "workspaceId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "email" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "status" "ProspectAddressStatus" NOT NULL,
  "confidence" INTEGER NOT NULL,
  "searchCount" INTEGER NOT NULL DEFAULT 0,
  "reason" TEXT NOT NULL,
  "evidence" JSONB NOT NULL,
  "checkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ProspectAddressAssessment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ProspectAddressAssessment_lead_fkey" FOREIGN KEY ("workspaceId", "leadId")
    REFERENCES "Lead"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ProspectAddressAssessment_recipient_idx"
  ON "ProspectAddressAssessment"("workspaceId", "leadId", "email", "checkedAt" DESC);
