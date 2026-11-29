import { describe, expect, it } from 'vitest';
import { applyDraftRelevance, type QualityReport } from '../../shared/src/quality.js';
import { DraftFactCheckOutput, FactCheckOutput } from '../../shared/src/ai-schemas.js';
import { draftTargetScope, uncoveredDraftText } from '../../shared/src/autonomous-evidence.js';

const review = {
  targeting: 3, observation: 3, businessAndAudience: 3, opportunity: 3,
  serviceFit: 3, specificValue: 3, naturalLanguage: 3, reason: 'Concrete extension of existing material for its audience.',
};

function report(factualPass = true): QualityReport {
  return {
    policyVersion: 2, score: 100, passed: factualPass, wordCount: 45, scoreExplanation: [], scoreDisclaimer: '',
    checks: [{ id: 'fact_check', label: 'Factual accuracy', status: factualPass ? 'pass' : 'fail', detail: 'Fixture factual verdict' }],
  };
}

describe('commercial review independent of factual QA', () => {
  it.each([
    ['Voice Coaches repurposing an existing episode', review, true],
    ['GloCoach generic expansion pitch', { ...review, businessAndAudience: 1, opportunity: 1, specificValue: 1 }, false],
    ['Coach pitching production it already demonstrates', { ...review, opportunity: 1, specificValue: 1 }, false],
    ['Cassi district links with no commercial project', { ...review, opportunity: 0, serviceFit: 1 }, false],
    ['Max routine updates with no credible service fit', { ...review, opportunity: 0, serviceFit: 0 }, false],
  ] as const)('%s', (_scenario, assessment, passed) => {
    const original = report();
    applyDraftRelevance(original, assessment);
    expect(original.passed).toBe(passed);
    expect(original.checks[0].status).toBe('pass');
    expect(original.score).toBeLessThan(passed ? 100 : 50);
  });

  it.each([
    [{ firstName: 'Voice', lastName: 'Coaches', title: 'Voice Coaches', companyName: 'Voice Coaches' }, false, 'READY_COMPANY'],
    [{ firstName: 'Laura', lastName: 'Song', title: 'Director of Coaches', companyName: 'GloCoach' }, true, 'READY_PERSON'],
    [{ firstName: 'Sai', lastName: 'Vamsi', title: 'Coaches', companyName: 'Coach' }, false, 'READY_COMPANY'],
    [{ firstName: 'Cassi', lastName: 'Anander', title: 'Coaches', companyName: 'Meriwether County School District' }, false, 'READY_COMPANY'],
    [{ firstName: 'Max', lastName: 'Warren', title: 'Coaches', companyName: 'Meriwether County School District' }, false, 'READY_COMPANY'],
  ] as const)('uses the appropriate targeting scope for %j', (profile, corroborated, expected) => {
    expect(draftTargetScope(profile, true, corroborated)).toBe(expected);
  });

  it('keeps fabricated or uncovered claims blocked even with a strong commercial assessment', () => {
    const original = report(false);
    applyDraftRelevance(original, review);
    expect(original.passed).toBe(false);
    expect(uncoveredDraftText('The district’s results doubled.', ["The district's results"])).toEqual(['The district’s results doubled.']);
  });

  it('requires a commercial assessment only on the draft QA schema', () => {
    expect(FactCheckOutput.safeParse({ sentences: [] }).success).toBe(true);
    expect(DraftFactCheckOutput.safeParse({ sentences: [] }).success).toBe(false);
    expect(DraftFactCheckOutput.safeParse({ sentences: [], draftRelevance: review }).success).toBe(true);
  });
});
