import { beforeEach, describe, expect, it } from 'vitest';
import { canContact } from '../../backend/src/services/compliance.js';
import { resetDb, installFakes, createUserSession, addLead } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

describe('campaign "only verified addresses" setting', () => {
  it('holds unverified and UNKNOWN addresses only when the campaign requires verification', async () => {
    const s = await createUserSession('verified-only@example.test');
    for (const status of ['UNVERIFIED', 'UNKNOWN', 'RISKY'] as const) {
      const lead = await addLead(s.workspaceId, `${status.toLowerCase()}@example.com`, { emailVerificationStatus: status, emailVerifiedAt: null });
      const strict = await canContact(s.workspaceId, lead, { requireVerified: true });
      expect(strict.reasons.some((r) => r.includes('not eligible for sending'))).toBe(true);
      const all = await canContact(s.workspaceId, lead, { requireVerified: false });
      expect(all.reasons.filter((r) => r.includes('email'))).toEqual([]);
    }
  });

  it('still blocks addresses verified as INVALID when sending to all', async () => {
    const s = await createUserSession('verified-only@example.test');
    const lead = await addLead(s.workspaceId, 'gone@example.com', { emailVerificationStatus: 'INVALID', emailVerifiedAt: new Date() });
    const all = await canContact(s.workspaceId, lead, { requireVerified: false });
    expect(all.allowed).toBe(false);
    expect(all.reasons).toContain('email verified as invalid');
  });
});
