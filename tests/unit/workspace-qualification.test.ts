import { describe, expect, it } from 'vitest';
import { assessWorkspaceExclusions, evaluatePersonalizationGates, isCurrentQualificationScore, qualificationPolicyReason, type WorkspaceExclusion } from '../../shared/src/personalization-gates.js';

const signal = 'Requests an unapproved guarantee.';
const rule: WorkspaceExclusion = {
  id: 'policy', version: 1, name: 'Unapproved guarantees', match: false,
  disqualifyingSignals: [signal], reviewConditions: [],
};
const assessment = (met: boolean, claimIds = ['evidence']) => [{ criterion: signal, met, claimIds }];
const score = {
  createdAt: new Date('2026-11-28T12:00:00Z'),
  icp: { version: 1, updatedAt: new Date('2026-11-28T11:00:00Z') },
  reasons: [...assessment(false), qualificationPolicyReason(1, [rule])],
};

describe('workspace qualification exclusions', () => {
  it('blocks a confirmed disqualifying condition and a direct attribute match', () => {
    expect(assessWorkspaceExclusions([rule], assessment(true), true)).toEqual({ excluded: rule, unknown: undefined, humanReview: undefined });
    expect(assessWorkspaceExclusions([{ ...rule, match: true }], [], false).excluded?.id).toBe(rule.id);
  });

  it('clears an evidence-backed negative assessment', () => {
    expect(assessWorkspaceExclusions([rule], assessment(false), true))
      .toEqual({ excluded: undefined, unknown: undefined, humanReview: undefined });
  });

  it.each([{ reasons: [] }, { reasons: assessment(false, []) }, { reasons: assessment(true, []) }])('holds unknown conditions for review with reasons $reasons', ({ reasons }) => {
    const result = assessWorkspaceExclusions([rule], reasons, true);
    expect(result.excluded).toBeUndefined();
    expect(result.unknown).toEqual(rule);
  });

  it('treats suppression instructions as human review, without a hard exclusion', () => {
    const escalation = { ...rule, disqualifyingSignals: [], reviewConditions: ['Escalate proposed guarantees for human review.'] };
    expect(assessWorkspaceExclusions([escalation], assessment(true), true))
      .toEqual({ excluded: undefined, unknown: undefined, humanReview: escalation });
  });

  it('holds a matching scoped escalation for review and leaves unrelated prospects alone', () => {
    const scoped = { ...rule, disqualifyingSignals: [], reviewConditions: ['Human review.'], scoped: true, match: true };
    expect(assessWorkspaceExclusions([scoped], [], false)).toEqual({ excluded: undefined, unknown: undefined, humanReview: scoped });
    expect(assessWorkspaceExclusions([{ ...scoped, match: false }], [], false).humanReview).toBeUndefined();
  });

  it('invalidates scores after a rule import, rule revision, or ICP revision', () => {
    expect(isCurrentQualificationScore(score, [rule])).toBe(true);
    expect(isCurrentQualificationScore(score, [rule, { ...rule, id: 'imported' }])).toBe(false);
    expect(isCurrentQualificationScore(score, [{ ...rule, version: 2 }])).toBe(false);
    expect(isCurrentQualificationScore({ ...score, reasons: assessment(false) }, [rule])).toBe(false);
    expect(isCurrentQualificationScore({ ...score, icp: { ...score.icp, version: 2 } }, [rule])).toBe(false);
    expect(assessWorkspaceExclusions([rule], score.reasons, false).unknown).toEqual(rule);
  });

  it('allows draft generation only when qualification and the independent gates pass', () => {
    const rules = assessWorkspaceExclusions([rule], score.reasons, isCurrentQualificationScore(score, [rule]));
    const gates = { contactable: true, researchSatisfied: true, identityVerified: true, qualified: !rules.excluded && !rules.unknown, serviceEligible: true };
    expect(evaluatePersonalizationGates(gates).canGenerate).toBe(true);
    expect(evaluatePersonalizationGates({ ...gates, identityVerified: false }).canGenerate).toBe(false);
    expect(evaluatePersonalizationGates({ ...gates, researchSatisfied: false }).canGenerate).toBe(false);
    expect(evaluatePersonalizationGates({ ...gates, qualified: false }).canGenerate).toBe(false);
  });
});
