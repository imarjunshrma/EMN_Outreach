import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkSpf, spfAuthorises, validateDkimRecord, verifyDkimRequirement, type DnsLike } from '../../integrations/src/research/dns.js';
import { evaluateDkim, requirementPasses, selectorFrom, spfSuggestion, PROPAGATION_WINDOW_MS } from '../../backend/src/services/domain-auth.js';
import { DOMAIN_AUTH_PROFILES } from '../../shared/src/provider-registry.js';

const rsaKey = (bits = 2048) => generateKeyPairSync('rsa', { modulusLength: bits }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const ed25519Key = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const KEY_A = rsaKey();
const KEY_B = rsaKey();

/** A resolver built from plain maps. `fail` maps a name to a resolver error code (ETIMEOUT, ESERVFAIL...). */
function resolver(txt: Record<string, string[]>, cname: Record<string, string> = {}, fail: Record<string, string> = {}): DnsLike {
  const err = (code: string) => Object.assign(new Error(code), { code });
  return {
    async resolveTxt(name) { if (fail[name]) throw err(fail[name]); const target = cname[name]; const rows = txt[name] ?? (target ? txt[target] : undefined); if (!rows) throw err('ENOTFOUND'); return rows.map(r => [r.slice(0, 255), r.slice(255)].filter(Boolean)); },
    async resolveMx() { return [{ exchange: 'mx.example.net', priority: 10 }]; },
    async resolveCname(name) { if (fail[name]) throw err(fail[name]); if (!cname[name]) throw err(txt[name] ? 'ENODATA' : 'ENOTFOUND'); return [`${cname[name]}.`]; },
  };
}
const MAILPOOL_HOST = 'qbm261121295._domainkey.elitegrowthnetworks.com';

describe('DKIM record verification', () => {
  it('verifies the Mailpool selector qbm261121295 from its exact host, split across TXT strings', async () => {
    const r = await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({ [MAILPOOL_HOST]: [`v=DKIM1; k=rsa; p=${KEY_A}`] }));
    expect(r).toMatchObject({ outcome: 'VERIFIED', keyBits: 2048, error: null });
  });

  it('compares the published key with the provider key when one is known', async () => {
    const dns = resolver({ [MAILPOOL_HOST]: [`v=DKIM1; k=rsa; p=${KEY_A}`] });
    expect((await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: `v=DKIM1; k=rsa; p=${KEY_A}` }, dns)).outcome).toBe('VERIFIED');
    expect(await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: KEY_B }, dns)).toMatchObject({ outcome: 'MISMATCH', error: expect.stringMatching(/differs/) });
  });

  it.each([
    ['a placeholder key', 'v=DKIM1; k=rsa; p=abc', /not valid base64|could not be decoded/],
    ['a truncated key', `v=DKIM1; k=rsa; p=${KEY_A.slice(0, 80)}`, /could not be decoded/],
    ['a revoked key', 'v=DKIM1; k=rsa; p=', /revoked/],
    ['a weak 512-bit key', `v=DKIM1; k=rsa; p=${rsaKey(512)}`, /512 bits/],
    ['an unsupported version', `v=DKIM2; k=rsa; p=${KEY_A}`, /version/],
    ['an unsupported key type', `v=DKIM1; k=dsa; p=${KEY_A}`, /key type/],
  ])('rejects %s', async (_label, record, reason) => {
    const r = await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({ [MAILPOOL_HOST]: [record] }));
    expect(r.outcome).toBe('INVALID_RECORD');
    expect(r.error).toMatch(reason);
  });

  it('never accepts an arbitrary TXT record or two competing keys at the selector', async () => {
    expect((await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({ [MAILPOOL_HOST]: ['google-site-verification=abc'] }))).outcome).toBe('INVALID_RECORD');
    expect(await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({ [MAILPOOL_HOST]: [`v=DKIM1; p=${KEY_A}`, `v=DKIM1; p=${KEY_B}`] })))
      .toMatchObject({ outcome: 'INVALID_RECORD', error: expect.stringMatching(/2 DKIM records/) });
  });

  it('accepts Ed25519 keys', () => {
    expect(validateDkimRecord(`v=DKIM1; k=ed25519; p=${ed25519Key()}`)).toMatchObject({ ok: true, keyType: 'ed25519' });
  });

  it('separates a missing record from a resolver failure', async () => {
    const missing = await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({}));
    expect(missing.outcome).toBe('MISSING');
    for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']) {
      const failed = await verifyDkimRequirement({ hostname: MAILPOOL_HOST, recordType: 'TXT', expectedValue: null }, resolver({}, {}, { [MAILPOOL_HOST]: code }));
      expect(failed).toMatchObject({ outcome: 'LOOKUP_FAILED', error: expect.stringContaining(code) });
    }
  });

  it('follows Microsoft 365 CNAME selectors and validates the key at the target', async () => {
    const host = 'selector1._domainkey.ourco.com';
    const target = 'selector1-ourco-com._domainkey.ourco.onmicrosoft.com';
    const dns = resolver({ [target]: [`v=DKIM1; k=rsa; p=${KEY_A}`] }, { [host]: target });
    expect(await verifyDkimRequirement({ hostname: host, recordType: 'CNAME', expectedValue: null }, dns)).toMatchObject({ outcome: 'VERIFIED', observed: expect.stringContaining(target) });
    expect(await verifyDkimRequirement({ hostname: host, recordType: 'CNAME', expectedValue: target }, dns)).toMatchObject({ outcome: 'VERIFIED' });
    expect(await verifyDkimRequirement({ hostname: host, recordType: 'CNAME', expectedValue: 'selector1-other._domainkey.other.onmicrosoft.com' }, dns)).toMatchObject({ outcome: 'MISMATCH' });
    expect(await verifyDkimRequirement({ hostname: host, recordType: 'CNAME', expectedValue: null }, resolver({}, { [host]: target })))
      .toMatchObject({ outcome: 'MISSING', error: expect.stringMatching(/Enable DKIM signing/) });
    expect(await verifyDkimRequirement({ hostname: host, recordType: 'CNAME', expectedValue: null }, resolver({ [host]: [`v=DKIM1; p=${KEY_A}`] })))
      .toMatchObject({ outcome: 'MISMATCH', error: expect.stringMatching(/expects a CNAME/) });
  });
});

describe('SPF verification', () => {
  it('finds provider mechanisms through nested includes and enforces a single record', async () => {
    const dns = resolver({ 'ourco.com': ['v=spf1 include:spf.relay.example ~all'], 'spf.relay.example': ['v=spf1 include:_spf.google.com ip4:203.0.113.5 -all'] });
    const spf = await checkSpf('ourco.com', dns);
    expect(spf.status).toBe('PASS');
    expect(spfAuthorises(spf, 'include:_spf.google.com')).toBe(true);
    expect(spfAuthorises(spf, 'ip4:203.0.113.5')).toBe(true);
    expect(spfAuthorises(spf, 'include:spf.protection.outlook.com')).toBe(false);
    const duplicate = await checkSpf('ourco.com', resolver({ 'ourco.com': ['v=spf1 include:_spf.google.com ~all', 'v=spf1 include:mailpool.example ~all'] }));
    expect(duplicate).toMatchObject({ status: 'FAIL', issues: [expect.objectContaining({ code: 'SPF_MULTIPLE' })] });
    expect(await checkSpf('ourco.com', resolver({}, {}, { 'ourco.com': 'ETIMEOUT' }))).toMatchObject({ status: 'UNKNOWN', lookupFailed: true });
    const redirected = await checkSpf('ourco.com', resolver({ 'ourco.com': ['v=spf1 redirect=_spf.provider.example'], '_spf.provider.example': ['v=spf1 include:spf.mailpool-fixture.example -all'] }));
    expect(spfAuthorises(redirected, 'include:spf.mailpool-fixture.example')).toBe(true);
  });

  it('suggests one merged record and never a second SPF record', () => {
    expect(spfSuggestion('v=spf1 include:_spf.google.com -all', ['include:_spf.google.com', 'include:spf.mailpool.example'])).toMatchObject({
      record: 'v=spf1 include:_spf.google.com include:spf.mailpool.example -all', missing: ['include:spf.mailpool.example'], note: expect.stringMatching(/Replace the existing SPF record/),
    });
    expect(spfSuggestion('v=spf1 a -all | v=spf1 mx -all', ['include:x.example'])).toMatchObject({ record: null, note: expect.stringMatching(/Merge them/) });
  });
});

describe('provider-aware DKIM verdict', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  let n = 0;
  const req = (over: Record<string, unknown>) => ({
    id: `r${++n}`, workspaceId: 'w', domainId: 'd', provider: 'mailpool', purpose: 'DKIM', recordType: 'TXT', hostname: `s${n}._domainkey.ourco.com`, matchKey: `s${n}`, selector: `s${n}`,
    expectedValue: null, required: true, source: 'ADMIN', sourceVersion: null, status: 'VERIFIED', observedValue: null, lastError: null, lastCheckedAt: now, verifiedAt: now,
    configuredAt: new Date(now.getTime() - 86_400_000), createdAt: now, updatedAt: now, ...over,
  }) as Parameters<typeof evaluateDkim>[1][number];

  it('reports missing provider configuration instead of a generic DKIM failure', () => {
    expect(evaluateDkim('ourco.com', [], ['mailpool'], now)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_MISSING', reason: expect.stringMatching(/^Mailpool DKIM configuration missing for ourco.com/) });
    expect(evaluateDkim('ourco.com', [], [null], now)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_MISSING', reason: expect.stringMatching(/no sending provider selected/) });
  });

  it('keeps legacy any-selector semantics only until explicit configuration exists', () => {
    const legacy = req({ provider: 'legacy', source: 'LEGACY_SELECTOR', required: false });
    expect(evaluateDkim('ourco.com', [legacy], ['google_workspace'], now)).toMatchObject({ ok: true, code: 'LEGACY_SELECTOR_VERIFIED' });
    expect(evaluateDkim('ourco.com', [legacy, req({ provider: 'google_workspace', status: 'RECORD_MISSING', verifiedAt: null, lastError: 'No TXT record.' })], ['google_workspace'], now))
      .toMatchObject({ ok: false, code: 'DNS_RECORD_MISSING' });
  });

  it('requires every provider on a multi-provider domain and never lets one provider cover another', () => {
    const google = req({ provider: 'google_workspace' });
    const mailpool = req({ provider: 'mailpool', status: 'INVALID_RECORD', verifiedAt: null, lastError: 'The DKIM key is revoked (p= is empty).' });
    const verdict = evaluateDkim('ourco.com', [google, mailpool], ['google_workspace', 'mailpool'], now);
    expect(verdict).toMatchObject({ ok: false, code: 'INVALID_DKIM_KEY', reason: expect.stringMatching(/^Mailpool DKIM .*revoked/) });
    expect(verdict.providers.find(p => p.provider === 'google_workspace')).toMatchObject({ ok: true });
    expect(evaluateDkim('ourco.com', [google], ['google_workspace', 'mailpool'], now)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_MISSING', reason: expect.stringMatching(/Mailpool DKIM configuration missing/) });
  });

  it('supports key rotation: required selectors must all verify, optional ones any-of', () => {
    const current = req({ selector: 'k2026' });
    const next = req({ selector: 'k2027', status: 'PROPAGATION_PENDING', verifiedAt: null });
    expect(evaluateDkim('ourco.com', [current, { ...next, required: false }], ['mailpool'], now).ok).toBe(true);
    expect(evaluateDkim('ourco.com', [current, next], ['mailpool'], now)).toMatchObject({ ok: false, code: 'DNS_PROPAGATION_PENDING' });
    expect(evaluateDkim('ourco.com', [{ ...current, required: false }, { ...next, required: false }], ['mailpool'], now).ok).toBe(true);
  });

  it('tolerates a resolver outage only within the freshness window of the last verification', () => {
    expect(requirementPasses({ status: 'LOOKUP_FAILED', verifiedAt: new Date(now.getTime() - 3_600_000) }, now)).toBe(true);
    expect(requirementPasses({ status: 'LOOKUP_FAILED', verifiedAt: new Date(now.getTime() - 4 * 86_400_000) }, now)).toBe(false);
    expect(requirementPasses({ status: 'LOOKUP_FAILED', verifiedAt: null }, now)).toBe(false);
    expect(PROPAGATION_WINDOW_MS).toBe(48 * 3_600_000);
  });

  it('accepts selectors exactly as providers display them', () => {
    for (const shown of ['qbm261121295', 'qbm261121295._domainkey', 'QBM261121295._domainkey.elitegrowthnetworks.com.']) expect(selectorFrom(shown, 'elitegrowthnetworks.com')).toBe('qbm261121295');
    expect(() => selectorFrom('x._domainkey.otherdomain.com', 'elitegrowthnetworks.com')).toThrow(/not a DKIM selector/);
  });

  it('has no global selector list: per-domain providers declare no defaults', () => {
    expect(DOMAIN_AUTH_PROFILES.filter(p => p.mailboxConnections.includes('SMTP_IMAP')).every(p => p.dkimDefaults.length === 0)).toBe(true);
  });
});
