import { expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assessAddress } from '../../backend/src/services/prospect-address.js';
import { insufficientIdentityMayPass } from '../../backend/src/services/prospect-address-policy.js';

const NOW = Date.parse('2026-12-17T00:00:00.000Z');
const fresh = new Date(NOW - 10 * 86_400_000);
const policy = (overrides: Partial<Parameters<typeof insufficientIdentityMayPass>[0]> = {}) =>
  insufficientIdentityMayPass({ firstName: 'Ada', lastName: 'Lovelace', status: 'VALID', verifiedAt: fresh, freshnessDays: 90, now: NOW, ...overrides });

it('allows a named Gmail lead with insufficient identity evidence only when VALID is fresh', () => {
  const assessment = assessAddress('Ada', 'Lovelace', 'ada@gmail.com', []);
  expect(assessment.status).toBe('INSUFFICIENT_EVIDENCE');
  expect(policy()).toBe(true);
});

it('holds missing names and conflicting identity evidence', () => {
  expect(policy({ firstName: null })).toBe(false);
  expect(policy({ lastName: '  ' })).toBe(false);
  const conflict = assessAddress('Ada', 'Lovelace', 'ada@gmail.com', [
    { url: 'https://example.test/contact', quote: 'Grace Hopper: ada@gmail.com', fetchedAt: new Date(NOW).toISOString() },
  ]);
  expect(conflict.status).toBe('MISMATCH');
  expect(policy({ status: 'VALID' })).toBe(true); // The mismatch is never classified as insufficient evidence.
});

it('keeps catch-all and unknown results subject to existing policy', () => {
  expect(policy({ status: 'CATCH_ALL' })).toBe(false);
  expect(policy({ status: 'UNKNOWN' })).toBe(false);
});

it('holds stale, future, or missing VALID timestamps', () => {
  expect(policy({ verifiedAt: new Date(NOW - 90 * 86_400_000) })).toBe(false);
  expect(policy({ verifiedAt: new Date(NOW + 1) })).toBe(false);
  expect(policy({ verifiedAt: null })).toBe(false);
});

it('keeps the final send authorization restricted to the same name and fresh VALID conditions', async () => {
  const source = await readFile(resolve(process.cwd(), 'backend/src/services/engine.ts'), 'utf8');
  const authorization = source.slice(source.indexOf('const authorized = await db().$executeRaw'), source.indexOf('if (!authorized)'));
  expect(authorization).toContain(`assessment."status" = 'INSUFFICIENT_EVIDENCE'`);
  expect(authorization).toContain(`NULLIF(btrim(lead."firstName"), '') IS NOT NULL`);
  expect(authorization).toContain(`NULLIF(btrim(lead."lastName"), '') IS NOT NULL`);
  expect(authorization).toContain(`lead."emailVerificationStatus" = 'VALID'`);
  expect(authorization).toContain('lead."emailVerifiedAt" > clock_timestamp() - make_interval');
  expect(authorization).toContain('assessment."expiresAt" > clock_timestamp()');
  expect(authorization).toContain('lead."updatedAt" =');
  expect(authorization).toContain('NOT EXISTS (\n          SELECT 1 FROM "SuppressionEntry"');
  expect(vi.isMockFunction(readFile)).toBe(false);
});

it('backfill dry-run branch enumerates candidates without issuing writes', async () => {
  const source = await readFile(resolve(process.cwd(), 'scripts/backfill-prospect-address-insufficient-evidence.ts'), 'utf8');
  const dryRunBranch = source.slice(source.indexOf('if (dryRun)'), source.indexOf('} else {', source.indexOf('if (dryRun)')));
  expect(dryRunBranch).toContain('candidates.rows');
  expect(dryRunBranch).toContain('Dry run complete; no records were written.');
  expect(dryRunBranch).not.toMatch(/client\.query\(['"`]\s*(UPDATE|INSERT|DELETE|BEGIN)/i);
  expect(source).toContain("WHERE assessment.\"status\" = 'NEEDS_REVIEW'");
  expect(source).toContain("assessment.\"evidence\" = '[]'::jsonb");
});
