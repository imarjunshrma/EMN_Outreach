import { FactCheckOutput } from '../../shared/src/ai-schemas.js';
import { describe, expect, it } from 'vitest';
import { assessOpportunityTiming, assessPreparationEvidence, hasApprovedScope, hasCommercialOutreachContext, resolveDraftSender, sourceFailureCode, uncoveredDraftText } from '../../shared/src/autonomous-evidence.js';

const companyWebsite = 'https://signalwork.example/';
const quote = 'Signalwork publishes a weekly consulting podcast.';
const claim = {
  status: 'NEEDS_REVIEW', confidence: 0.95, quote,
  evidence: { sourceType: 'WEBSITE', url: companyWebsite, content: 'About us. ' + quote },
};

describe('autonomous preparation evidence', () => {
  it('accepts a pending first-party observation without changing its human review status', () => {
    expect(assessPreparationEvidence(claim, companyWebsite)).toBe('STRONGLY_SUPPORTED_OBSERVATION');
    expect(claim.status).toBe('NEEDS_REVIEW');
  });

  it('honors explicit rejection even if the exact quote is present', () => {
    expect(assessPreparationEvidence({ ...claim, status: 'REJECTED' }, companyWebsite)).toBe('UNSUPPORTED');
  });

  it('requires provenance and exact source support independently of extraction confidence', () => {
    expect(assessPreparationEvidence({ ...claim, evidence: { ...claim.evidence, content: 'No such quote.' } }, companyWebsite)).toBe('UNCERTAIN');
    expect(assessPreparationEvidence({ ...claim, evidence: { ...claim.evidence, url: 'https://unrelated.example/' } }, companyWebsite)).toBe('UNCERTAIN');
  });

  it('fails closed when QA omits any text, even when that text shares a line with a cited statement', () => {
    const body = quote + ' Your audience doubled last month.';
    expect(uncoveredDraftText('Subject\n' + body, ['Subject', quote])).toEqual([body]);
    expect(uncoveredDraftText('Subject\n' + quote + ' Would an outline help?', ['Subject', quote, 'Would an outline help?'])).toEqual([]);
  });
});

describe('live validation regressions', () => {
  const id = '9ac91bfa-50f1-4b65-8f84-4707d0416f50';
  const other = '051b97ba-60ef-4385-ab08-fa156b5740cd';

  it('accepts separately structured UUID citations and rejects the combined-ID persistence regression', () => {
    const sentence = { text: 'The company publishes a newsletter.', verdict: 'SUPPORTED', reason: 'Both sources confirm it.' };
    expect(FactCheckOutput.safeParse({ sentences: [{ ...sentence, claimIds: [id, other] }] }).success).toBe(true);
    expect(FactCheckOutput.safeParse({ sentences: [{ ...sentence, claimIds: [id + ', ' + other] }] }).success).toBe(false);
    expect(FactCheckOutput.safeParse({ sentences: [{ ...sentence, claimId: id + ', ' + other }] }).success).toBe(false);
  });

  it('distinguishes a product release and a scheduled conference from publishing activity alone', () => {
    const timing = (signal: string, quote: string) => assessOpportunityTiming({ signal, reason: 'Source-backed timing', claimIds: [id] }, new Map([[id, { quote }]]));
    expect(timing('LAUNCH', 'Basecamp 5 is here. New: bring AI agents to Basecamp.')).toBe(true);
    expect(timing('RECENT_CHANGE', 'Basecamp now has official connectors for three tools.')).toBe(true);
    expect(assessOpportunityTiming({ signal: 'RECENT_CHANGE', reason: 'Dated release', claimIds: [id] },
      new Map([[id, { quote: 'November 17, 2026 Write together in Basecamp Collaborating in Basecamp just got easier.' }]]),
      Date.UTC(2026, 10, 29))).toBe(true);
    expect(timing('UPCOMING_EVENT', 'QCon Software Development Conference registration opens in March.')).toBe(true);
    expect(timing('ACTIVE_INITIATIVE', 'Kit publishes how-to guides for earning a living online.')).toBe(false);
    expect(timing('RECENT_CHANGE', 'IANA publishes announcements and consultations.')).toBe(false);
  });

  it('filters service scope labeled draft even if the service itself is approved', () => {
    expect(hasApprovedScope({ description: 'TEST DRAFT: distribution services.', deliverables: [] })).toBe(false);
    expect(hasApprovedScope({ description: 'Event coverage.', deliverables: ['Live session clips'] })).toBe(true);
  });

  it('distinguishes restrictions, malformed robots, and unavailable sources', () => {
    expect(sourceFailureCode('ROBOTS_HTTP_ERROR', 403)).toBe('SOURCE_RESTRICTED');
    expect(sourceFailureCode('ROBOTS_MALFORMED', 200)).toBe('INVALID_ROBOTS_RESPONSE');
    expect(sourceFailureCode('ROBOTS_TIMEOUT')).toBe('SOURCE_UNAVAILABLE');
  });
});

it('uses explicit sender settings and omits a defaulted workspace display name', () => {
  expect(resolveDraftSender({ workspaceName: 'Sandbox', approvedCompany: 'Sandbox' })).toEqual({ company: '', sender: '' });
  expect(resolveDraftSender({ mailboxName: 'Morgan', legalName: 'Elite Media Networks', workspaceName: 'Sandbox' }))
    .toEqual({ company: 'Elite Media Networks', sender: 'Morgan' });
});

it('blocks routine public-service updates while allowing a documented external opportunity', () => {
  const context = [{ quote: 'The IANA role is a public service. The registries we maintain are openly published.' }];
  expect(hasCommercialOutreachContext(context, [{ quote: 'The root zone began using a new key.' }])).toBe(false);
  expect(hasCommercialOutreachContext(context, [{ quote: 'We are seeking sponsors for the upcoming public education campaign.' }])).toBe(true);
});
