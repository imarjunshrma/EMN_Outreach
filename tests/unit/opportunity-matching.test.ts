import { describe, expect, it } from 'vitest';
import {
  assessOpportunity, assessOpportunityTiming, hasApprovedScope, isUuid, partitionCitationIds, queryableIds,
  researchContextOutcome, resolveDraftSender, unauthorizedSenderReferences, unsupportedNeedAssertions,
} from '../../shared/src/autonomous-evidence.js';
import { alternateCompanyHost } from '../../backend/src/services/intelligence.js';
import { citationIntegrity } from '../../backend/src/services/personalization.js';
import { OPPORTUNITY_FIXTURES, basecamp, iana, kitEducationalOnly, type OpportunityFixture } from '../fixtures/opportunity-matching/prospects.js';

const SERVICE = '11111111-1111-4111-8111-111111111111';
const NOW = Date.UTC(2026, 10, 29);

function assess(fixture: OpportunityFixture, overrides: Partial<OpportunityFixture['analysis']> = {}) {
  const claims = new Map(fixture.claims.map(claim => [claim.id, claim]));
  return assessOpportunity({
    analysis: { ...fixture.analysis, ...overrides, serviceVersionId: SERVICE },
    claims, contextClaims: fixture.claims, approvedServiceIds: new Set([SERVICE]), now: NOW,
  });
}

describe('Phase 1: four-dimension opportunity matching', () => {
  it.each(OPPORTUNITY_FIXTURES.map(fixture => [fixture.name + ' / ' + (fixture.failedDimensions?.join('+') || 'relevant'), fixture] as const))(
    '%s reaches the expected decision', (_label, fixture) => {
      const result = assess(fixture);
      expect(result.decision, JSON.stringify(result.dimensions)).toBe(fixture.expected);
      const failed = Object.entries(result.dimensions).filter(([, d]) => !d.met).map(([name]) => name);
      expect(failed).toEqual(fixture.failedDimensions ?? []);
    });

  it('keeps Basecamp and InfoQ opportunities defensible and separates source facts from hypotheses', () => {
    const result = assess(basecamp);
    expect(result.sourceFacts).toEqual([{ claimId: basecamp.claims[0].id, quote: basecamp.claims[0].quote }]);
    expect(result.hypotheses).toContain(basecamp.analysis.opportunity);
    expect(result.hypotheses.some(h => result.sourceFacts.some(f => f.quote === h))).toBe(false);
  });

  it('returns NO_RELEVANT_OPPORTUNITY with substantial research when any one dimension is missing', () => {
    expect(assess(basecamp, { serviceMatchClaimIds: [] }).dimensions.signal.met).toBe(false);
    expect(assess(basecamp, { serviceFit: null }).dimensions.service.met).toBe(false);
    expect(assess(basecamp, { contactTiming: null }).dimensions.timing.met).toBe(false);
    expect(assess(basecamp, { facts: [] }).dimensions.signal.met).toBe(false);
    const unapproved = assessOpportunity({ analysis: { ...basecamp.analysis, serviceVersionId: SERVICE },
      claims: new Map(basecamp.claims.map(c => [c.id, c])), approvedServiceIds: new Set(), now: NOW });
    expect(unapproved).toMatchObject({ decision: 'NO_RELEVANT_OPPORTUNITY', dimensions: { service: { met: false } } });
  });

  it('rejects a signal citation that is not an eligible claim', () => {
    const result = assess(basecamp, { serviceMatchClaimIds: [basecamp.claims[0].id, '22222222-2222-4222-8222-222222222222'] });
    expect(result.dimensions.signal).toMatchObject({ met: false, detail: expect.stringMatching(/not an eligible source claim/) });
  });

  it('never accepts an invented business problem, gap, goal or demand signal', () => {
    expect(unsupportedNeedAssertions(['They are struggling with a content gap in their funnel.'], ['They publish a podcast.']))
      .toEqual(['struggling', 'content gap']);
    expect(unsupportedNeedAssertions(['Their growth goals for 2027 include new markets.'], ['Our growth goals for 2027 include new markets.'])).toEqual([]);
    expect(assess(basecamp, { serviceFit: 'Basecamp needs help reaching more customers.' })).toMatchObject({
      decision: 'NO_RELEVANT_OPPORTUNITY', dimensions: { opportunity: { met: false } } });
  });

  it('does not treat educational content, archives or a bare year as a reason to contact now', () => {
    const timing = (signal: string, quote: string) => assessOpportunityTiming({ signal, reason: 'r', claimIds: [kitEducationalOnly.claims[0].id] },
      new Map([[kitEducationalOnly.claims[0].id, { quote }]]), NOW);
    expect(timing('LAUNCH', 'Our new guide shows creators how to grow an email list.')).toBe(false);
    expect(timing('ACTIVE_INITIATIVE', 'Tips for running your first email campaign.')).toBe(false);
    expect(timing('UPCOMING_EVENT', 'Read the 2027 creator economy report.')).toBe(false);
    expect(timing('RECENT_CHANGE', 'November 20, 2026 Ten tips for better newsletters.')).toBe(false);
    expect(timing('LAUNCH', 'Kit launched a paid newsletter recommendations feature.')).toBe(true);
    expect(timing('UPCOMING_EVENT', 'Creator Summit 2026 takes place on March 3, 2026.')).toBe(false);
    expect(timing('UPCOMING_EVENT', 'Creator Summit tickets are on sale for the event on January 14, 2027.')).toBe(true);
  });

  it('allows ongoing activity for a draft while retaining the delivery timing rule', () => {
    const fixture = kitEducationalOnly;
    const service = 'approved-service';
    const result = assessOpportunity({
      analysis: { ...fixture.analysis, serviceVersionId: service, contactTiming: null },
      claims: new Map(fixture.claims.map(claim => [claim.id, claim])),
      approvedServiceIds: new Set([service]),
      draftProfile: 'Kit publishes educational resources for creators.',
    });
    expect(result.decision).toBe('RELEVANT_OPPORTUNITY');
    expect(result.dimensions.timing.met).toBe(true);
  });

  it('rejects the IANA-style public-function match but keeps an explicit external engagement', () => {
    expect(assess(iana).dimensions.service.detail).toMatch(/public function/);
    const engagement = { ...iana, claims: [...iana.claims, { id: '00000000-0000-4000-8000-000000000033', category: 'signal',
      quote: 'IANA is inviting proposals from vendors to produce public education videos about root zone signing key changes.' }] };
    const result = assess(engagement, { serviceMatchClaimIds: ['00000000-0000-4000-8000-000000000033'],
      facts: [{ statement: 'IANA invites proposals for education videos.', claimId: '00000000-0000-4000-8000-000000000033' }] });
    expect(result.dimensions.service.met).toBe(true);
  });
});

describe('Phase 2: structured citation IDs', () => {
  const a = '9ac91bfa-50f1-4b65-8f84-4707d0416f50';
  const b = '051b97ba-60ef-4385-ab08-fa156b5740cd';

  it('treats two IDs in one string as malformed instead of passing it to a UUID query (First Round regression)', () => {
    expect(partitionCitationIds([`${a}, ${b}`])).toEqual({ ids: [], malformed: [`${a}, ${b}`], ineligible: [] });
    expect(partitionCitationIds([a, b, a])).toEqual({ ids: [a, b], malformed: [], ineligible: [] });
    expect(partitionCitationIds([a, 'ghost', 7, null], new Set([b]))).toEqual({ ids: [], malformed: ['ghost', '7', 'null'], ineligible: [a] });
    expect(queryableIds([a, `${a},${b}`, '', b])).toEqual([a, b]);
    expect(isUuid(`${a} ${b}`)).toBe(false);
  });

  it('reports every malformed or ineligible citation field of writer and QA output', () => {
    const analysis = { qualification: 'POSSIBLE_FIT', businessModel: { statement: null, basis: 'UNKNOWN', claimIds: [] },
      facts: [{ statement: 'x', claimId: `${a}, ${b}` }], inferences: [{ statement: 'y', claimIds: [b] }], unknowns: [], opportunity: null,
      contactTiming: null, serviceFit: null, serviceVersionId: null, serviceMatchClaimIds: [a], confidence: 0, missingInformation: [], recommendedApproach: null } as const;
    const problems = citationIntegrity({ usedClaimIds: [a, `${a},${b}`], opportunityAnalysis: analysis as never },
      [{ claimIds: [a] }, { claimIds: [`${a}, ${b}`] }], new Set([a]));
    expect(problems).toEqual([
      'usedClaimIds has 1 malformed reference(s)',
      'facts[0].claimId has 1 malformed reference(s)',
      'inferences[0].claimIds cites 1 claim(s) not supplied to the writer',
      'factCheck[1].claimIds has 1 malformed reference(s)',
    ]);
    expect(citationIntegrity({ usedClaimIds: [a], opportunityAnalysis: { ...analysis, facts: [], inferences: [] } as never }, [{ claimIds: [a] }], new Set([a]))).toEqual([]);
  });
});

describe('Phase 3: approved service scope', () => {
  it.each([
    'TEST DRAFT: social distribution for creators.',
    '[Draft] Event amplification.',
    'Event amplification (pending approval).',
    'Event amplification. Deliverables TBD.',
    'Placeholder description for the service.',
  ])('holds unapproved scope out of production copy: %s', (description) => {
    expect(hasApprovedScope({ description, deliverables: [] })).toBe(false);
  });

  it('checks deliverables, problems and outcomes, and keeps approved scope', () => {
    expect(hasApprovedScope({ description: 'Event amplification.', deliverables: ['Speaker clips', 'Recap reel (to be confirmed)'] })).toBe(false);
    expect(hasApprovedScope({ description: 'Event amplification.', deliverables: ['Speaker clips'], desiredOutcomes: ['Draft: more signups'] })).toBe(false);
    expect(hasApprovedScope({ description: 'Event amplification for conferences.', deliverables: ['Speaker clips', 'Recap reel'] })).toBe(true);
    expect(hasApprovedScope({ description: 'Drafting support for launch announcements.', deliverables: ['Draft review of copy'] })).toBe(true);
  });
});

describe('Phase 4: sender identity', () => {
  it('never falls back to the workspace display name without an explicit policy', () => {
    expect(resolveDraftSender({ workspaceName: 'Sandbox', approvedCompany: 'Sandbox', mailboxName: 'Sandbox' })).toEqual({ company: '', sender: '' });
    expect(resolveDraftSender({ workspaceName: 'Sandbox', mailboxName: 'outreach@sandbox.example' })).toEqual({ company: '', sender: '' });
    expect(resolveDraftSender({ workspaceName: 'Sandbox', mailboxName: 'Morgan Lee', approvedCompany: 'Elite Media Networks' }))
      .toEqual({ company: 'Elite Media Networks', sender: 'Morgan Lee' });
    // The configured sender legal name is the explicit policy, even when it equals the workspace name.
    expect(resolveDraftSender({ workspaceName: 'Elite Media Networks', legalName: 'Elite Media Networks', approvedCompany: 'Elite Media Networks' }))
      .toEqual({ company: 'Elite Media Networks', sender: 'Elite Media Networks' });
  });

  it('flags a draft that signs with the workspace display name', () => {
    expect(unauthorizedSenderReferences('Thanks,\nEMN Validation Sandbox', { authorized: ['', ''], workspaceName: 'EMN Validation Sandbox' })).toEqual(['EMN Validation Sandbox']);
    expect(unauthorizedSenderReferences('Thanks,\nMorgan', { authorized: ['Morgan', 'Elite Media Networks'], workspaceName: 'EMN Validation Sandbox' })).toEqual([]);
    expect(unauthorizedSenderReferences('Thanks, Elite Media Networks', { authorized: ['Elite Media Networks'], workspaceName: 'Elite Media Networks' })).toEqual([]);
    expect(unauthorizedSenderReferences('A sandboxed preview', { authorized: [], workspaceName: 'Sandbox' })).toEqual([]);
  });
});

describe('Phase 5: source access outcomes', () => {
  it('reports an access failure as insufficient context, never as irrelevance', () => {
    expect(researchContextOutcome(0, [{ code: 'INVALID_ROBOTS_RESPONSE', url: 'https://a.example/' }, { code: 'SOURCE_UNAVAILABLE', url: 'https://b.example/' }]))
      .toEqual({ outcome: 'INSUFFICIENT_CONTEXT', sourceAccess: 'INVALID_ROBOTS_RESPONSE' });
    expect(researchContextOutcome(0, [{ code: 'SOURCE_RESTRICTED', url: 'https://a.example/' }]).sourceAccess).toBe('SOURCE_RESTRICTED');
    expect(researchContextOutcome(0, [])).toEqual({ outcome: 'INSUFFICIENT_CONTEXT', sourceAccess: null });
    expect(researchContextOutcome(2, [{ code: 'SOURCE_RESTRICTED', url: 'https://a.example/' }])).toEqual({ outcome: null, sourceAccess: null });
  });

  it('derives the other canonical host as a separate, bounded alternative source', () => {
    expect(alternateCompanyHost('https://www.storybrand.example/start?x=1')).toBe('https://storybrand.example/');
    expect(alternateCompanyHost('http://smartpassive.example')).toBe('https://www.smartpassive.example/');
    expect(alternateCompanyHost('https://10.0.0.1/')).toBeNull();
    expect(alternateCompanyHost('not a url')).toBeNull();
  });
});
