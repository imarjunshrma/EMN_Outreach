import { describe, expect, it, vi } from 'vitest';
import { MailsSoProvider } from '../../integrations/src/providers/extra.js';

describe('mails.so validation', () => {
  it.each([
    [{ result: 'deliverable', reason: 'accepted_email', isv_nocatchall: true }, 'VALID'],
    [{ result: 'deliverable', reason: 'accepted_email' }, 'UNKNOWN'],
    [{ result: 'risky', reason: 'catch_all' }, 'CATCH_ALL'],
    [{ result: 'undeliverable', reason: 'rejected_email' }, 'INVALID'],
    [{ result: 'undeliverable', reason: 'timeout' }, 'UNKNOWN'],
  ])('maps %j to %s', async (data, result) => {
    const request = vi.fn(async (_url: string | URL, _init?: RequestInit) => Response.json({ data, error: null }));
    const verifier = new MailsSoProvider(request);
    await expect(verifier.verify('test-token', 'test+label@example.com')).resolves.toMatchObject({ result });
    const [url, init] = request.mock.calls[0];
    expect(new URL(url).origin + new URL(url).pathname).toBe('https://api.mails.so/v1/validate');
    expect(new URL(url).searchParams.get('email')).toBe('test+label@example.com');
    expect(init).toMatchObject({ method: 'GET', headers: { 'x-mails-api-key': 'test-token' } });
  });

  it.each([401, 429, 503])('reports HTTP %s once without retrying a potentially billable request', async (status) => {
    const request = vi.fn(async () => Response.json({ message: 'echoed-test-token' }, { status }));
    await expect(new MailsSoProvider(request).verify('echoed-test-token', 'test@example.com')).rejects.toThrow(`[mailsso] HTTP ${status}`);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
