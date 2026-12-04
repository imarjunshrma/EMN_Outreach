import { describe, expect, it } from 'vitest';
import { checkWithReacher, interpretReacher, reacherStatus, ReacherServiceError, REACHER_IP_BLOCKED, type ReacherResponse } from '../../integrations/src/email-verification-reacher.js';

const ok = (smtp: NonNullable<ReacherResponse['smtp']>, extra: Partial<ReacherResponse> = {}): ReacherResponse => ({
  input: 'jane@acme.test', is_reachable: 'safe', syntax: { is_valid_syntax: true },
  misc: { is_disposable: false, is_role_account: false }, mx: { accepts_mail: true, records: ['mx.acme.test.'] }, smtp, ...extra,
});
const smtpOk = { can_connect_smtp: true, has_full_inbox: false, is_catch_all: false, is_deliverable: true, is_disabled: false };

const fakeFetch = (status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}) => (async (url: string, init?: RequestInit) => {
  seen.url = url; seen.init = init;
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}) as unknown as typeof fetch;

describe('interpretReacher', () => {
  it('maps a confirmed mailbox to VALID with not-catch-all evidence', () => {
    const v = interpretReacher(ok(smtpOk), 120);
    expect(v.status).toBe('VALID');
    expect(v.catchAll?.status).toBe('NOT_CATCH_ALL');
    expect(v.transient).toBe(false);
    expect(v.smtp.durationMs).toBe(120);
  });

  it('maps a rejected mailbox to INVALID', () => {
    expect(interpretReacher(ok({ ...smtpOk, is_deliverable: false }, { is_reachable: 'invalid' }), 1).status).toBe('INVALID');
    expect(interpretReacher(ok({ ...smtpOk, is_disabled: true }, { is_reachable: 'invalid' }), 1).status).toBe('INVALID');
  });

  it('maps catch-all domains to CATCH_ALL even when the address is accepted', () => {
    const v = interpretReacher(ok({ ...smtpOk, is_catch_all: true }, { is_reachable: 'risky' }), 1);
    expect(v.status).toBe('CATCH_ALL');
    expect(v.catchAll?.status).toBe('SUSPECTED');
  });

  it('keeps a full inbox UNKNOWN rather than VALID', () => {
    expect(interpretReacher(ok({ ...smtpOk, has_full_inbox: true }, { is_reachable: 'risky' }), 1).status).toBe('UNKNOWN');
  });

  it('treats timeouts and refused connections as temporary', () => {
    const timeout = interpretReacher(ok({ error: { type: 'Timeout', message: { secs: 20, nanos: 0 } } }, { is_reachable: 'unknown' }), 1);
    expect(timeout).toMatchObject({ status: 'UNKNOWN', transient: true });
    expect(timeout.smtp.classification).toBe('CONNECTION_TIMEOUT');
    const refused = interpretReacher(ok({ error: { type: 'IOError', message: 'Connection refused (os error 111)' } }, { is_reachable: 'unknown' }), 1);
    expect(refused).toMatchObject({ status: 'UNKNOWN', transient: true });
  });

  it('explains a blocklisted verifier IP instead of blaming the mailbox', () => {
    const v = interpretReacher(ok({ error: { type: 'AsyncSmtpError', message: 'permanent: 5.7.1 Service unavailable; Client host blocked using Spamhaus' }, description: 'IpBlacklisted' }, { is_reachable: 'unknown' }), 1);
    expect(v.status).toBe('UNKNOWN');
    expect(v.transient).toBe(false);
    expect(v.smtp.reason).toBe(REACHER_IP_BLOCKED);
  });

  it('never trusts an "invalid" verdict that comes from Reacher failing to find mail servers', () => {
    // The exact reply real Reacher 0.11.11 gives when its own DNS lookup returns nothing.
    const v = interpretReacher({ is_reachable: 'invalid', syntax: { is_valid_syntax: true }, mx: { accepts_mail: false, records: [] },
      misc: { is_disposable: false, is_role_account: false },
      smtp: { can_connect_smtp: false, has_full_inbox: false, is_catch_all: false, is_deliverable: false, is_disabled: false } }, 1);
    expect(v).toMatchObject({ status: 'UNKNOWN', transient: true });
  });

  it('marks bad syntax INVALID', () => {
    expect(interpretReacher({ is_reachable: 'invalid', syntax: { is_valid_syntax: false } }, 1).status).toBe('INVALID');
  });
});

describe('checkWithReacher', () => {
  const cfg = { url: 'http://127.0.0.1:8080', secret: 's3cret', timeoutMs: 5000 };

  it('posts to /v1/check_email with the secret and sender', async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    const v = await checkWithReacher('jane@acme.test', { ...cfg, fetchImpl: fakeFetch(200, ok(smtpOk), seen) }, { fromEmail: 'verify@me.test', helloName: 'mail.me.test' });
    expect(v.status).toBe('VALID');
    expect(seen.url).toBe('http://127.0.0.1:8080/v1/check_email');
    expect((seen.init?.headers as Record<string, string>)['x-reacher-secret']).toBe('s3cret');
    expect(JSON.parse(String(seen.init?.body))).toEqual({ to_email: 'jane@acme.test', from_email: 'verify@me.test', hello_name: 'mail.me.test' });
  });

  it('reports service problems as ReacherServiceError', async () => {
    await expect(checkWithReacher('a@b.test', { ...cfg, fetchImpl: fakeFetch(429, { error: 'Rate limit per minute exceeded, please wait 29.4s' }) })).rejects.toMatchObject({ status: 429, retryAfterSeconds: 30 });
    await expect(checkWithReacher('a@b.test', { ...cfg, fetchImpl: fakeFetch(400, 'Invalid request header "x-reacher-secret"') })).rejects.toThrow(/secret/);
    await expect(checkWithReacher('a@b.test', { ...cfg, fetchImpl: fakeFetch(200, 'not json') })).rejects.toBeInstanceOf(ReacherServiceError);
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(checkWithReacher('a@b.test', { ...cfg, fetchImpl: down })).rejects.toThrow(/Cannot reach Reacher/);
  });

  it('reports status without throwing', async () => {
    expect(await reacherStatus({ ...cfg, fetchImpl: fakeFetch(200, '0.11.11') })).toMatchObject({ reachable: true, version: '0.11.11' });
    expect(await reacherStatus({ ...cfg, fetchImpl: fakeFetch(503, 'down') })).toMatchObject({ reachable: false, error: 'HTTP 503' });
  });
});
