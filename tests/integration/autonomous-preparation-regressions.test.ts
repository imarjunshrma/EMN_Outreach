/**
 * Regression coverage for the first live autonomous validation (Basecamp, InfoQ, Kit, IANA, First Round,
 * StoryBrand, Smart Passive Income). All AI and web access is faked; no email is sent.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { sha256 } from '../../backend/src/core/crypto.js';
import * as engine from '../../backend/src/services/engine.js';
import * as business from '../../backend/src/services/business-knowledge.js';
import * as pz from '../../backend/src/services/personalization.js';
import { getReport, runResearch } from '../../backend/src/services/intelligence.js';
import { ProviderError } from '../../integrations/src/http.js';
import { resetDb, installFakes, createUserSession, addMailbox, addLead, addAiProvider, type Session } from '../helpers/harness.js';
import type { FakeAi } from '../helpers/fakes.js';
import type { StructuredRequest } from '../../integrations/src/ai/types.js';
import { basecamp, iana, infoq, kitEducationalOnly, type OpportunityFixture } from '../fixtures/opportunity-matching/prospects.js';

let fakes: ReturnType<typeof installFakes>;
let ai: FakeAi;
beforeEach(async () => { await resetDb(); fakes = installFakes(); ai = fakes.anthropic as FakeAi; });

const ACTOR = { type: 'SYSTEM' as const };
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };
const APPROVED_DESCRIPTION = 'Social and content production: short clips, event amplification and release walkthroughs.';
const DRAFT_DESCRIPTION = 'TEST DRAFT: guaranteed viral growth retainer with paid influencer placements.';

async function campaignFor(s: Session, opts: { draftService?: boolean; mailboxName?: string } = {}) {
  await addAiProvider(s.workspaceId);
  await db().aiModelPrice.create({ data: { provider: 'ANTHROPIC', model: 'claude-haiku-5-5', inputPerMTokUsd: 1, outputPerMTokUsd: 5 } }).catch(() => undefined);
  const mailbox = await addMailbox(s.workspaceId);
  if (opts.mailboxName !== undefined) await db().emailAccount.update({ where: { id: mailbox.id }, data: { displayName: opts.mailboxName } });
  const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'Cohort' } });
  const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'Autonomous cohort', sendingWindow: ALWAYS, reviewMode: 'AI_CONTENT_ONLY' }), ACTOR);
  await engine.saveSequence(s.workspaceId, c.id, engine.SequenceSchema.parse({ steps: [
    { delayDays: 0, personalizationMode: 'AI_FULL', aiInstructions: 'Company introduction.', variants: [{ label: 'A', subject: 'Idea', body: 'Hello team.' }] },
  ] }), ACTOR);
  const approved = await business.createService(s.workspaceId, business.ServiceCreateSchema.parse({ name: 'Social & Content', description: APPROVED_DESCRIPTION }), ACTOR);
  await business.approveServiceVersion(s.workspaceId, approved.versions[0].id, ACTOR);
  const selections = [{ serviceVersionId: approved.versions[0].id }];
  if (opts.draftService) {
    const draft = await business.createService(s.workspaceId, business.ServiceCreateSchema.parse({ name: 'Growth retainer', description: DRAFT_DESCRIPTION }), ACTOR);
    await business.approveServiceVersion(s.workspaceId, draft.versions[0].id, ACTOR);
    selections.push({ serviceVersionId: draft.versions[0].id });
  }
  await business.setCampaignServices(s.workspaceId, c.id, selections, ACTOR);
  await engine.setCampaignLists(s.workspaceId, c.id, [list.id], ACTOR);
  await engine.setCampaignAccounts(s.workspaceId, c.id, [mailbox.id], ACTOR);
  // Preparation mode: drafts only. Activation through the API would also queue batches; the regressions
  // below call the generator directly so each decision can be asserted.
  await db().campaign.update({ where: { id: c.id }, data: { status: 'PREPARING' } });
  const full = await engine.getCampaign(s.workspaceId, c.id);
  return { campaignId: c.id, stepId: full.sequence!.steps[0].id, listId: list.id, serviceVersionId: approved.versions[0].id };
}

async function prospect(s: Session, listId: string, fixture: OpportunityFixture) {
  const host = new URL(fixture.website).hostname;
  const company = await db().company.create({ data: { workspaceId: s.workspaceId, name: fixture.name, domain: host, website: fixture.website } });
  const lead = await addLead(s.workspaceId, `team@${host}`, { companyId: company.id, firstName: null, timezone: 'UTC' });
  await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId, leadId: lead.id } });
  const content = fixture.claims.map(claim => claim.quote).join(' ');
  const report = await db().researchReport.create({ data: { workspaceId: s.workspaceId, leadId: lead.id, companyId: company.id, status: 'COMPLETED', completedAt: new Date() } });
  const evidence = await db().researchEvidence.create({ data: { workspaceId: s.workspaceId, reportId: report.id, sourceType: 'WEBSITE', url: fixture.website, content, contentHash: sha256(content), httpStatus: 200 } });
  for (const claim of fixture.claims) {
    await db().researchClaim.create({ data: { id: claim.id, workspaceId: s.workspaceId, reportId: report.id, evidenceId: evidence.id, category: claim.category, status: 'SUPPORTED', text: claim.quote, quote: claim.quote, confidence: 0.95 } });
  }
  return lead;
}

/** A writer that returns the fixture's analysis; the timing reason is the cited excerpt itself. */
function fixtureWriter(fixture: OpportunityFixture, serviceVersionId: string, patch: (draft: Record<string, unknown>) => void = () => {}) {
  return (_req: StructuredRequest) => {
    const signal = fixture.claims.find(claim => claim.id === fixture.analysis.serviceMatchClaimIds[0])!;
    const draft: Record<string, unknown> = {
      subject: `An idea for ${fixture.name}`, subjectAlternatives: [], openingLine: signal.quote,
      body: `Hi ${fixture.name} team,\n\n${signal.quote} One way to give it a second use would be a short clip series built from that same material. I can outline how I would adapt one example while keeping your voice intact.\n\nWould a sample outline be useful?`,
      cta: 'Would a sample outline be useful?', usedClaimIds: [signal.id], personalizationBasis: signal.quote, insufficientContext: false,
      opportunityAnalysis: {
        qualification: 'POSSIBLE_FIT', businessModel: { statement: null, basis: 'UNKNOWN', claimIds: [] },
        ...fixture.analysis, unknowns: [], serviceVersionId, confidence: 0.8, missingInformation: [],
        contactTiming: fixture.analysis.contactTiming && { ...fixture.analysis.contactTiming,
          reason: fixture.claims.find(claim => claim.id === fixture.analysis.contactTiming!.claimIds[0])!.quote },
      },
    };
    patch(draft);
    return draft;
  };
}

/** QA: every segment verbatim; a segment inside a supplied claim quote is supported by that claim. */
function verbatimQa(req: StructuredRequest) {
  const draft = /<untrusted_content source="draft">([\s\S]*?)<\/untrusted_content>/.exec(req.user)?.[1] ?? req.user.split('</untrusted_content>')[0];
  const claims = [...req.user.matchAll(/- \[([0-9a-f-]{36})\] <untrusted_content source="claim">\n([^\n]+)/g)].map(m => ({ id: m[1], text: m[2].trim() }));
  const sentences = draft.split(/\n+|(?<=[.!?])\s+/).map(text => text.trim()).filter(Boolean).map(text => {
    const claim = claims.find(c => c.text.includes(text) || text.includes(c.text));
    return claim ? { text, verdict: 'SUPPORTED', claimIds: [claim.id], reason: 'Verbatim source excerpt.' }
      : { text, verdict: 'GENERIC', claimIds: [], reason: 'No factual claim.' };
  });
  return { sentences, draftRelevance: { targeting: 3, observation: 3, businessAndAudience: 3,
    opportunity: 3, serviceFit: 3, specificValue: 3, naturalLanguage: 3, reason: 'Synthetic commercial review.' } };
}

const writerCalls = () => ai.calls.filter(call => call.schemaName === 'personalization');
async function expectNoOutbound(workspaceId: string) {
  expect(await db().outboundEmail.count({ where: { workspaceId } })).toBe(0);
  expect(await db().sequenceEnrollment.count({ where: { workspaceId } })).toBe(0);
  expect(fakes.gmail.sent).toHaveLength(0);
}

describe('Phase 1: autonomous opportunity matching', () => {
  it.each([basecamp, infoq])('keeps a defensible opportunity for $name', async (fixture) => {
    const s = await createUserSession(`owner-${fixture.name.toLowerCase()}@fixture.example`);
    const { campaignId, stepId, listId, serviceVersionId } = await campaignFor(s);
    const lead = await prospect(s, listId, fixture);
    ai.on('PERSONALIZATION', fixtureWriter(fixture, serviceVersionId)).on('FACT_CHECK', verbatimQa);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    const failed = ((row.quality as { checks?: Array<{ id: string; status: string; detail: string }> } | null)?.checks ?? []).filter(c => c.status === 'fail');
    expect(result.status, JSON.stringify({ error: row.error, failed })).toBe('GENERATED');
    expect(row).toMatchObject({ qualityPassed: true, approvedAt: null, selectedServiceVersionIds: [serviceVersionId],
      scoreExplanation: { opportunityDecision: { decision: 'RELEVANT_OPPORTUNITY', sourceFacts: [expect.objectContaining({ claimId: fixture.analysis.serviceMatchClaimIds[0] })] } } });
    expect(row.usedClaimIds).toEqual([fixture.analysis.serviceMatchClaimIds[0]]);
    await expectNoOutbound(s.workspaceId);
  });

  it.each([
    ['IANA', iana, /service: The cited signal concerns a public function/],
    ['Kit', kitEducationalOnly, /timing: No cited launch/],
  ] as const)('returns NO_RELEVANT_OPPORTUNITY for %s despite substantial research', async (_name, fixture, why) => {
    const s = await createUserSession(`owner-${fixture.name.toLowerCase()}@fixture.example`);
    const { campaignId, stepId, listId, serviceVersionId } = await campaignFor(s);
    const lead = await prospect(s, listId, fixture);
    ai.on('PERSONALIZATION', fixtureWriter(fixture, serviceVersionId)).on('FACT_CHECK', verbatimQa);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    expect(result).toMatchObject({ status: 'BLOCKED', opportunityDecision: 'NO_RELEVANT_OPPORTUNITY' });
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    expect(row.error).toMatch(/^NO_RELEVANT_OPPORTUNITY: /);
    expect(row.error).toMatch(why);
    expect(row).toMatchObject({ body: null, subject: null, qualityPassed: false });
    // No forced pitch: no rewrite and no QA spend once the opportunity is rejected.
    expect(writerCalls()).toHaveLength(1);
    expect(ai.calls.filter(call => call.schemaName === 'fact_check')).toHaveLength(0);
    await expectNoOutbound(s.workspaceId);
  });
});

describe('Phase 2: QA citation persistence', () => {
  it('turns combined claim IDs from the writer and QA into a structured failure, never a P2007 crash (First Round)', async () => {
    const s = await createUserSession('owner-firstround@fixture.example');
    const { campaignId, stepId, listId, serviceVersionId } = await campaignFor(s);
    const fixture = { ...basecamp, name: 'First Round', website: 'https://firstround.example/' };
    const lead = await prospect(s, listId, fixture);
    const [a, b] = fixture.claims.map(claim => claim.id);
    ai.on('PERSONALIZATION', fixtureWriter(fixture, serviceVersionId, draft => { draft.usedClaimIds = [`${a}, ${b}`]; }))
      .on('FACT_CHECK', req => ({ sentences: verbatimQa(req).sentences.map(sentence => ({ ...sentence, claimIds: sentence.claimIds.length ? [`${a}, ${b}`] : [] })) }));
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    expect(result.status).toBe('BLOCKED');
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    const checks = (row.quality as { checks: Array<{ id: string; status: string; detail: string }> }).checks;
    expect(checks.find(check => check.id === 'citation_integrity')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/^MALFORMED_CITATION: usedClaimIds has 1 malformed/) });
    expect(checks.find(check => check.id === 'fact_check')).toMatchObject({ status: 'fail' });
    // QA-invalid content never reaches the stored draft; only individually valid IDs are stored.
    expect(row).toMatchObject({ body: null, subject: null, openingLine: null, cta: null, qualityPassed: false, usedClaimIds: [] });
    await expect(pz.approvePersonalizations(s.workspaceId, [row.id], ACTOR)).rejects.toMatchObject({ code: 'QUALITY_CHECK_FAILED' });
    await expectNoOutbound(s.workspaceId);
  });

  it('reads stored rows holding a malformed legacy citation without a UUID query error', async () => {
    const s = await createUserSession('owner-legacy@fixture.example');
    const { campaignId, stepId, listId } = await campaignFor(s);
    const lead = await prospect(s, listId, basecamp);
    const [a, b] = basecamp.claims.map(claim => claim.id);
    const row = await db().leadPersonalization.create({ data: { workspaceId: s.workspaceId, campaignId, leadId: lead.id, stepId, status: 'BLOCKED', usedClaimIds: [`${a}, ${b}`, a] } });
    const read = await pz.getPersonalization(s.workspaceId, row.id);
    expect(read.usedClaims.map(claim => claim.id)).toEqual([a]);
    expect(await db().outboundEmail.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
  });
});

describe('Phase 3 and 4: approved scope and sender identity', () => {
  it('never shows the writer draft or unapproved service scope and never signs as the workspace', async () => {
    const s = await createUserSession('owner-scope@fixture.example');
    await db().workspace.update({ where: { id: s.workspaceId }, data: { name: 'EMN Validation Sandbox', senderLegalName: null } });
    const { campaignId, stepId, listId, serviceVersionId } = await campaignFor(s, { draftService: true, mailboxName: 'EMN Validation Sandbox' });
    const lead = await prospect(s, listId, basecamp);
    ai.on('PERSONALIZATION', fixtureWriter(basecamp, serviceVersionId, draft => {
      draft.body = `${draft.body as string}\n\nBest,\nEMN Validation Sandbox`;
    })).on('FACT_CHECK', verbatimQa);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    const prompt = writerCalls()[0].user;
    expect(prompt).toContain(APPROVED_DESCRIPTION);
    expect(prompt).not.toContain('guaranteed viral growth');
    expect(prompt).not.toMatch(/Authorized (?:sender|company) name: EMN Validation Sandbox/);
    expect(result.status).toBe('BLOCKED');
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    const checks = (row.quality as { checks: Array<{ id: string; status: string; detail: string }> }).checks;
    expect(checks.find(check => check.id === 'sender_identity')).toMatchObject({ status: 'fail', detail: expect.stringContaining('EMN Validation Sandbox') });
    expect(row.scoreExplanation).toMatchObject({ senderIdentity: { sender: null, company: null },
      excludedServiceScope: [expect.objectContaining({ name: 'Growth retainer', reason: expect.stringMatching(/draft/) })] });
    expect(row.body).toBeNull();
    await expectNoOutbound(s.workspaceId);
  });

  it('uses the configured sender legal name and mailbox name', async () => {
    const s = await createUserSession('owner-sender@fixture.example');
    await db().workspace.update({ where: { id: s.workspaceId }, data: { name: 'EMN Validation Sandbox', senderLegalName: 'Elite Media Networks' } });
    const { campaignId, stepId, listId, serviceVersionId } = await campaignFor(s, { mailboxName: 'Morgan Lee' });
    const lead = await prospect(s, listId, basecamp);
    ai.on('PERSONALIZATION', fixtureWriter(basecamp, serviceVersionId)).on('FACT_CHECK', verbatimQa);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    expect(writerCalls()[0].user).toContain('Authorized sender name: Morgan Lee');
    expect(writerCalls()[0].user).toContain('Authorized company name: Elite Media Networks');
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    expect(row.scoreExplanation).toMatchObject({ senderIdentity: { sender: 'Morgan Lee', company: 'Elite Media Networks' } });
  });
});

describe('Phase 5: source collection', () => {
  async function researchLead(s: Session, website: string) {
    const host = new URL(website).hostname;
    const company = await db().company.create({ data: { workspaceId: s.workspaceId, name: 'Story Fixture', domain: host.replace(/^www\./, ''), website } });
    return addLead(s.workspaceId, `team@${host.replace(/^www\./, '')}`, { companyId: company.id, firstName: null });
  }
  const robots = (code: string, status = 200) => new ProviderError('fetcher', code === 'ROBOTS_MALFORMED' ? 'robots.txt response is malformed or incomplete' : 'disallowed by robots.txt', status, false, undefined, code);

  it('tries the permitted alternate host once when robots.txt is invalid, and classifies the failure', async () => {
    const s = await createUserSession('owner-storybrand@fixture.example');
    await addAiProvider(s.workspaceId);
    const lead = await researchLead(s, 'https://www.storybrand.example/');
    const quote = 'Story Fixture launched a new workshop series for small business owners.';
    const requested: string[] = [];
    fakes.fetcher.fetchPage = async (url: string) => {
      requested.push(url);
      if (new URL(url).hostname === 'www.storybrand.example') throw robots('ROBOTS_MALFORMED');
      if (url === 'https://storybrand.example/') return { url, status: 200, title: 'Story Fixture', text: quote, links: [] };
      throw new ProviderError('fetcher', `404 ${url}`, 404);
    };
    ai.on('FACT_EXTRACTION', req => ({ summary: '', industry: null, services: [], audience: null, businessModel: null,
      claims: [{ evidenceId: /evidenceId="([^"]+)"/.exec(req.user)![1], category: 'signal', text: quote, quote, confidence: 0.95 }] }));
    const research = await runResearch(s.workspaceId, { leadId: lead.id, autonomous: true });
    expect(requested.slice(0, 2)).toEqual(['https://www.storybrand.example/', 'https://storybrand.example/']);
    const report = await getReport(s.workspaceId, research!.reportId);
    expect(report.coverage).toMatchObject({ researchOutcome: null, sourceFailures: [expect.objectContaining({ code: 'INVALID_ROBOTS_RESPONSE' })] });
    expect(report.claims.map(claim => claim.quote)).toEqual([quote]);
  });

  it('never works around a robots restriction and reports it as insufficient context, not irrelevance', async () => {
    const s = await createUserSession('owner-spi@fixture.example');
    const { campaignId, stepId, listId } = await campaignFor(s);
    const lead = await researchLead(s, 'https://www.smartpassive.example/');
    await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId, leadId: lead.id } });
    const requested: string[] = [];
    fakes.fetcher.fetchPage = async (url: string) => { requested.push(url); throw robots('ROBOTS_DISALLOWED'); };
    const research = await runResearch(s.workspaceId, { leadId: lead.id, autonomous: true });
    expect(requested).toEqual(['https://www.smartpassive.example/']);
    const report = await getReport(s.workspaceId, research!.reportId);
    expect(report.coverage).toMatchObject({ researchOutcome: 'INSUFFICIENT_CONTEXT', sourceAccessOutcome: 'SOURCE_RESTRICTED' });
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { autonomous: true, delivery: true });
    expect(result.status).toBe('NEEDS_RESEARCH');
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    expect(row.error).toMatch(/^INSUFFICIENT_CONTEXT: SOURCE_RESTRICTED on https:\/\/www\.smartpassive\.example\/.*not a relevance decision/);
    expect(row.error).not.toMatch(/NO_RELEVANT_OPPORTUNITY/);
    expect(writerCalls()).toHaveLength(0);
    await expectNoOutbound(s.workspaceId);
  });
});
