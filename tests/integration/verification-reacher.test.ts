import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Resolver } from 'node:dns/promises';

// The built-in probe must not run when Reacher is selected; it is replaced with a spy.
vi.mock('../../integrations/src/email-verification-smtp.js', async (original) => ({
  ...(await original<typeof import('../../integrations/src/email-verification-smtp.js')>()),
  probeRecipientSmtp: vi.fn(),
  diagnoseSmtpConnectivity: vi.fn(),
}));

import { db } from '../../backend/src/core/db.js';
import { config, loadConfig, setConfigForTests } from '../../backend/src/core/config.js';
import * as smtp from '../../integrations/src/email-verification-smtp.js';
import { createVerification, processFirstPartyVerification } from '../../backend/src/services/first-party-verification.js';
import { resetDb, installFakes, createUserSession, addLead } from '../helpers/harness.js';
import { JobThrottledError } from '../../backend/src/core/job-throttle.js';
import { processorFor } from '../../worker/src/processors.js';
import { QUEUES } from '../../backend/src/core/queues.js';
import { DelayedError, type Job } from 'bullmq';

// A stand-in Reacher on loopback: answers per address, and records what Outvexa sent.
type Reply = { status: number; body: unknown };
const replies = new Map<string, Reply>();
const received: Array<{ path?: string; secret?: string; body: Record<string, string> }> = [];
let server: Server;
let url = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/version') { res.end('0.11.11'); return; }
      const body = JSON.parse(raw || '{}') as Record<string, string>;
      received.push({ path: req.url, secret: req.headers['x-reacher-secret'] as string | undefined, body });
      const r = replies.get(body.to_email) ?? { status: 500, body: { error: 'no reply set' } };
      res.statusCode = r.status;
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

const answer = (email: string, smtpPart: unknown, isReachable = 'safe'): Reply => ({ status: 200, body: {
  input: email, is_reachable: isReachable, syntax: { is_valid_syntax: true, address: email },
  misc: { is_disposable: false, is_role_account: false }, mx: { accepts_mail: true, records: ['mx.good.test.'] }, smtp: smtpPart,
} });
const smtpOk = { can_connect_smtp: true, has_full_inbox: false, is_catch_all: false, is_deliverable: true, is_disabled: false };

const original = config();
async function workspace(engine: 'reacher' | 'builtin' = 'reacher') {
  const s = await createUserSession('reacher@fixture.example');
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: s.workspaceId } });
  await db().workspace.update({ where: { id: s.workspaceId }, data: { settings: { ...(ws.settings as object), verificationEngine: engine, verificationSmtpMailFrom: 'verify@ourco.example' } } });
  return s;
}

beforeEach(async () => {
  await resetDb(); installFakes();
  replies.clear(); received.length = 0;
  setConfigForTests(loadConfig({ REACHER_URL: url, RCH__HEADER_SECRET: 'shared-secret' }));
  vi.spyOn(Resolver.prototype, 'resolveMx').mockResolvedValue([{ exchange: 'mx.good.test', priority: 10 }]);
  vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['93.184.216.34'] as never);
  vi.spyOn(Resolver.prototype, 'resolve6').mockRejectedValue(Object.assign(new Error('none'), { code: 'ENODATA' }) as never);
});
afterEach(() => { setConfigForTests(original); vi.restoreAllMocks(); });

describe('verification through a self-hosted Reacher', () => {
  it('marks a confirmed mailbox VALID, updates the lead and sends the secret and sender', async () => {
    const s = await workspace();
    const lead = await addLead(s.workspaceId, 'jane@good.test');
    replies.set('jane@good.test', answer('jane@good.test', smtpOk));
    const v = await createVerification(s.workspaceId, 'jane@good.test', { leadId: lead.id });
    expect(await processFirstPartyVerification(s.workspaceId, v.id)).toMatchObject({ result: 'VALID' });
    expect(received).toEqual([{ path: '/v1/check_email', secret: 'shared-secret', body: { to_email: 'jane@good.test', from_email: 'verify@ourco.example' } }]);
    expect(smtp.probeRecipientSmtp).not.toHaveBeenCalled();
    const row = await db().emailVerification.findUniqueOrThrow({ where: { id: v.id } });
    expect(row.details).toMatchObject({ state: 'COMPLETE', engine: 'reacher', reacher: { isReachable: 'safe' }, catchAll: { status: 'NOT_CATCH_ALL' } });
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ emailVerificationStatus: 'VALID' });
  });

  it('marks a missing mailbox INVALID and a catch-all domain CATCH_ALL', async () => {
    const s = await workspace();
    replies.set('gone@good.test', answer('gone@good.test', { ...smtpOk, is_deliverable: false }, 'invalid'));
    replies.set('any@good.test', answer('any@good.test', { ...smtpOk, is_catch_all: true }, 'risky'));
    const gone = await createVerification(s.workspaceId, 'gone@good.test');
    const any = await createVerification(s.workspaceId, 'any@good.test');
    expect(await processFirstPartyVerification(s.workspaceId, gone.id)).toMatchObject({ result: 'INVALID' });
    expect(await processFirstPartyVerification(s.workspaceId, any.id)).toMatchObject({ result: 'CATCH_ALL' });
  });

  it('treats a Reacher 429 as a speed limit: waits without using an attempt', async () => {
    const s = await workspace();
    replies.set('jane@good.test', { status: 429, body: { error: 'Rate limit per minute exceeded, please wait 20.1s' } });
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    const err = await processFirstPartyVerification(s.workspaceId, v.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobThrottledError);
    expect((err as JobThrottledError).waitMs).toBeGreaterThanOrEqual(21_000);
    expect((err as JobThrottledError).waitMs).toBeLessThan(27_000);
  });

  it('paces itself to RCH__THROTTLE__MAX_REQUESTS_PER_MINUTE so Reacher never has to refuse', async () => {
    setConfigForTests(loadConfig({ REACHER_URL: url, RCH__HEADER_SECRET: 'shared-secret', RCH__THROTTLE__MAX_REQUESTS_PER_MINUTE: '2' }));
    const s = await workspace();
    for (const e of ['a@good.test', 'b@other.test', 'c@third.test']) replies.set(e, answer(e, smtpOk));
    const ids = await Promise.all(['a@good.test', 'b@other.test', 'c@third.test'].map((e) => createVerification(s.workspaceId, e)));
    const results = await Promise.all(ids.map((v) => processFirstPartyVerification(s.workspaceId, v.id).then(() => 'done', (e: unknown) => e instanceof JobThrottledError ? 'waiting' : 'failed')));
    expect(results.sort()).toEqual(['done', 'done', 'waiting']);
    expect(received).toHaveLength(2);
  });

  it('keeps the address waiting and retries when Reacher itself is down', async () => {
    const s = await workspace();
    replies.set('jane@good.test', { status: 502, body: 'bad gateway' });
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    await expect(processFirstPartyVerification(s.workspaceId, v.id)).rejects.toThrow(/scheduled retry 2/);
    const row = await db().emailVerification.findUniqueOrThrow({ where: { id: v.id } });
    expect(row.rawResult).toBe('queued');
    expect((row.details as { state: string }).state).toBe('RETRYING');
    expect((row.details as { retryReason: string }).retryReason).toMatch(/Reacher returned HTTP 502/);
  });

  it('worker: a throttled check is delayed and put back in the queue without using an attempt', async () => {
    const s = await workspace();
    replies.set('jane@good.test', { status: 429, body: { error: 'Rate limit per minute exceeded, please wait 20.1s' } });
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    const moveToDelayed = vi.fn(async () => undefined);
    const job = { id: 'j1', name: 'verify.address', data: { workspaceId: s.workspaceId, verificationId: v.id }, attemptsMade: 0, stalledCounter: 0, opts: { attempts: 4 }, moveToDelayed } as unknown as Job;
    await expect(processorFor(QUEUES.verify)(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
    const row = await db().emailVerification.findUniqueOrThrow({ where: { id: v.id } });
    expect(row.rawResult).toBe('queued');
    expect(row.result).toBe('PENDING');
  });

  it('retries a mail-server timeout reported by Reacher', async () => {
    const s = await workspace();
    replies.set('slow@good.test', answer('slow@good.test', { error: { type: 'Timeout', message: { secs: 20, nanos: 0 } } }, 'unknown'));
    const v = await createVerification(s.workspaceId, 'slow@good.test');
    await expect(processFirstPartyVerification(s.workspaceId, v.id)).rejects.toThrow(/CONNECTION_TIMEOUT/);
  });

  it('never calls Reacher for an address with no mail server', async () => {
    const s = await workspace();
    vi.spyOn(Resolver.prototype, 'resolveMx').mockRejectedValue(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }) as never);
    vi.spyOn(Resolver.prototype, 'resolve4').mockRejectedValue(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }) as never);
    const v = await createVerification(s.workspaceId, 'jane@nowhere.test');
    expect(await processFirstPartyVerification(s.workspaceId, v.id)).toMatchObject({ result: 'INVALID' });
    expect(received).toHaveLength(0);
  });

  it('says clearly when Reacher is selected but the server has no REACHER_URL', async () => {
    setConfigForTests(loadConfig({}));
    const s = await workspace();
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    const r = await processFirstPartyVerification(s.workspaceId, v.id);
    expect(r).toMatchObject({ result: 'UNKNOWN' });
    expect((r as { details: { smtp: { reason: string } } }).details.smtp.reason).toMatch(/REACHER_URL is not set/);
    expect(received).toHaveLength(0);
  });

  it('leaves the built-in engine unchanged when Reacher is not selected', async () => {
    const s = await workspace('builtin');
    const v = await createVerification(s.workspaceId, 'jane@good.test');
    await processFirstPartyVerification(s.workspaceId, v.id);
    expect(received).toHaveLength(0);
  });

  it('serves the status route (not shadowed by /email-verification/:id) and reports the live service', async () => {
    const s = await workspace();
    const res = await s.agent.get(`/api/v1/w/${s.workspaceId}/email-verification/reacher`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, selected: true, secretConfigured: true, reachable: true, version: '0.11.11' });
    setConfigForTests(loadConfig({}));
    const off = await s.agent.get(`/api/v1/w/${s.workspaceId}/email-verification/reacher`);
    expect(off.body).toMatchObject({ configured: false, reachable: false });
  });
});

