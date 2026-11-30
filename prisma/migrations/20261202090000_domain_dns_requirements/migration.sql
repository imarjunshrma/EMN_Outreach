-- Provider-aware DNS requirements. Additive only: no existing column, row or status is changed or removed.
-- Every statement is idempotent so a partially applied run can be repeated safely.

DO $$ BEGIN CREATE TYPE "DnsRequirementPurpose" AS ENUM ('DKIM', 'SPF_INCLUDE'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DnsRequirementRecordType" AS ENUM ('TXT', 'CNAME'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DnsRequirementSource" AS ENUM ('PROVIDER_API', 'ADMIN', 'PROVIDER_DEFAULT', 'LEGACY_SELECTOR'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "DnsRequirementStatus" AS ENUM ('PENDING', 'VERIFIED', 'PROPAGATION_PENDING', 'RECORD_MISSING', 'INVALID_RECORD', 'MISMATCH', 'LOOKUP_FAILED'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "Domain" ADD COLUMN IF NOT EXISTS "authSummary" JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS "Domain_workspaceId_id_key" ON "Domain" ("workspaceId", "id");

CREATE TABLE IF NOT EXISTS "DomainDnsRequirement" (
  "id" UUID NOT NULL PRIMARY KEY,
  "workspaceId" UUID NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "domainId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "purpose" "DnsRequirementPurpose" NOT NULL,
  "recordType" "DnsRequirementRecordType" NOT NULL DEFAULT 'TXT',
  "hostname" TEXT NOT NULL,
  "matchKey" TEXT NOT NULL,
  "selector" TEXT,
  "expectedValue" TEXT,
  "required" BOOLEAN NOT NULL DEFAULT true,
  "source" "DnsRequirementSource" NOT NULL,
  "sourceVersion" TEXT,
  "status" "DnsRequirementStatus" NOT NULL DEFAULT 'PENDING',
  "observedValue" TEXT,
  "lastError" TEXT,
  "lastCheckedAt" TIMESTAMPTZ(3),
  "verifiedAt" TIMESTAMPTZ(3),
  "configuredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "DomainDnsRequirement_domain_fkey" FOREIGN KEY ("workspaceId", "domainId") REFERENCES "Domain"("workspaceId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "DomainDnsRequirement_domainId_provider_purpose_matchKey_key" ON "DomainDnsRequirement" ("domainId", "provider", "purpose", "matchKey");
CREATE INDEX IF NOT EXISTS "DomainDnsRequirement_workspaceId_domainId_idx" ON "DomainDnsRequirement" ("workspaceId", "domainId");

-- @backfill-legacy-selectors
-- Each existing selector guess becomes an optional (any-of) legacy requirement, so domains that verified before keep
-- the same any-selector semantics until an administrator records the provider's real configuration. Status starts
-- PENDING; the next domain check verifies it with full key validation. Nothing is inferred beyond the stored list.
INSERT INTO "DomainDnsRequirement" ("id", "workspaceId", "domainId", "provider", "purpose", "recordType", "hostname", "matchKey", "selector", "required", "source", "sourceVersion", "updatedAt")
SELECT gen_random_uuid(), d."workspaceId", d."id", 'legacy', 'DKIM', 'TXT',
       lower(sel) || '._domainkey.' || lower(d."name"), lower(sel), lower(sel), false, 'LEGACY_SELECTOR', 'Domain.dkimSelectors', CURRENT_TIMESTAMP
FROM "Domain" d CROSS JOIN LATERAL unnest(d."dkimSelectors") AS sel
WHERE sel ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'
ON CONFLICT ("domainId", "provider", "purpose", "matchKey") DO NOTHING;
