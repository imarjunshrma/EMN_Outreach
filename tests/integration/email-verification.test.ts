import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { createVerification, isSenderIpBlocked } from '../../backend/src/services/first-party-verification.js';
import { verificationDictionaries } from '../../backend/src/services/email-verification-datasets.js';
import { resetDb, installFakes, createUserSession } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

describe('first-party email verification persistence and tenant boundaries', () => {
  it('reuses one queued record for concurrent duplicate requests', async () => {
    const owner = await createUserSession('verify-owner@example.test');
    const results = await Promise.all(Array.from({ length: 8 }, () => createVerification(owner.workspaceId, ' Person@Example.com ')));
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(await db().emailVerification.count({ where: { workspaceId: owner.workspaceId, email: 'person@example.com', provider: 'first-party-dns', rawResult: 'queued' } })).toBe(1);
  });

  it('does not expose another workspace batch through the authenticated API', async () => {
    const owner = await createUserSession('verify-owner@example.test');
    const other = await createUserSession('verify-other@example.test');
    const batch = await db().emailVerificationBatch.create({ data: { workspaceId: owner.workspaceId, total: 1 } });
    await db().emailVerification.create({ data: { workspaceId: owner.workspaceId, batchId: batch.id, email: 'person@example.com', provider: 'first-party-dns', result: 'UNKNOWN', rawResult: 'queued', details: { state: 'QUEUED' } } });
    await expect(db().emailVerification.create({ data: { workspaceId: other.workspaceId, batchId: batch.id, email: 'other@example.com', provider: 'first-party-dns', result: 'UNKNOWN', rawResult: 'queued', details: { state: 'QUEUED' } } })).rejects.toThrow();
    const response = await other.agent.get(`/api/v1/w/${other.workspaceId}/email-verification/batches/${batch.id}`);
    expect(response.status).toBe(404);
  });

  it('groups custom lead verification into a trackable batch with live progress counts', async () => {
    const owner = await createUserSession('verify-owner@example.test');
    const leads = await Promise.all(['a@example.com', 'b@example.com'].map((email) => db().lead.create({ data: { workspaceId: owner.workspaceId, email, emailNormalized: email } })));
    const res = await owner.agent.post(`/api/v1/w/${owner.workspaceId}/enrichment/verify-bulk`).set('x-csrf-token', owner.csrf).send({ leadIds: leads.map((l) => l.id) });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ mode: 'custom', total: 2, queued: 2, cached: 0 });
    const rows = await db().emailVerification.findMany({ where: { workspaceId: owner.workspaceId, batchId: res.body.batchId } });
    expect(rows.map((r) => r.leadId).sort()).toEqual(leads.map((l) => l.id).sort());
    const batch = await owner.agent.get(`/api/v1/w/${owner.workspaceId}/email-verification/batches/${res.body.batchId}`);
    expect(batch.body).toMatchObject({ status: 'PROCESSING', total: 2, processed: 0, fileName: 'Leads selection (2)', summary: { queued: 2, processing: 0, failed: 0, senderBlocked: 0 } });
  });

  it('verifies all matching leads across pages and keeps other workspaces out', async () => {
    const owner = await createUserSession('verify-owner@example.test');
    const other = await createUserSession('verify-other@example.test');
    const matching = Array.from({ length: 51 }, (_, i) => ({
      workspaceId: owner.workspaceId, email: `match-${i}@example.com`, emailNormalized: `match-${i}@example.com`,
    }));
    await db().lead.createMany({ data: [
      ...matching,
      { workspaceId: owner.workspaceId, email: 'outside@example.com', emailNormalized: 'outside@example.com' },
      { workspaceId: other.workspaceId, email: 'match@other.example.com', emailNormalized: 'match@other.example.com' },
    ] });
    const response = await owner.agent.post(`/api/v1/w/${owner.workspaceId}/enrichment/verify-bulk`)
      .set('x-csrf-token', owner.csrf).send({ filters: { q: 'match', verification: 'UNVERIFIED' } });
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ total: 51, queued: 51 });
    const rows = await db().emailVerification.findMany({ where: { batchId: response.body.batchId }, select: { email: true } });
    expect(rows.map(row => row.email).sort()).toEqual(matching.map(row => row.email).sort());
  });

  it('runs a fresh check on forced retry instead of copying the cached result into the batch', async () => {
    const owner = await createUserSession('verify-owner@example.test');
    const lead = await db().lead.create({ data: { workspaceId: owner.workspaceId, email: 'c@example.com', emailNormalized: 'c@example.com' } });
    const first = await owner.agent.post(`/api/v1/w/${owner.workspaceId}/enrichment/verify-bulk`).set('x-csrf-token', owner.csrf).send({ leadIds: [lead.id] });
    // Simulate the worker finishing the first check (cache hits require the current dataset version).
    const { datasetVersion } = await verificationDictionaries(owner.workspaceId, false, null);
    await db().emailVerification.updateMany({ where: { batchId: first.body.batchId }, data: { rawResult: '{}', result: 'UNKNOWN', details: { state: 'COMPLETE', datasetVersion }, expiresAt: new Date(Date.now() + 86_400_000) } });
    const cachedRun = await owner.agent.post(`/api/v1/w/${owner.workspaceId}/enrichment/verify-bulk`).set('x-csrf-token', owner.csrf).send({ leadIds: [lead.id] });
    expect(cachedRun.body).toMatchObject({ queued: 0, cached: 1 });
    const retry = await owner.agent.post(`/api/v1/w/${owner.workspaceId}/enrichment/verify-bulk`).set('x-csrf-token', owner.csrf).send({ leadIds: [lead.id], force: true });
    expect(retry.body).toMatchObject({ queued: 1, cached: 0 });
  });
});

describe('sender IP blocklist detection', () => {
  it('recognises rejections aimed at the probing server rather than the mailbox', () => {
    expect(isSenderIpBlocked('550 5.7.1 Service unavailable, Client host [223.181.44.99] blocked using Spamhaus.')).toBe(true);
    expect(isSenderIpBlocked('554 5.7.1 Service unavailable; Client host [1.2.3.4] blocked using pbl.spamhaus.org; Listed by PBL')).toBe(true);
    expect(isSenderIpBlocked('550 5.7.1 client [1.2.3.4] blocked using Proofpoint Dynamic Reputation')).toBe(true);
    expect(isSenderIpBlocked('550 5.1.1 The email account that you tried to reach does not exist')).toBe(false);
    expect(isSenderIpBlocked(undefined)).toBe(false);
  });
});
