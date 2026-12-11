import { afterEach, describe, expect, it } from 'vitest';
import { setAdapters, resetAdapters } from '../../backend/src/core/container.js';
import { classifyMailHost, resolveMailHost, resetMailHostCache } from '../../backend/src/services/mail-host.js';
import { bounceFailureClass, hardBounceAction } from '../../backend/src/services/deliverability.js';

const dnsError = (code: string) => Object.assign(new Error(code), { code });

describe('classifyMailHost', () => {
  it('detects Microsoft 365 tenants from their MX hosts', () => {
    expect(classifyMailHost('stoneclinic.com', ['stoneclinic-com.mail.protection.outlook.com'])).toBe('microsoft365');
    expect(classifyMailHost('example.co.uk', ['example-co-uk.mail.protection.outlook.com.'])).toBe('microsoft365');
    expect(classifyMailHost('example.com', ['example-com.l-v1.mx.microsoft'])).toBe('microsoft365');
  });
  it('detects Outlook.com and Hotmail', () => {
    expect(classifyMailHost('hotmail.com', null)).toBe('microsoft_consumer');
    expect(classifyMailHost('hotmail.co.uk', null)).toBe('microsoft_consumer');
    expect(classifyMailHost('custom.org', ['custom-org.olc.protection.outlook.com'])).toBe('microsoft_consumer');
  });
  it('uses SPF only when a security gateway hides the mailbox host', () => {
    expect(classifyMailHost('republic-financial.com', ['d87701a.ess.barracudanetworks.com'], ['v=spf1 include:spf.protection.outlook.com -all'])).toBe('microsoft365');
    expect(classifyMailHost('acme.com', ['mx1.acme.pphosted.com'], ['v=spf1 include:_spf.google.com ~all'])).toBe('other');
    expect(classifyMailHost('acme.com', ['mx.acme.com'], ['v=spf1 include:spf.protection.outlook.com -all'])).toBe('other');
  });
  it('treats Google Workspace and other hosts as non-Microsoft', () => {
    expect(classifyMailHost('gmail.com', ['gmail-smtp-in.l.google.com'])).toBe('other');
    expect(classifyMailHost('acme.com', ['aspmx.l.google.com'])).toBe('other');
    expect(classifyMailHost('acme.com', [])).toBe('none');
    expect(classifyMailHost('acme.com', null)).toBe('unknown');
  });
});

describe('resolveMailHost', () => {
  afterEach(() => { resetAdapters(); resetMailHostCache(); });
  const fake = (mx: Record<string, string[] | string>, txt: Record<string, string[]> = {}) => {
    let mxCalls = 0;
    setAdapters({ dns: {
      async resolveMx(name: string) { mxCalls++; const v = mx[name]; if (v === undefined) throw dnsError('ENOTFOUND'); if (typeof v === 'string') throw dnsError(v); return v.map((exchange, i) => ({ exchange, priority: i })); },
      async resolveTxt(name: string) { const v = txt[name]; if (!v) throw dnsError('ENODATA'); return v.map((r) => [r]); },
    } });
    return () => mxCalls;
  };
  it('looks up MX once per domain and caches the answer', async () => {
    const calls = fake({ 'acme.com': ['acme-com.mail.protection.outlook.com'] });
    expect(await resolveMailHost('acme.com')).toBe('microsoft365');
    expect(await resolveMailHost('ACME.com')).toBe('microsoft365');
    expect(calls()).toBe(1);
  });
  it('checks SPF behind a gateway', async () => {
    fake({ 'bank.com': ['mx.bank.com.iphmx.com'] }, { 'bank.com': ['v=spf1 include:spf.protection.outlook.com ~all', 'google-site-verification=x'] });
    expect(await resolveMailHost('bank.com')).toBe('microsoft365');
  });
  it('separates missing domains from failed lookups', async () => {
    fake({ 'timeout.com': 'ETIMEOUT' });
    expect(await resolveMailHost('nomx.com')).toBe('none');
    expect(await resolveMailHost('timeout.com')).toBe('unknown');
  });
  it('never needs DNS for Microsoft consumer domains', async () => {
    const calls = fake({});
    expect(await resolveMailHost('outlook.com')).toBe('microsoft_consumer');
    expect(calls()).toBe(0);
  });
});

describe('hard bounce handling', () => {
  it('treats a Microsoft 365 edge-blocking rejection as a missing mailbox', () => {
    expect(bounceFailureClass('5.4.1', '550 5.4.1 Recipient address rejected: Access denied. For more information see https://aka.ms/EXOSmtpErrors [CW2PEPF000056BB.GBRP265.PROD.OUTLOOK.COM]')).toBe('INVALID_RECIPIENT');
    expect(bounceFailureClass('5.4.1', '550 5.4.1 Recipient address rejected: Access denied')).toBe('UNKNOWN_RECIPIENT_FAILURE');
  });
  it('suppresses recipient-side failures and only stops the sequence for sender-side ones', () => {
    expect(hardBounceAction('INVALID_RECIPIENT')).toBe('invalidate');
    expect(hardBounceAction('MAILBOX_UNAVAILABLE')).toBe('invalidate');
    expect(hardBounceAction('ROUTING_LOOP')).toBe('suppress');
    expect(hardBounceAction('MAILBOX_FULL')).toBe('suppress');
    expect(hardBounceAction('UNKNOWN_RECIPIENT_FAILURE')).toBe('suppress');
    expect(hardBounceAction('POLICY_REJECTION')).toBe('stop');
    expect(hardBounceAction('AUTHENTICATION_REJECTION')).toBe('stop');
  });
});
