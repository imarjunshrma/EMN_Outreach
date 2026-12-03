import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Resolver } from 'node:dns/promises';

// The mail-server conversation is replaced with fakes: nothing connects to any real server.
vi.mock('../../integrations/src/email-verification-smtp.js', async (original) => ({
  ...(await original<typeof import('../../integrations/src/email-verification-smtp.js')>()),
  probeRecipientSmtp: vi.fn(),
  diagnoseSmtpConnectivity: vi.fn(),
}));

import { db } from '../../backend/src/core/db.js';
import { redis } from '../../backend/src/core/redis.js';
import { config, loadConfig, setConfigForTests } from '../../backend/src/core/config.js';
import * as smtp from '../../integrations/src/email-verification-smtp.js';
import { createVerification, processFirstPartyVerification, SERVER_PORT_25_BLOCKED } from '../../backend/src/services/first-party-verification.js';
import { resetDb, installFakes, createUserSession, addLead } from '../helpers/harness.js';

const original = config();
async function workspaceWithProbe() {
  const s = await createUserSession('egress@fixture.example');
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: s.workspaceId } });
  await db().workspace.update({ where: { id: s.workspaceId }, data: { settings: { ...(ws.settings as object), verificationSmtpProbeEnabled: true, verificationSmtpMailFrom: 'verify@ourco.example' } } });
  return s;
}

beforeEach(async () => {
  await resetDb(); installFakes();
  setConfigForTests(loadConfig({ EMAIL_VERIFY_SMTP_ENABLED: 'true', EMAIL_VERIFY_CATCH_ALL_ENABLED: 'true' }));
  await redis().del('email-verify-egress');
  vi.spyOn(Resolver.prototype, 'resolveMx').mockResolvedValue([{ exchange: 'mx.good.test', priority: 10 }]);
  vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['93.184.216.34'] as never);
  vi.spyOn(Resolver.prototype, 'resolve6').mockRejectedValue(Object.assign(new Error('none'), { code: 'ENODATA' }) as never);
  vi.mocked(smtp.probeRecipientSmtp).mockResolvedValue({ classification: 'CONNECTION_TIMEOUT', durationMs: 5000, reason: 'Connection timed out' });
});
afterEach(() => { setConfigForTests(original); vi.restoreAllMocks(); });

describe('verification when the mail server cannot be reached', () => {
  it('finishes at once with a clear reason when this server cannot use port 25 at all', async () => {
    const s = await workspaceWithProbe();
    const lead = await addLead(s.workspaceId, 'jane@good.test');
    vi.mocked(smtp.diagnoseSmtpConnectivity).mockResolvedValue({ status: 'UNAVAILABLE', stages: { dns: true, tcp: false, greeting: false, ehlo: false, startTls: 'NOT_CHECKED' }, durationMs: 5000, message: 'blocked' });
    const v = await createVerification(s.workspaceId, 'jane@good.test', { leadId: lead.id });
    const result = await processFirstPartyVerification(s.workspaceId, v.id);
    expect(result).toMatchObject({ result: 'UNKNOWN' });
    const row = await db().emailVerification.findUniqueOrThrow({ where: { id: v.id } });
    expect(row.details).toMatchObject({ state: 'COMPLETE', smtp: { classification: 'SMTP_UNAVAILABLE', reason: SERVER_PORT_25_BLOCKED } });
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ emailVerificationStatus: 'UNKNOWN' });
    // The server check is remembered, so the next address does not test port 25 again.
    const second = await createVerification(s.workspaceId, 'bob@good.test');
    await processFirstPartyVerification(s.workspaceId, second.id);
    expect(smtp.diagnoseSmtpConnectivity).toHaveBeenCalledTimes(1);
  });

  it('retries when only the prospect server timed out, and records why and when', async () => {
    const s = await workspaceWithProbe();
    vi.mocked(smtp.diagnoseSmtpConnectivity).mockResolvedValue({ status: 'CONNECTED', stages: { dns: true, tcp: true, greeting: true, ehlo: true, startTls: 'NOT_ADVERTISED' }, mx: 'mx.ourco.example', responseCode: 250, durationMs: 40, message: 'ok' });
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    const before = Date.now();
    await expect(processFirstPartyVerification(s.workspaceId, v.id)).rejects.toThrow(/scheduled retry 2/);
    const row = await db().emailVerification.findUniqueOrThrow({ where: { id: v.id } });
    const d = row.details as { state: string; attempt: number; maxAttempts: number; retryReason: string; nextRetryAt: string };
    expect(row.rawResult).toBe('queued');
    expect(d).toMatchObject({ state: 'RETRYING', attempt: 1, maxAttempts: 4 });
    expect(d.retryReason).toContain('CONNECTION_TIMEOUT');
    const wait = new Date(d.nextRetryAt).getTime() - before;
    expect(wait).toBeGreaterThanOrEqual(config().EMAIL_VERIFY_RETRY_DELAYS_MS[0] - 1000);
    expect(wait).toBeLessThan(config().EMAIL_VERIFY_RETRY_DELAYS_MS[0] + 60_000);
  });
});
