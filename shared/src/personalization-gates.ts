export type GateStatus = 'PASS' | 'BLOCKED';
export type PersonalizationGateName = 'contactability' | 'research' | 'identity' | 'qualification' | 'serviceEligibility';

export interface PersonalizationGateInputs {
  contactable: boolean;
  researchSatisfied: boolean;
  identityVerified: boolean;
  qualified: boolean;
  serviceEligible: boolean;
}

/** ICP fit is scored independently; identity and contactability are separate outreach gates. */
export function evaluateIcpQualification(score: number, minimumScore: number) {
  const qualified = score >= minimumScore;
  return { qualified, decision: qualified ? 'QUALIFIED' as const : 'NOT_QUALIFIED' as const };
}

/** Keep the independent sendability predicates visible; any failed predicate blocks generation. */
export function evaluatePersonalizationGates(input: PersonalizationGateInputs) {
  const gates: Record<PersonalizationGateName, GateStatus> = {
    contactability: input.contactable ? 'PASS' : 'BLOCKED',
    research: input.researchSatisfied ? 'PASS' : 'BLOCKED',
    identity: input.identityVerified ? 'PASS' : 'BLOCKED',
    qualification: input.qualified ? 'PASS' : 'BLOCKED',
    serviceEligibility: input.serviceEligible ? 'PASS' : 'BLOCKED',
  };
  const blockedBy = (Object.entries(gates) as Array<[PersonalizationGateName, GateStatus]>)
    .filter(([, status]) => status === 'BLOCKED')
    .map(([name]) => name);
  return { gates, blockedBy, canGenerate: blockedBy.length === 0 };
}

export interface WorkspaceExclusion {
  id: string;
  version: number;
  name: string;
  match: boolean;
  scoped?: boolean;
  disqualifyingSignals: string[];
  reviewConditions: string[];
}

const POLICY_REASON = 'qualification_policy_version';

export function qualificationPolicyReason(icpVersion: number, rules: WorkspaceExclusion[]) {
  return { criterion: POLICY_REASON, icpVersion, rules: rules.map(({ id, version }) => `${id}:${version}`).sort() };
}

export function qualificationReasons(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)) : [];
}

export function isCurrentQualificationScore(
  score: { createdAt: Date; reasons: unknown; icp: { version: number; updatedAt: Date } | null } | null | undefined,
  rules: WorkspaceExclusion[],
) {
  if (!score?.icp || score.createdAt < score.icp.updatedAt) return false;
  const saved = qualificationReasons(score.reasons).find(reason => reason.criterion === POLICY_REASON);
  if (!saved) return rules.length === 0; // Legacy scores remain usable only without imported rules.
  const current = qualificationPolicyReason(score.icp.version, rules);
  return saved.icpVersion === current.icpVersion && JSON.stringify(saved.rules) === JSON.stringify(current.rules);
}

export function assessWorkspaceExclusions(rules: WorkspaceExclusion[], value: unknown, current: boolean) {
  const reasons = current ? qualificationReasons(value) : [];
  const key = (text: string) => text.trim().toLowerCase();
  const assessments = (condition: string) => reasons.filter(reason => typeof reason.criterion === 'string' &&
    key(reason.criterion) === key(condition) && Array.isArray(reason.claimIds) && reason.claimIds.length > 0);
  const excluded = rules.find(rule => (rule.match && (rule.disqualifyingSignals.length > 0 || !rule.reviewConditions.length)) ||
    rule.disqualifyingSignals.some(condition => assessments(condition).some(reason => reason.met === true)));
  const unknown = rules.find(rule => rule.disqualifyingSignals.some(condition =>
    !assessments(condition).some(reason => typeof reason.met === 'boolean')));
  const humanReview = rules.find(rule => rule.reviewConditions.length > 0 && (!rule.scoped || rule.match));
  return { excluded, unknown, humanReview };
}
