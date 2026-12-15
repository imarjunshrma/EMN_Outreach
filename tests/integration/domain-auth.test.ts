import { readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, Prisma } from '../../backend/src/core/db.js';
import { setAdapters } from '../../backend/src/core/container.js';
import { ProviderError } from '../../integrations/src/http.js';
import * as engine from '../../backend/src/services/engine.js';
import { runDomainCheck } from '../../backend/src/services/ops.js';
import { ensureProviderDefaults, verifyDomain } from '../../backend/src/services/domain-auth.js';
import { domainAuthenticationReason, mailboxAuthenticationReason, mailboxSendingPolicy } from '../../backend/src/services/deliverability.js';
import { fakeDns } from '../helpers/fakes.js';
import { resetDb, installFakes, createUserSession, addMailbox, addCampaignLead, MONDAY_10_UTC, verifiedAuthSummary, type Session } from '../helpers/harness.js';

const key = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const KEY_A = key();
const KEY_B = key();
const DOMAIN_A = 'elitegrowthnetworks.com';
const DOMAIN_B = 'meetelitemedia.com';
const SELECTOR_A = 'qbm261121295';
const SELECTOR_B = 'fixtureb7731'; // a test fixture only; the production selector of the second domain is not known here

let installed: ReturnType<typeof installFakes>;
const fakes = () => installed;
beforeEach(async () => { await resetDb(); installed = installFakes(); fakeDns.reset(); });

const h = (s: Session) => ({ 'x-csrf-token': s.csrf });
const api = (s: Session, domainId: string) => `/api/v1/w/${s.workspaceId}/domains/${domainId}`;
function publishBase(domain: string, spf = 'v=spf1 include:spf.mailpool-fixture.example ~all') {
  fakeDns.records.set(domain, [[spf]]);
  fakeDns.records.set(`_dmarc.${domain}`, [['v=DMARC1; p=quarantine']]);
  fakeDns.mx.set(domain, [{ exchange: `mx.${domain}`, priority: 10 }]);
}
const smtpMailbox = (workspaceId: string, email: string, sendingProvider: string | null = 'mailpool') => addMailbox(workspaceId, email, 'GMAIL', { provider: 'SMTP_IMAP', sendingProvider });
const domainId = async (workspaceId: string, name: string) => (await db().domain.findFirstOrThrow({ where: { workspaceId, name } })).id;
const ageRequirements = (domain: string) => db().domainDnsRequirement.updateMany({ where: { domain: { name: domain } }, data: { configuredAt: new Date(Date.now() - 72 * 3_600_000) } });

describe('provider-aware DKIM configuration', () => {
  it('verifies two Mailpool domains through their own selectors, never a shared list', async () => {
    const s = await createUserSession('mailpool-admin@fixture.example');
    await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`);
    await smtpMailbox(s.workspaceId, `sender@${DOMAIN_B}`);
    const [a, b] = [await domainId(s.workspaceId, DOMAIN_A), await domainId(s.workspaceId, DOMAIN_B)];
    publishBase(DOMAIN_A); publishBase(DOMAIN_B);
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    fakeDns.records.set(`${SELECTOR_B}._domainkey.${DOMAIN_B}`, [[`v=DKIM1; k=rsa; p=${KEY_B}`]]);

    // Unconfigured: the precise reason is missing provider configuration, not a generic DKIM warning.
    await runDomainCheck(s.workspaceId, a);
    expect(await db().domain.findUniqueOrThrow({ where: { id: a } })).toMatchObject({ dkimStatus: 'FAIL', sendingHoldReason: expect.stringMatching(/Mailpool DKIM configuration missing for elitegrowthnetworks\.com/), authSummary: expect.objectContaining({ dkim: expect.objectContaining({ code: 'PROVIDER_CONFIGURATION_MISSING' }) }) });
    expect((await s.agent.post(`${api(s, a)}/dns-requirements/defaults`).set(h(s)).send({ provider: 'mailpool' })).body.error).toMatchObject({ code: 'PROVIDER_CONFIGURATION_REQUIRED' });

    // Exactly as Mailpool displays it: "qbm261121295._domainkey".
    const savedA = await s.agent.post(`${api(s, a)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: `${SELECTOR_A}._domainkey`, recordType: 'TXT' });
    expect(savedA.status).toBe(200);
    expect(savedA.body).toMatchObject({ hostname: `${SELECTOR_A}._domainkey.${DOMAIN_A}`, selector: SELECTOR_A, source: 'ADMIN', provider: 'mailpool', status: 'PENDING' });
    // Domain B configured with domain A's selector does not verify: selectors are per domain.
    await s.agent.post(`${api(s, b)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_A });
    await runDomainCheck(s.workspaceId, a);
    await runDomainCheck(s.workspaceId, b);
    expect(await db().domain.findUniqueOrThrow({ where: { id: a } })).toMatchObject({ dkimStatus: 'PASS', spfStatus: 'PASS', sendingHoldReason: null });
    expect(await db().domain.findUniqueOrThrow({ where: { id: b } })).toMatchObject({ dkimStatus: 'FAIL', sendingHoldReason: expect.stringMatching(/propagation pending|No TXT record/) });

    const wrong = (await s.agent.get(`${api(s, b)}/authentication`)).body.requirements[0];
    expect((await s.agent.delete(`${api(s, b)}/dns-requirements/${wrong.id}`).set(h(s))).status).toBe(200);
    await s.agent.post(`${api(s, b)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_B, expectedValue: `v=DKIM1; k=rsa; p=${KEY_B}` });
    await runDomainCheck(s.workspaceId, b);
    const authB = (await s.agent.get(`${api(s, b)}/authentication`)).body;
    expect(authB.requirements).toEqual([expect.objectContaining({ selector: SELECTOR_B, status: 'VERIFIED', observedValue: expect.stringContaining(KEY_B.slice(0, 40)), lastCheckedAt: expect.any(String) })]);
    expect(authB.summary).toMatchObject({ ok: true, dkim: { ok: true, code: 'VERIFIED' } });
  });

  it('marks fresh, missing, invalid, mismatched and unreachable records distinctly', async () => {
    const s = await createUserSession('statuses@fixture.example');
    await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`);
    const id = await domainId(s.workspaceId, DOMAIN_A);
    publishBase(DOMAIN_A);
    await s.agent.post(`${api(s, id)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_A, expectedValue: KEY_A });
    const status = async () => { await runDomainCheck(s.workspaceId, id); return (await db().domainDnsRequirement.findFirstOrThrow({ where: { domainId: id } })); };
    expect(await status()).toMatchObject({ status: 'PROPAGATION_PENDING' });
    await ageRequirements(DOMAIN_A);
    expect(await status()).toMatchObject({ status: 'RECORD_MISSING' });
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [['v=DKIM1; k=rsa; p=MIIBIjANBgkq']]);
    expect(await status()).toMatchObject({ status: 'INVALID_RECORD', lastError: expect.stringMatching(/could not be decoded/) });
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; k=rsa; p=${KEY_B}`]]);
    expect(await status()).toMatchObject({ status: 'MISMATCH' });
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    expect(await status()).toMatchObject({ status: 'VERIFIED' });
    // A resolver timeout after a recent verification: recorded, but neither the record nor sending is condemned.
    fakeDns.failures.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, 'ETIMEOUT');
    fakeDns.failures.set(DOMAIN_A, 'ETIMEOUT');
    expect(await status()).toMatchObject({ status: 'LOOKUP_FAILED', lastError: expect.stringMatching(/ETIMEOUT/), verifiedAt: expect.any(Date) });
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ dkimStatus: 'PASS', spfStatus: 'PASS', sendingHoldReason: null });
  });

  it('applies documented Google and Microsoft defaults, including CNAME selectors', async () => {
    const s = await createUserSession('defaults@fixture.example');
    await addMailbox(s.workspaceId, 'g@gco.example');
    await addMailbox(s.workspaceId, 'm@msco.example', 'MICROSOFT');
    const [g, m] = [await domainId(s.workspaceId, 'gco.example'), await domainId(s.workspaceId, 'msco.example')];
    expect(await ensureProviderDefaults(s.workspaceId, { id: g, name: 'gco.example' }, 'GMAIL')).toHaveLength(2);
    expect(await ensureProviderDefaults(s.workspaceId, { id: g, name: 'gco.example' }, 'GMAIL')).toHaveLength(0); // idempotent
    expect((await s.agent.post(`${api(s, m)}/dns-requirements/defaults`).set(h(s)).send({ provider: 'microsoft_365' })).status).toBe(200);
    publishBase('gco.example', 'v=spf1 include:_spf.google.com ~all');
    fakeDns.records.set('google._domainkey.gco.example', [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    publishBase('msco.example', 'v=spf1 include:spf.protection.outlook.com -all');
    for (const sel of ['selector1', 'selector2']) {
      fakeDns.cname.set(`${sel}._domainkey.msco.example`, [`${sel}-msco-example._domainkey.msco.onmicrosoft.com`]);
      fakeDns.records.set(`${sel}-msco-example._domainkey.msco.onmicrosoft.com`, [[`v=DKIM1; k=rsa; p=${sel === 'selector1' ? KEY_A : KEY_B}`]]);
    }
    await runDomainCheck(s.workspaceId, g);
    await runDomainCheck(s.workspaceId, m);
    expect(await db().domain.findUniqueOrThrow({ where: { id: g } })).toMatchObject({ dkimStatus: 'PASS', spfStatus: 'PASS', sendingHoldReason: null });
    expect(await db().domain.findUniqueOrThrow({ where: { id: m } })).toMatchObject({ dkimStatus: 'PASS', spfStatus: 'PASS', sendingHoldReason: null });
    expect(await db().domainDnsRequirement.findMany({ where: { domainId: m, purpose: 'DKIM' }, select: { recordType: true, status: true, source: true } }))
      .toEqual([{ recordType: 'CNAME', status: 'VERIFIED', source: 'PROVIDER_DEFAULT' }, { recordType: 'CNAME', status: 'VERIFIED', source: 'PROVIDER_DEFAULT' }]);
  });

  it('requires both providers on a shared domain, including each SPF mechanism, and suggests one merged SPF record', async () => {
    const s = await createUserSession('multi@fixture.example');
    const gmail = await addMailbox(s.workspaceId, 'g@both.example');
    const pool = await smtpMailbox(s.workspaceId, 'p@both.example');
    const id = await domainId(s.workspaceId, 'both.example');
    await s.agent.post(`${api(s, id)}/dns-requirements/defaults`).set(h(s)).send({ provider: 'google_workspace' });
    await s.agent.post(`${api(s, id)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_A });
    await s.agent.post(`${api(s, id)}/dns-requirements`).set(h(s)).send({ purpose: 'SPF_INCLUDE', provider: 'mailpool', mechanism: 'include:spf.mailpool-fixture.example' });
    await ageRequirements('both.example');
    publishBase('both.example', 'v=spf1 include:_spf.google.com -all');
    fakeDns.records.set('google._domainkey.both.example', [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    fakeDns.records.set(`${SELECTOR_A}._domainkey.both.example`, [[`v=DKIM1; k=rsa; p=${KEY_B}`]]);
    await runDomainCheck(s.workspaceId, id);
    // The single SPF record is valid; it just does not authorise Mailpool. Only the Mailpool mailbox is held.
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ spfStatus: 'PASS', dkimStatus: 'FAIL', sendingHoldReason: expect.stringMatching(/Mailpool SPF include:spf\.mailpool-fixture\.example: The SPF record does not authorise/) });
    expect(await mailboxSendingPolicy(s.workspaceId, gmail.id, gmail.emailAddress, 'UTC', new Date())).toMatchObject({ blocked: false });
    expect(await mailboxSendingPolicy(s.workspaceId, pool.id, pool.emailAddress, 'UTC', new Date())).toMatchObject({ blocked: true, reason: expect.stringMatching(/Mailpool SPF/) });
    const guidance = (await s.agent.get(`${api(s, id)}/recommended-records`)).body;
    expect(guidance.spfSuggestion).toMatchObject({ record: 'v=spf1 include:_spf.google.com include:spf.mailpool-fixture.example -all' });
    expect(guidance.records.filter((r: { value: string }) => r.value.startsWith('v=spf1'))).toHaveLength(1);
    publishBase('both.example', guidance.spfSuggestion.record);
    await runDomainCheck(s.workspaceId, id);
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ spfStatus: 'PASS', dkimStatus: 'PASS', sendingHoldReason: null });
    // Two SPF records are never accepted, even when together they authorise everyone.
    fakeDns.records.set('both.example', [['v=spf1 include:_spf.google.com -all'], ['v=spf1 include:spf.mailpool-fixture.example -all']]);
    await runDomainCheck(s.workspaceId, id);
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ spfStatus: 'FAIL', sendingHoldReason: expect.stringMatching(/SPF records found/) });
  });
});

describe('provider DNS discovery', () => {
  it('is unavailable without a reviewed adapter, persists adapter results and keeps records when the API fails', async () => {
    const s = await createUserSession('discovery@fixture.example');
    await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`);
    const id = await domainId(s.workspaceId, DOMAIN_A);
    expect((await s.agent.post(`${api(s, id)}/dns-requirements/discover`).set(h(s)).send({ provider: 'mailpool' })).body.error).toMatchObject({ code: 'PROVIDER_DISCOVERY_UNAVAILABLE' });
    let fail = false;
    setAdapters({ dnsRequirementDiscovery: { mailpool: { provider: 'mailpool', async discover(domain) {
      if (fail) throw new ProviderError('mailpool', 'upstream unavailable', 503, true);
      return { version: 'fixture-v1', records: [{ purpose: 'DKIM', recordType: 'TXT', selector: SELECTOR_A, expectedValue: KEY_A }, { purpose: 'SPF_INCLUDE', mechanism: 'include:spf.mailpool-fixture.example' }, { purpose: 'DKIM', selector: `bad selector for ${domain}` }] };
    } } } });
    const found = await s.agent.post(`${api(s, id)}/dns-requirements/discover`).set(h(s)).send({ provider: 'mailpool' });
    expect(found.status).toBe(200);
    expect(found.body).toHaveLength(2); // the unusable record is skipped, never coerced
    expect(await db().domainDnsRequirement.findMany({ where: { domainId: id }, select: { source: true, sourceVersion: true, purpose: true } }))
      .toEqual(expect.arrayContaining([{ source: 'PROVIDER_API', sourceVersion: 'fixture-v1', purpose: 'DKIM' }, { source: 'PROVIDER_API', sourceVersion: 'fixture-v1', purpose: 'SPF_INCLUDE' }]));
    fail = true;
    const failed = await s.agent.post(`${api(s, id)}/dns-requirements/discover`).set(h(s)).send({ provider: 'mailpool' });
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatchObject({ code: 'PROVIDER_API_FAILED', message: expect.stringMatching(/HTTP 503.*Existing requirements were kept/) });
    expect(await db().domainDnsRequirement.count({ where: { domainId: id } })).toBe(2);
  });
});

describe('one verdict for every gate', () => {
  it('Domains, Mailbox Health, validation, enrollment and send time agree, then recover together', async () => {
    const s = await createUserSession('consistency@fixture.example');
    const mailbox = await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`);
    const id = await domainId(s.workspaceId, DOMAIN_A);
    const lead = await addCampaignLead(s.workspaceId, 'prospect@client.example', { timezone: 'UTC' });
    const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } } });
    const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'C', sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' }, reviewMode: 'NONE' }), { type: 'SYSTEM' });
    await engine.saveSequence(s.workspaceId, c.id, { steps: [{ delayDays: 0, threadMode: 'NEW_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, a quick question about your podcast.', weight: 1 }] }] }, { type: 'SYSTEM' });
    await engine.setCampaignLists(s.workspaceId, c.id, [list.id], { type: 'SYSTEM' });
    await engine.setCampaignAccounts(s.workspaceId, c.id, [mailbox.id], { type: 'SYSTEM' });
    await engine.submitCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.approveCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.startCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });

    publishBase(DOMAIN_A);
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [['v=DKIM1; k=rsa; p=']]);
    await s.agent.post(`${api(s, id)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_A });
    await runDomainCheck(s.workspaceId, id);
    const reason = (await db().domain.findUniqueOrThrow({ where: { id } })).sendingHoldReason!;
    expect(reason).toMatch(/Mailpool DKIM qbm261121295\._domainkey\.elitegrowthnetworks\.com: The DKIM key is revoked/);

    expect((await s.agent.get(`${api(s, id)}/authentication`)).body.summary).toMatchObject({ ok: false, reason, dkim: { code: 'INVALID_DKIM_KEY' } });
    expect((await s.agent.get(`/api/v1/w/${s.workspaceId}/mailbox-health`)).body[0].domainAuthentication).toMatchObject({ ok: false, reason, dkimCode: 'INVALID_DKIM_KEY' });
    expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${c.id}/validate`).set(h(s))).body.blocking.join(' ')).toContain(reason);
    expect(await mailboxSendingPolicy(s.workspaceId, mailbox.id, mailbox.emailAddress, 'UTC', new Date())).toMatchObject({ blocked: true, reason });
    await engine.tick(MONDAY_10_UTC);
    expect(await db().sequenceEnrollment.count({ where: { campaignId: c.id } })).toBe(0);
    expect((await db().campaign.findUniqueOrThrow({ where: { id: c.id } })).schedulerState).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/domain authentication/i) });

    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    await runDomainCheck(s.workspaceId, id);
    expect(domainAuthenticationReason(await db().domain.findUniqueOrThrow({ where: { id } }))).toBeNull();
    expect((await s.agent.get(`/api/v1/w/${s.workspaceId}/mailbox-health`)).body[0].domainAuthentication).toMatchObject({ ok: true, reason: null });
    expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${c.id}/validate`).set(h(s))).body.blocking.join(' ')).not.toMatch(/domain authentication/i);
    expect(await mailboxSendingPolicy(s.workspaceId, mailbox.id, mailbox.emailAddress, 'UTC', new Date())).toMatchObject({ blocked: false });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 60_000));
    expect(await db().sequenceEnrollment.count({ where: { campaignId: c.id } })).toBe(1);
  });
});

describe('isolation and migration', () => {
  it('keeps requirements inside their workspace and rejects malformed identifiers', async () => {
    const s = await createUserSession('owner-a@fixture.example');
    const other = await createUserSession('owner-b@fixture.example');
    const member = await createUserSession('member-a@fixture.example', 'MEMBER', s.workspaceId);
    await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`);
    await smtpMailbox(other.workspaceId, `sender@${DOMAIN_A}`);
    const [mine, theirs] = [await domainId(s.workspaceId, DOMAIN_A), await domainId(other.workspaceId, DOMAIN_A)];
    const saved = (await s.agent.post(`${api(s, mine)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: SELECTOR_A })).body;
    const body = { purpose: 'DKIM', provider: 'mailpool', selector: 'intruder1' };
    expect((await other.agent.get(`/api/v1/w/${other.workspaceId}/domains/${mine}/authentication`)).status).toBe(404);
    expect((await other.agent.post(`/api/v1/w/${other.workspaceId}/domains/${mine}/dns-requirements`).set(h(other)).send(body)).status).toBe(404);
    expect((await other.agent.delete(`/api/v1/w/${other.workspaceId}/domains/${theirs}/dns-requirements/${saved.id}`).set(h(other))).status).toBe(404);
    expect((await other.agent.post(`/api/v1/w/${s.workspaceId}/domains/${mine}/dns-requirements`).set(h(other)).send(body)).status).toBe(404);
    expect((await s.agent.delete(`${api(s, mine)}/dns-requirements/not-a-uuid`).set(h(s))).status).toBe(404);
    expect((await member.agent.post(`${api(member, mine)}/dns-requirements`).set(h(member)).send(body)).status).toBe(403);
    expect((await s.agent.post(`${api(s, mine)}/dns-requirements`).set(h(s)).send({ ...body, selector: `x._domainkey.${DOMAIN_B}` })).status).toBe(400);
    expect((await s.agent.post(`${api(s, mine)}/dns-requirements`).set(h(s)).send({ ...body, expectedValue: 'p=abc' })).status).toBe(400);
    expect(await db().domainDnsRequirement.findMany({ where: { domainId: theirs } })).toEqual([]);
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'domain.dns_requirement_saved' } })).toBe(1);
  });

  it('backfills legacy selectors without touching existing domain data, idempotently', async () => {
    const s = await createUserSession('migration@fixture.example');
    await addMailbox(s.workspaceId, 'g@legacy.example');
    const legacy = await db().domain.findFirstOrThrow({ where: { workspaceId: s.workspaceId, name: 'legacy.example' } });
    const custom = await db().domain.create({ data: { workspaceId: s.workspaceId, name: 'custom.example', dkimSelectors: ['S1', 'bad selector'], spfStatus: 'PASS', dkimStatus: 'PASS', dmarcStatus: 'PASS', lastCheckedAt: new Date() } });
    const before = await db().domain.findMany({ where: { workspaceId: s.workspaceId }, orderBy: { name: 'asc' } });
    const sql = readFileSync('prisma/migrations/20261202090000_domain_dns_requirements/migration.sql', 'utf8').split('-- @backfill-legacy-selectors')[1];
    const insert = sql.slice(sql.indexOf('INSERT INTO'));
    await db().$executeRawUnsafe(insert);
    await db().$executeRawUnsafe(insert);
    expect(await db().domain.findMany({ where: { workspaceId: s.workspaceId }, orderBy: { name: 'asc' } })).toEqual(before);
    const rows = await db().domainDnsRequirement.findMany({ where: { workspaceId: s.workspaceId }, orderBy: { hostname: 'asc' }, select: { domainId: true, hostname: true, required: true, source: true, provider: true } });
    expect(rows.filter(r => r.domainId === custom.id)).toEqual([{ domainId: custom.id, hostname: 's1._domainkey.custom.example', required: false, source: 'LEGACY_SELECTOR', provider: 'legacy' }]);
    expect(rows.filter(r => r.domainId === legacy.id).map(r => r.hostname)).toEqual(['default._domainkey.legacy.example', 'google._domainkey.legacy.example', 'selector1._domainkey.legacy.example', 'selector2._domainkey.legacy.example']);
    // A domain that passed with one of its stored selectors keeps passing after the upgrade (with real key validation).
    publishBase('legacy.example', 'v=spf1 include:_spf.google.com ~all');
    fakeDns.records.set('google._domainkey.legacy.example', [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    await runDomainCheck(s.workspaceId, legacy.id);
    expect(await db().domain.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ dkimStatus: 'PASS', sendingHoldReason: null, authSummary: expect.objectContaining({ dkim: expect.objectContaining({ code: 'LEGACY_SELECTOR_VERIFIED' }) }) });
  });
});

describe('review findings: per-mailbox verdict, legacy limits and freshness', () => {
  const requirement = (workspaceId: string, domainId: string, provider: string, selector: string, domain: string, extra: Record<string, unknown> = {}) => db().domainDnsRequirement.create({ data: {
    workspaceId, domainId, provider, purpose: 'DKIM', recordType: 'TXT', hostname: `${selector}._domainkey.${domain}`, matchKey: selector, selector, required: true, source: 'ADMIN',
    configuredAt: new Date(Date.now() - 72 * 3_600_000), ...extra } });
  const gate = async (workspaceId: string, accountId: string) => {
    const account = await db().emailAccount.findUniqueOrThrow({ where: { id: accountId } });
    return (await mailboxSendingPolicy(workspaceId, account.id, account.emailAddress, 'UTC', new Date())).reason ?? null;
  };

  it('D1: a Mailpool mailbox is authenticated only by Mailpool records, never by another SMTP provider', async () => {
    const s = await createUserSession('d1@fixture.example');
    const pool = await smtpMailbox(s.workspaceId, 'p@d1.example', 'mailpool');
    const other = await smtpMailbox(s.workspaceId, 'o@d1.example', 'custom_smtp');
    const id = await domainId(s.workspaceId, 'd1.example');
    publishBase('d1.example');
    await requirement(s.workspaceId, id, 'custom_smtp', 'other1', 'd1.example');
    fakeDns.records.set('other1._domainkey.d1.example', [[`v=DKIM1; p=${KEY_A}`]]);
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, other.id)).toBeNull();
    expect(await gate(s.workspaceId, pool.id)).toMatch(/Mailpool DKIM configuration missing for d1\.example/);
  });

  it('D2: on a shared domain only the mailbox whose provider passes can enroll and send; a later failure stops it at send time', async () => {
    const s = await createUserSession('d2@fixture.example');
    const gmail = await addMailbox(s.workspaceId, 'g@d2.example');
    const pool = await smtpMailbox(s.workspaceId, 'p@d2.example');
    const id = await domainId(s.workspaceId, 'd2.example');
    publishBase('d2.example', 'v=spf1 include:_spf.google.com include:spf.mailpool-fixture.example -all');
    await requirement(s.workspaceId, id, 'google_workspace', 'google', 'd2.example');
    await requirement(s.workspaceId, id, 'mailpool', 'mp2', 'd2.example');
    fakeDns.records.set('google._domainkey.d2.example', [[`v=DKIM1; p=${KEY_A}`]]);
    const leads = await Promise.all([1, 2].map(i => addCampaignLead(s.workspaceId, `r${i}@client.example`, { timezone: 'UTC' })));
    const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: leads.map(l => ({ workspaceId: s.workspaceId, leadId: l.id })) } } });
    const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'C', dailyNewLeadLimit: 10, sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' }, reviewMode: 'NONE' }), { type: 'SYSTEM' });
    await engine.saveSequence(s.workspaceId, c.id, { steps: [{ delayDays: 0, threadMode: 'NEW_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, a quick question about your podcast.', weight: 1 }] }] }, { type: 'SYSTEM' });
    await engine.setCampaignLists(s.workspaceId, c.id, [list.id], { type: 'SYSTEM' });
    await engine.setCampaignAccounts(s.workspaceId, c.id, [gmail.id, pool.id], { type: 'SYSTEM' });
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, gmail.id)).toBeNull();
    expect(await gate(s.workspaceId, pool.id)).toMatch(/Mailpool DKIM mp2\._domainkey\.d2\.example/);
    const validation = await engine.validateCampaign(s.workspaceId, c.id);
    expect(validation.blocking.join(' ')).not.toMatch(/domain authentication/i);
    expect(validation.warnings.join(' ')).toMatch(/p@d2\.example: .*Mailpool DKIM/);
    await engine.submitCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.approveCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.startCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.tick(MONDAY_10_UTC);
    expect(await db().sequenceEnrollment.findMany({ where: { campaignId: c.id }, select: { emailAccountId: true } })).toEqual([{ emailAccountId: gmail.id }, { emailAccountId: gmail.id }]);
    const queued = await db().outboundEmail.findMany({ where: { campaignId: c.id } });
    for (const o of queued) await engine.prepareOutbound(s.workspaceId, o.id);
    // After activation the Google key is revoked: the next check holds the mailbox and send time refuses it.
    fakeDns.records.set('google._domainkey.d2.example', [['v=DKIM1; p=']]);
    await runDomainCheck(s.workspaceId, id);
    for (const o of queued) expect(await engine.sendOutbound(s.workspaceId, o.id, new Date())).toMatchObject({ outcome: 'deferred', detail: expect.stringMatching(/Google Workspace DKIM.*revoked/) });
    expect(fakes().gmail.sent).toHaveLength(0);
  });

  it('D3: lookup failures keep a PASS only while the last successful observation is fresh; a newly missing record fails at once', async () => {
    const s = await createUserSession('d3@fixture.example');
    const gmail = await addMailbox(s.workspaceId, 'g@d3.example');
    const id = await domainId(s.workspaceId, 'd3.example');
    publishBase('d3.example', 'v=spf1 include:_spf.google.com -all');
    await requirement(s.workspaceId, id, 'google_workspace', 'google', 'd3.example');
    fakeDns.records.set('google._domainkey.d3.example', [[`v=DKIM1; p=${KEY_A}`]]);
    const t0 = new Date();
    await verifyDomain(s.workspaceId, id, t0);
    for (const name of ['d3.example', '_dmarc.d3.example', 'google._domainkey.d3.example']) fakeDns.failures.set(name, 'ETIMEOUT');
    await verifyDomain(s.workspaceId, id, new Date(t0.getTime() + 86_400_000));
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ spfStatus: 'PASS', dmarcStatus: 'PASS' });
    expect(await gate(s.workspaceId, gmail.id)).toBeNull();
    await verifyDomain(s.workspaceId, id, new Date(t0.getTime() + 4 * 86_400_000));
    expect(await db().domain.findUniqueOrThrow({ where: { id } })).toMatchObject({ spfStatus: 'UNKNOWN', dmarcStatus: 'UNKNOWN', dkimStatus: 'FAIL' });
    expect(mailboxAuthenticationReason(await db().domain.findUniqueOrThrow({ where: { id } }), gmail, new Date(t0.getTime() + 4 * 86_400_000))).toMatch(/SPF|DMARC/);
    fakeDns.failures.clear();
    await verifyDomain(s.workspaceId, id, new Date(t0.getTime() + 5 * 86_400_000));
    expect(mailboxAuthenticationReason(await db().domain.findUniqueOrThrow({ where: { id } }), gmail, new Date(t0.getTime() + 5 * 86_400_000))).toBeNull();
    fakeDns.records.delete('google._domainkey.d3.example');
    await verifyDomain(s.workspaceId, id, new Date(t0.getTime() + 5 * 86_400_000 + 60_000));
    expect(mailboxAuthenticationReason(await db().domain.findUniqueOrThrow({ where: { id } }), gmail, new Date(t0.getTime() + 5 * 86_400_000 + 60_000))).toMatch(/Google Workspace DKIM google\._domainkey\.d3\.example: No TXT record/);
  });

  it('D4: results written before the upgrade are never trusted, even when every status says PASS', async () => {
    const s = await createUserSession('d4@fixture.example');
    const gmail = await addMailbox(s.workspaceId, 'g@d4.example');
    const id = await domainId(s.workspaceId, 'd4.example');
    await db().domain.update({ where: { id }, data: { authSummary: Prisma.DbNull, spfStatus: 'PASS', dkimStatus: 'PASS', dmarcStatus: 'PASS', sendingHoldReason: null, lastCheckedAt: new Date() } });
    expect(await gate(s.workspaceId, gmail.id)).toMatch(/not been verified by the current checker/);
    await db().domain.update({ where: { id }, data: { authSummary: { ...verifiedAuthSummary(), version: 1 } } });
    expect(await gate(s.workspaceId, gmail.id)).toMatch(/not been verified by the current checker/);
  });

  it('D5: legacy guesses never authenticate Mailpool, never cross providers, and explicit records supersede them', async () => {
    const s = await createUserSession('d5@fixture.example');
    const pool = await smtpMailbox(s.workspaceId, 'p@d5.example');
    const gmail = await addMailbox(s.workspaceId, 'g@d5.example');
    const id = await domainId(s.workspaceId, 'd5.example');
    publishBase('d5.example', 'v=spf1 include:_spf.google.com -all');
    for (const sel of ['selector1', 'google']) await requirement(s.workspaceId, id, 'legacy', sel, 'd5.example', { source: 'LEGACY_SELECTOR', required: false });
    fakeDns.records.set('selector1._domainkey.d5.example', [[`v=DKIM1; p=${KEY_A}`]]);
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, pool.id)).toMatch(/Mailpool DKIM configuration missing/);
    expect(await gate(s.workspaceId, gmail.id)).toMatch(/Google Workspace DKIM configuration missing/); // Microsoft's selector1 does not cover Google
    fakeDns.records.set('google._domainkey.d5.example', [[`v=DKIM1; p=${KEY_B}`]]);
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, gmail.id)).toBeNull(); // the legacy google selector keeps an existing Google domain working
    // Real configuration supersedes the legacy guess: the explicit (custom-prefix) selector must now verify.
    await requirement(s.workspaceId, id, 'google_workspace', 'gcustom', 'd5.example');
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, gmail.id)).toMatch(/Google Workspace DKIM gcustom\._domainkey\.d5\.example/);
  });

  it('requires an identified provider for SMTP mailboxes and lets only admins of the workspace set it', async () => {
    const s = await createUserSession('identify@fixture.example');
    const member = await createUserSession('identify-member@fixture.example', 'MEMBER', s.workspaceId);
    const other = await createUserSession('identify-other@fixture.example');
    const pool = await smtpMailbox(s.workspaceId, `p@${DOMAIN_A}`, null);
    const gmail = await addMailbox(s.workspaceId, `g@${DOMAIN_A}`);
    const id = await domainId(s.workspaceId, DOMAIN_A);
    publishBase(DOMAIN_A);
    await requirement(s.workspaceId, id, 'mailpool', SELECTOR_A, DOMAIN_A);
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; p=${KEY_A}`]]);
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, pool.id)).toMatch(/no sending provider selected/);
    const url = (session: Session, accountId: string) => `/api/v1/w/${session.workspaceId}/email-accounts/${accountId}/sending-provider`;
    expect((await member.agent.put(url(member, pool.id)).set(h(member)).send({ provider: 'mailpool' })).status).toBe(403);
    expect((await other.agent.put(url(other, pool.id)).set(h(other)).send({ provider: 'mailpool' })).status).toBe(404);
    expect((await s.agent.put(url(s, gmail.id)).set(h(s)).send({ provider: 'mailpool' })).status).toBe(400);
    expect((await s.agent.put(url(s, pool.id)).set(h(s)).send({ provider: 'google_workspace' })).status).toBe(400);
    expect((await s.agent.put(url(s, pool.id)).set(h(s)).send({ provider: 'mailpool' })).status).toBe(200);
    await runDomainCheck(s.workspaceId, id);
    expect(await gate(s.workspaceId, pool.id)).toBeNull();
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'email_account.sending_provider_set', entityId: pool.id } })).toBe(1);
    const view = (await s.agent.get(`${api(s, id)}/authentication`)).body.mailboxes;
    expect(view).toEqual(expect.arrayContaining([expect.objectContaining({ emailAddress: `p@${DOMAIN_A}`, providerId: 'mailpool', authentication: null })]));
  });

  it('production path: the upgraded campaign stays blocked until each Mailpool domain is identified, configured and verified', async () => {
    const s = await createUserSession('production@fixture.example');
    const a = await smtpMailbox(s.workspaceId, `sender@${DOMAIN_A}`, null);
    const b = await smtpMailbox(s.workspaceId, `sender@${DOMAIN_B}`, null);
    const [da, dbId] = [await domainId(s.workspaceId, DOMAIN_A), await domainId(s.workspaceId, DOMAIN_B)];
    const lead = await addCampaignLead(s.workspaceId, 'prospect@client.example', { timezone: 'UTC' });
    const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } } });
    const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'C', sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' }, reviewMode: 'NONE' }), { type: 'SYSTEM' });
    await engine.saveSequence(s.workspaceId, c.id, { steps: [{ delayDays: 0, threadMode: 'NEW_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, a quick question about your podcast.', weight: 1 }] }] }, { type: 'SYSTEM' });
    await engine.setCampaignLists(s.workspaceId, c.id, [list.id], { type: 'SYSTEM' });
    await engine.setCampaignAccounts(s.workspaceId, c.id, [a.id, b.id], { type: 'SYSTEM' });
    // The upgrade arrives on a RUNNING campaign whose domains carry the previous checker's statuses.
    await db().campaign.update({ where: { id: c.id }, data: { status: 'RUNNING', approvedContentHash: engine.contentHash(await engine.getCampaign(s.workspaceId, c.id)), startedAt: new Date() } });
    await db().domain.updateMany({ where: { workspaceId: s.workspaceId }, data: { authSummary: Prisma.DbNull, dkimStatus: 'WARN' } });
    const enrolled = async (at: number) => { await engine.tick(new Date(MONDAY_10_UTC.getTime() + at * 60_000)); return db().sequenceEnrollment.count({ where: { campaignId: c.id } }); };
    expect(await enrolled(0)).toBe(0);
    publishBase(DOMAIN_A); publishBase(DOMAIN_B);
    fakeDns.records.set(`${SELECTOR_A}._domainkey.${DOMAIN_A}`, [[`v=DKIM1; k=rsa; p=${KEY_A}`]]);
    fakeDns.records.set(`${SELECTOR_B}._domainkey.${DOMAIN_B}`, [[`v=DKIM1; k=rsa; p=${KEY_B}`]]);
    await runDomainCheck(s.workspaceId, da); await runDomainCheck(s.workspaceId, dbId);
    expect(await gate(s.workspaceId, a.id)).toMatch(/no sending provider selected/);
    expect(await enrolled(1)).toBe(0);
    for (const m of [a, b]) await s.agent.put(`/api/v1/w/${s.workspaceId}/email-accounts/${m.id}/sending-provider`).set(h(s)).send({ provider: 'mailpool' });
    await runDomainCheck(s.workspaceId, da); await runDomainCheck(s.workspaceId, dbId);
    expect(await gate(s.workspaceId, a.id)).toMatch(/Mailpool DKIM configuration missing/);
    expect(await enrolled(2)).toBe(0);
    await s.agent.post(`${api(s, da)}/dns-requirements`).set(h(s)).send({ purpose: 'DKIM', provider: 'mailpool', selector: `${SELECTOR_A}._domainkey` });
    await runDomainCheck(s.workspaceId, da);
    expect(await gate(s.workspaceId, a.id)).toBeNull();
    expect(await gate(s.workspaceId, b.id)).toMatch(/Mailpool DKIM configuration missing for meetelitemedia\.com/);
    expect(await enrolled(3)).toBe(1);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId: c.id } })).emailAccountId).toBe(a.id);
  });
});
