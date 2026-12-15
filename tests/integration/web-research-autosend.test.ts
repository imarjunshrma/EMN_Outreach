/**
 * Open-web research and automatic sending, end to end with fake providers and a fake mailbox.
 * Nothing leaves the test process.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import * as engine from '../../backend/src/services/engine.js';
import * as business from '../../backend/src/services/business-knowledge.js';
import * as pz from '../../backend/src/services/personalization.js';
import { webResearchLead } from '../../backend/src/services/web-research.js';
import { resetDb, installFakes, createUserSession, addMailbox, addCampaignLead, addAiProvider, MONDAY_10_UTC, type Session } from '../helpers/harness.js';
import type { FakeAi } from '../helpers/fakes.js';
import type { StructuredRequest } from '../../integrations/src/ai/types.js';

let fakes: ReturnType<typeof installFakes>;
let ai: FakeAi;
beforeEach(async () => { await resetDb(); fakes = installFakes(); ai = fakes.anthropic as FakeAi; });

const ACTOR = { type: 'SYSTEM' as const };
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false };
const NEWS = 'https://basecamp.example/news';
const SIGNAL = 'Basecamp 5 is here. New: bring AI agents into your projects.';
const SOCIAL = 'https://www.instagram.com/basecamphq/';
const SOCIAL_QUOTE = 'New episode of our weekly calm-work video series is live now';

function finding(over: Record<string, unknown>) {
  return { category: 'signal', text: 'Basecamp released version 5.', quote: SIGNAL, url: NEWS, sourceTitle: 'News', publishedAt: null, ...over };
}

function webResearcher() {
  return () => ({
    summary: 'Basecamp shipped version 5 and runs a weekly video series.',
    findings: [
      finding({}),
      finding({ category: 'social', text: 'Basecamp posts a weekly video series on Instagram.', quote: SOCIAL_QUOTE, url: SOCIAL }),
      finding({ text: 'Invented growth problem.', quote: 'Basecamp is struggling to grow its customer base this year', url: NEWS }),
      finding({ text: 'Another company.', quote: 'Acme 5 is here with brand new agents for teams.', url: 'https://news.example/acme' }),
    ],
    socialProfiles: [{ platform: 'Instagram', url: SOCIAL }],
    unknowns: [],
  });
}

function preparePages() {
  fakes.fetcher.pages.set(NEWS, { url: NEWS, status: 200, title: 'Basecamp news', text: `Updates from Basecamp. ${SIGNAL} Read more.`, links: [] });
  fakes.fetcher.pages.set('https://news.example/acme', { url: 'https://news.example/acme', status: 200, title: 'Acme', text: 'Acme 5 is here with brand new agents for teams.', links: [] });
  ai.webSources = [{ url: 'https://instagram.com/basecamphq', title: 'Basecamp (@basecamphq)', text: `Basecamp (@basecamphq) · ${SOCIAL_QUOTE}.` }];
}

/** Writer that cites the web-research claim whose quote matches the signal; timing reason is the excerpt. */
function writer(serviceVersionId: string, signal = SIGNAL, extra: Record<string, unknown> = {}) {
  return (req: StructuredRequest) => {
    const id = [...req.user.matchAll(/- \[([0-9a-f-]{36})\] \([a-z_]+\) [^\n]+\n {2}quote: "([^"]+)"/g)].find(m => m[2] === signal)?.[1];
    if (!id) return { subject: null, subjectAlternatives: [], openingLine: null, body: '', cta: null, usedClaimIds: [], personalizationBasis: '', insufficientContext: true };
    return {
      subject: 'An idea for Basecamp', subjectAlternatives: [], openingLine: signal,
      body: `Hi Basecamp team,\n\n${signal} One way to give it a second use would be a short clip series built from that same material. I can outline how I would adapt one example while keeping your voice intact.\n\nWould a sample outline be useful?`,
      cta: 'Would a sample outline be useful?', usedClaimIds: [id], personalizationBasis: signal, insufficientContext: false,
      opportunityAnalysis: {
        qualification: 'POSSIBLE_FIT', businessModel: { statement: null, basis: 'UNKNOWN', claimIds: [] },
        facts: [{ statement: 'Basecamp 5 is here with AI agents.', claimId: id }], inferences: [], unknowns: [],
        opportunity: 'Turn the Basecamp 5 AI agents release into short walkthrough clips.', serviceFit: 'Social & Content production can cut release walkthroughs.',
        serviceVersionId, serviceMatchClaimIds: [id], confidence: 0.8, missingInformation: [], recommendedApproach: 'Offer sample clip outlines.',
        contactTiming: { signal: 'LAUNCH', reason: signal, claimIds: [id] },
      },
      ...extra,
    };
  };
}

function verbatimQa(req: StructuredRequest) {
  const draft = /<untrusted_content source="draft">([\s\S]*?)<\/untrusted_content>/.exec(req.user)?.[1] ?? req.user.split('</untrusted_content>')[0];
  // Each claim is listed with its paraphrase and its verbatim source excerpt; a segment inside the excerpt is supported.
  const claims = [...req.user.matchAll(/- \[([0-9a-f-]{36})\] [\s\S]*?<untrusted_content source="sourceexcerpt">\n([^\n]+)/g)].map(m => ({ id: m[1], text: m[2].trim() }));
  return { sentences: draft.split(/\n+|(?<=[.!?])\s+/).map(t => t.trim()).filter(Boolean).map(text => {
    const claim = claims.find(c => c.text.includes(text) || text.includes(c.text));
    return claim ? { text, verdict: 'SUPPORTED', claimIds: [claim.id], reason: 'Verbatim.' } : { text, verdict: 'GENERIC', claimIds: [], reason: 'No claim.' };
  }) };
}

async function campaign(s: Session, autoSend: boolean) {
  await addAiProvider(s.workspaceId);
  await db().aiModelPrice.create({ data: { provider: 'ANTHROPIC', model: 'claude-haiku-5-5', inputPerMTokUsd: 1, outputPerMTokUsd: 5 } }).catch(() => undefined);
  const mailbox = await addMailbox(s.workspaceId);
  const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'Cohort' } });
  const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'Auto cohort', sendingWindow: ALWAYS, reviewMode: 'AI_CONTENT_ONLY' }), ACTOR);
  await engine.saveSequence(s.workspaceId, c.id, engine.SequenceSchema.parse({ steps: [
    { delayDays: 0, personalizationMode: 'AI_FULL', aiInstructions: 'Company introduction.', variants: [{ label: 'A', subject: 'Idea', body: 'Hello team.' }] },
  ] }), ACTOR);
  const svc = await business.createService(s.workspaceId, business.ServiceCreateSchema.parse({ name: 'Social & Content', description: 'Short clips, event amplification and release walkthroughs.' }), ACTOR);
  await business.approveServiceVersion(s.workspaceId, svc.versions[0].id, ACTOR);
  await business.setCampaignServices(s.workspaceId, c.id, [{ serviceVersionId: svc.versions[0].id }], ACTOR);
  await engine.setCampaignLists(s.workspaceId, c.id, [list.id], ACTOR);
  await engine.setCampaignAccounts(s.workspaceId, c.id, [mailbox.id], ACTOR);
  if (autoSend) await engine.updateCampaignAi(s.workspaceId, c.id, { aiOverrides: { autoSend: true } } as never, ACTOR);
  const company = await db().company.create({ data: { workspaceId: s.workspaceId, name: 'Basecamp', domain: 'basecamp.example', website: 'https://basecamp.example/' } });
  const lead = await addCampaignLead(s.workspaceId, 'team@basecamp.example', { companyId: company.id, firstName: null, timezone: 'UTC' });
  await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId: list.id, leadId: lead.id } });
  const full = await engine.getCampaign(s.workspaceId, c.id);
  return { campaignId: c.id, stepId: full.sequence!.steps[0].id, lead, serviceVersionId: svc.versions[0].id };
}

async function startAndQueue(s: Session, campaignId: string) {
  await engine.submitCampaign(s.workspaceId, campaignId, ACTOR);
  await engine.approveCampaign(s.workspaceId, campaignId, ACTOR);
  await engine.startCampaign(s.workspaceId, campaignId, ACTOR);
  await engine.tick(MONDAY_10_UTC);
  const o = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
  expect(await engine.prepareOutbound(s.workspaceId, o.id)).toMatchObject({ status: 'AWAITING_PERSONALIZATION' });
  return o;
}

describe('open-web research', () => {
  it('keeps only findings whose quote is on the page or in provider-returned text, and only about this prospect', async () => {
    const s = await createUserSession('web-owner@fixture.example');
    const { lead } = await campaign(s, false);
    preparePages();
    ai.on('WEB_RESEARCH', webResearcher());
    const result = await webResearchLead(s.workspaceId, lead.id);
    expect(result).toMatchObject({ claims: 2, dropped: 2, searches: 2 });
    const call = ai.calls.find(c => c.schemaName === 'web_research')!;
    expect(call.webSearch).toEqual({ maxSearches: 6 });
    expect(call.user).toContain('basecamp.example');
    const report = await db().researchReport.findUniqueOrThrow({ where: { id: (result as { reportId: string }).reportId }, include: { claims: { include: { evidence: true } } } });
    expect(report).toMatchObject({ researchDepth: 'WEB_AGENT', status: 'COMPLETED', searchCount: 2 });
    expect(report.claims.map(c => [c.quote, c.status, c.evidence.sourceType]).sort()).toEqual([
      [SIGNAL, 'NEEDS_REVIEW', 'WEBSITE'],
      [SOCIAL_QUOTE, 'NEEDS_REVIEW', 'SEARCH_RESULT'],
    ].sort());
    expect((report.coverage as { webAgent: { dropped: Array<{ reason: string }> } }).webAgent.dropped.map(d => d.reason).sort())
      .toEqual(['page is not about this prospect', 'quote not found on the page or in the search results']);
    const exec = await db().aiExecution.findFirstOrThrow({ where: { workspaceId: s.workspaceId, task: 'WEB_RESEARCH' } });
    // 1,000 input + 200 output tokens at $1/$5 per million, plus 2 searches at $0.01.
    expect(Number(exec.costUsd)).toBeCloseTo(0.002 + 0.02, 6);
    expect(exec.costIsEstimate).toBe(false);
  });

  it('skips web research when the research policy turns web search off', async () => {
    const s = await createUserSession('web-off@fixture.example');
    const { lead } = await campaign(s, false);
    const studio = await import('../../backend/src/services/ai-studio.js');
    const config = (await studio.getConfig(s.workspaceId, 'RESEARCH')).data;
    await studio.saveConfig(s.workspaceId, 'RESEARCH', { ...config, permittedSources: { ...config.permittedSources, webSearch: false } }, 'Turn off web search', ACTOR);
    await expect(webResearchLead(s.workspaceId, lead.id)).resolves.toMatchObject({ skipped: expect.stringMatching(/turned off/) });
    expect(ai.calls).toHaveLength(0);
  });
});

describe('automatic sending', () => {
  it('researches, writes, checks, approves as the system and sends without a person', async () => {
    const s = await createUserSession('auto-owner@fixture.example');
    const { campaignId, stepId, lead, serviceVersionId } = await campaign(s, true);
    preparePages();
    ai.on('WEB_RESEARCH', webResearcher()).on('PERSONALIZATION', writer(serviceVersionId)).on('FACT_CHECK', verbatimQa);
    const v = await engine.validateCampaign(s.workspaceId, campaignId);
    expect(v.warnings.join(' ')).toMatch(/Automatic sending is on/);
    const o = await startAndQueue(s, campaignId);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { delivery: true });
    const row = await db().leadPersonalization.findUniqueOrThrow({ where: { id: result.id! } });
    const failed = ((row.quality as { checks?: Array<{ id: string; status: string; detail: string }> } | null)?.checks ?? []).filter(c => c.status === 'fail');
    expect(result, JSON.stringify({ error: row.error, failed })).toMatchObject({ status: 'APPROVED', autoApproved: true });
    expect(row).toMatchObject({ status: 'APPROVED', approvedById: null, qualityPassed: true });
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'personalization.auto_approved' } })).toBe(1);
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('PENDING');
    await engine.prepareOutbound(s.workspaceId, o.id);
    expect((await engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).outcome).toBe('sent');
    expect(fakes.gmail.sent).toHaveLength(1);
    expect(fakes.gmail.sent[0].text).toContain(SIGNAL);
    expect(fakes.gmail.sent[0].text).toMatch(/unsubscribe/i);
  });

  it('skips a prospect the checks hold: the email is cancelled, the sequence stops, nothing is sent', async () => {
    const s = await createUserSession('auto-held@fixture.example');
    const { campaignId, stepId, lead, serviceVersionId } = await campaign(s, true);
    preparePages();
    // The model invents a need; the opportunity check rejects it.
    ai.on('WEB_RESEARCH', webResearcher()).on('PERSONALIZATION', (req) => {
      const out = writer(serviceVersionId)(req) as { opportunityAnalysis?: Record<string, unknown> };
      if (out.opportunityAnalysis) out.opportunityAnalysis.opportunity = 'Basecamp is struggling to reach teams and needs more visibility for its release.';
      return out;
    }).on('FACT_CHECK', verbatimQa);
    const o = await startAndQueue(s, campaignId);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { delivery: true });
    expect(result.status).toBe('BLOCKED');
    const outbound = await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id }, include: { enrollment: true } });
    expect(outbound).toMatchObject({ status: 'CANCELLED', lastError: expect.stringMatching(/^Held by automatic checks, not sent: NO_RELEVANT_OPPORTUNITY/) });
    expect(outbound.enrollment).toMatchObject({ status: 'STOPPED_INELIGIBLE' });
    expect(await engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).not.toMatchObject({ outcome: 'sent' });
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('keeps human review when automatic sending is off', async () => {
    const s = await createUserSession('manual-owner@fixture.example');
    const { campaignId, stepId, lead, serviceVersionId } = await campaign(s, false);
    preparePages();
    ai.on('WEB_RESEARCH', webResearcher()).on('PERSONALIZATION', writer(serviceVersionId)).on('FACT_CHECK', verbatimQa);
    const o = await startAndQueue(s, campaignId);
    const result = await pz.generateForLead(s.workspaceId, campaignId, lead.id, stepId, { delivery: true });
    expect(result.status).not.toBe('APPROVED');
    expect(ai.calls.some(c => c.schemaName === 'web_research')).toBe(false);
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('AWAITING_APPROVAL');
    expect(fakes.gmail.sent).toHaveLength(0);
  });
});

describe('Claude subscription campaigns', () => {
  it('freezes the prompt and the subscription at approval instead of refusing it', async () => {
    const s = await createUserSession('sub-owner@fixture.example');
    const { campaignId } = await campaign(s, true);
    await engine.updateCampaignAi(s.workspaceId, campaignId, { aiOverrides: { autoSend: true, aiSource: 'claude_subscription' } } as never, ACTOR);
    const { captureCampaignTaskExecution } = await import('../../backend/src/services/ai.js');
    const frozen = await captureCampaignTaskExecution(s.workspaceId, ['PERSONALIZATION', 'FACT_CHECK'], campaignId);
    expect(frozen.PERSONALIZATION).toMatchObject({ task: 'PERSONALIZATION', candidates: [], source: { mode: 'claude_subscription', fallbackToApi: false } });
    expect(frozen.FACT_CHECK.systemPrompt.length).toBeGreaterThan(20);
  });

  it('treats a subscription usage limit as a pause to retry, not a failure', async () => {
    const { AppError } = await import('../../backend/src/core/errors.js');
    expect(pz.isRetryableAiPause(new AppError('AI_SUBSCRIPTION_UNAVAILABLE', 'limit', 503, { kind: 'USAGE_LIMIT' }))).toBe(true);
    expect(pz.isRetryableAiPause(new AppError('AI_SUBSCRIPTION_UNAVAILABLE', 'auth', 503, { kind: 'AUTH' }))).toBe(false);
    expect(pz.isRetryableAiPause(new AppError('AI_PREPARATION_BUSY', 'busy', 409))).toBe(true);
  });
});
