import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { canContact } from '../../backend/src/services/compliance.js';
import { resetDb, installFakes, createUserSession, addLead } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

describe('campaign verification gate', () => {
  it('holds uncertain addresses even with legacy workspace settings', async () => {
    const s = await createUserSession('verified-only@example.test');
    await db().workspace.update({ where: { id: s.workspaceId }, data: { settings: { verificationUnknownPolicy: 'allow' } } });
    for (const status of ['UNVERIFIED', 'UNKNOWN', 'CATCH_ALL', 'RISKY', 'PENDING', 'TEMPORARY_FAILURE'] as const) {
      const lead = await addLead(s.workspaceId, `${status.toLowerCase()}@example.com`, { emailVerificationStatus: status, emailVerifiedAt: null });
      const strict = await canContact(s.workspaceId, lead, {});
      expect(strict.allowed).toBe(false);
      expect(strict.reasons.join(' ')).toMatch(/email not eligible|catch-all domains are blocked/);
    }
  });

  it('still blocks addresses verified as INVALID', async () => {
    const s = await createUserSession('verified-only@example.test');
    const lead = await addLead(s.workspaceId, 'gone@example.com', { emailVerificationStatus: 'INVALID', emailVerifiedAt: new Date() });
    const all = await canContact(s.workspaceId, lead, {});
    expect(all.allowed).toBe(false);
    expect(all.reasons).toContain('email verified as invalid');
  });

  it('defers a soft-bounced mailbox and keeps an opt-out permanent', async () => {
    const s = await createUserSession('soft-bounce@example.test');
    const lead = await addLead(s.workspaceId, 'recipient@example.com');
    expect((await canContact(s.workspaceId, lead, {})).allowed).toBe(true);
    await db().emailEvent.create({ data: { workspaceId: s.workspaceId, leadId: lead.id, type: 'BOUNCED_SOFT', metadata: { recipient: lead.emailNormalized } } });
    expect(await canContact(s.workspaceId, lead, {})).toMatchObject({ allowed: false, retryAt: expect.any(Date), reasons: ['soft bounce cooldown is active'] });
    await db().suppressionEntry.create({ data: { workspaceId: s.workspaceId, type: 'EMAIL', value: lead.emailNormalized, reason: 'UNSUBSCRIBED' } });
    const decision = await canContact(s.workspaceId, lead, {});
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('suppressed (UNSUBSCRIBED)');
    expect(decision).not.toHaveProperty('retryAt');
  });


  it('honors an active global suppression across workspaces', async () => {
    const a = await createUserSession('global-a@example.test');
    const b = await createUserSession('global-b@example.test');
    const email = 'global-block@example.com';
    const leadA = await addLead(a.workspaceId, email);
    const leadB = await addLead(b.workspaceId, email);
    await db().globalEmailSuppression.create({ data: { email, reason: 'Documented global opt-out' } });
    expect((await canContact(a.workspaceId, leadA, {})).reasons).toContain('suppressed (GLOBAL)');
    expect((await canContact(b.workspaceId, leadB, {})).reasons).toContain('suppressed (GLOBAL)');
  });

});
