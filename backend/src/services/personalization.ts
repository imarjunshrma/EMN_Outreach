import { z } from 'zod';
import { createHash } from 'node:crypto';
import { db, Prisma } from '../core/db.js';
import { sha256 } from '../core/crypto.js';
import { AppError, NotFound } from '../core/errors.js';
import { audit, publish, notifyWorkspace, WORKER_ACTOR, type Actor } from '../core/audit.js';
import { acquireLock } from '../core/redis.js';
import { enqueue, QUEUES, queue } from '../core/queues.js';
import { logger } from '../core/logger.js';
import { wrapUntrusted, neutralizeTags, quoteIsSupported } from '../../../integrations/src/ai/guard.js';
import { instructionText, KnowledgeSchema, type ResolvedConfig } from '../../../shared/src/ai-studio.js';
import { applyDraftRelevance, runQualityChecks, similarity, type QualityReport, type FactCheckSentence } from '../../../shared/src/quality.js';
import { assessOpportunity, assessPreparationEvidence, describeOpportunityGap, draftTargetScope, hasApprovedScope, isCompanySource, partitionCitationIds, queryableIds, researchContextOutcome, resolveDraftSender, uncoveredDraftText, unauthorizedSenderReferences, unsupportedNeedAssertions } from '../../../shared/src/autonomous-evidence.js';
import type { DraftRelevance, Personalization } from '../../../shared/src/ai-schemas.js';
import { checkRuleTriggerTerms, renderOutreachRules, renderRelevantExamples, retrieveRelevantExamples, type OutreachExampleLike } from '../../../shared/src/outreach-brain.js';
import { filterEligibleServices } from '../../../shared/src/service-eligibility.js';
import { identityFromScoreReason, verifyProspectIdentity } from '../../../shared/src/identity.js';
import { assessWorkspaceExclusions, evaluatePersonalizationGates, isCurrentQualificationScore, qualificationReasons } from '../../../shared/src/personalization-gates.js';
import { runAi, estimateCallCost, routeLimits } from './ai.js';
import { effectiveSnapshot, resolveFromSnapshot, renderProfilePrompt, configHash, type AiSnapshot } from './ai-studio.js';
import { currentProspectReportIds, factCheck, prospectReportScope, runResearch } from './intelligence.js';
import { canContact, isSuppressed } from './compliance.js';
import { readSettings } from './workspace.js';
import { getImportExclusions, prospectExclusionSubject, prospectQualificationScore } from './knowledge-import-apply.js';
import * as outreachBrain from './outreach-brain.js';
import { indexMemoryItems, searchMemory, type MemoryItem } from './intelligence-memory.js';
import { webResearchLead, webVerifiedEvidenceIds, WEB_AGENT_DEPTH } from './web-research.js';

// =====================================================================================
// Individual prospect personalization engine
//
//   research (evidence-backed claims) + resolved instructions (workspace → profile → campaign →
//   ICP → step → variant → prospect) + business knowledge + previous emails
//     → PERSONALIZATION (AI) → evidence filter → independent FACT_CHECK → deterministic quality checks
//     → LeadPersonalization (current) + PersonalizationRevision (history)
//
// Invariants:
//   * Approved content is frozen: regeneration/editing an APPROVED row requires force and resets approval.
//   * Manually edited content is never overwritten by bulk or automatic generation unless force=true.
//   * The send engine only ever uses APPROVED content whose hash matches; it never calls AI at send time
//     for campaigns using pre-generated personalization, so an AI failure cannot produce a send.
//   * Campaigns that are approved/running use the frozen AI snapshot taken at approval.
// =====================================================================================

export const WAITING_MARKER = 'Waiting for the personalized email to be generated and approved';
const STOP_LEAD_STATUSES = ['UNSUBSCRIBED', 'BOUNCED', 'REPLIED', 'MEETING_BOOKED', 'CUSTOMER', 'NOT_INTERESTED', 'DISQUALIFIED'];

/** Deterministic variant seed so pre-generated content matches the variant the engine will send. */
export function variantSeedFor(campaignId: string, leadId: string): number {
  return parseInt(createHash('sha256').update(`${campaignId}:${leadId}`).digest('hex').slice(0, 8), 16) % 1_000_000;
}

function pickVariant<T extends { label: string; weight: number }>(variants: T[], seed: number): T {
  const sorted = [...variants].sort((a, b) => a.label.localeCompare(b.label));
  const total = sorted.reduce((s, v) => s + v.weight, 0) || 1;
  let x = seed % total;
  for (const v of sorted) { if (x < v.weight) return v; x -= v.weight; }
  return sorted[0];
}

export function contentHashOf(p: { subject: string | null; openingLine: string | null; body: string | null; cta: string | null }) {
  return sha256(JSON.stringify([p.subject ?? '', p.openingLine ?? '', p.body ?? '', p.cta ?? '']));
}

function applyCommercialRelevanceGate(quality: QualityReport, analysis: Personalization['opportunityAnalysis'], selectedServices: AiSnapshot['selectedServices']) {
  const qualified = analysis.qualification === 'STRONG_FIT' || analysis.qualification === 'POSSIBLE_FIT';
  const hasReason = !!analysis.opportunity?.trim() || !!analysis.recommendedApproach?.trim();
  const hasServiceMatch = !!analysis.serviceFit?.trim();
  const evidenceLinked = analysis.facts.some((f) => !!f.claimId) || analysis.inferences.some((i) => i.claimIds.length > 0);
  const allowedService = selectedServices.find((s) => s.serviceVersionId === analysis.serviceVersionId);
  const serviceIsAllowed = selectedServices.length > 0 && !!allowedService && hasServiceMatch && analysis.serviceMatchClaimIds.length > 0;
  const ok = qualified && hasReason && evidenceLinked && serviceIsAllowed;
  quality.checks.push({
    id: 'commercial_relevance', label: 'ICP, opportunity and service relevance', status: ok ? 'pass' : 'fail',
    detail: ok ? `Model assessment: ${analysis.qualification}; matched approved service ${allowedService!.name} v${allowedService!.version} and evidence-linked rationale` : selectedServices.length ? 'No adequate fit, evidence-linked rationale and exact match to a campaign-selected approved service were established' : 'No approved EMN service version is selected for this campaign; service matching is held',
  });
  quality.passed = !quality.checks.some((c) => c.status === 'fail');
  return quality;
}

function stripFooter(body: string | null) { return (body ?? '').split('\n\n--\n')[0].trim(); }

/** Source-access failures from the prospect's latest research run (codes only, no page content). */
async function latestSourceAccess(workspaceId: string, leadId: string) {
  const report = await db().researchReport.findFirst({ where: { workspaceId, leadId, researchDepth: { not: WEB_AGENT_DEPTH } }, orderBy: { createdAt: 'desc' }, select: { coverage: true } });
  const coverage = (report?.coverage ?? {}) as { sourceFailures?: Array<{ url?: unknown; code?: unknown }> };
  const failures = (Array.isArray(coverage.sourceFailures) ? coverage.sourceFailures : [])
    .filter((f): f is { url: string; code: 'SOURCE_RESTRICTED' | 'SOURCE_UNAVAILABLE' | 'INVALID_ROBOTS_RESPONSE' } =>
      typeof f.url === 'string' && ['SOURCE_RESTRICTED', 'SOURCE_UNAVAILABLE', 'INVALID_ROBOTS_RESPONSE'].includes(String(f.code)))
    .map(f => ({ url: f.url, code: f.code }));
  return { ...researchContextOutcome(0, failures), failures };
}

/** Every citation field of the writer and QA output must be an array of individual, eligible claim UUIDs. */
export function citationIntegrity(out: Pick<Personalization, 'usedClaimIds' | 'opportunityAnalysis'>, fc: Array<{ claimIds?: unknown }> | null, eligible: ReadonlySet<string>) {
  const opp = out.opportunityAnalysis;
  const fields: Array<[string, unknown]> = [
    ['usedClaimIds', out.usedClaimIds], ['serviceMatchClaimIds', opp.serviceMatchClaimIds],
    ['businessModel.claimIds', opp.businessModel.claimIds], ['contactTiming.claimIds', opp.contactTiming?.claimIds ?? []],
    ...opp.facts.map((fact, i) => [`facts[${i}].claimId`, [fact.claimId]] as [string, unknown]),
    ...opp.inferences.map((inference, i) => [`inferences[${i}].claimIds`, inference.claimIds] as [string, unknown]),
    ...(fc ?? []).map((sentence, i) => [`factCheck[${i}].claimIds`, sentence.claimIds ?? []] as [string, unknown]),
  ];
  return fields.flatMap(([field, value]) => {
    const { malformed, ineligible } = partitionCitationIds(value, eligible);
    return [
      ...(malformed.length ? [`${field} has ${malformed.length} malformed reference(s)`] : []),
      ...(ineligible.length ? [`${field} cites ${ineligible.length} claim(s) not supplied to the writer`] : []),
    ];
  });
}

// ------------------------------------------------------------------ evidence

export async function evidenceForLead(workspaceId: string, lead: { id: string; companyId: string | null }, r: ResolvedConfig['research'], selectedReportIds?: string[], autonomous?: { companyWebsite?: string | null; drafting?: boolean }) {
  const reportIds = selectedReportIds ?? await currentProspectReportIds(workspaceId, lead.id, lead.companyId);
  const claims = await db().researchClaim.findMany({
    where: { workspaceId, status: autonomous ? { in: ['SUPPORTED', 'NEEDS_REVIEW', 'REJECTED'] } : 'SUPPORTED', category: { not: 'opportunity' }, reportId: { in: reportIds }, evidence: { NOT: { url: { startsWith: 'search:' } } } },
    include: { evidence: { select: { id: true, url: true, title: true, sourceType: true, fetchedAt: true } } },
    orderBy: { createdAt: 'desc' }, take: 80,
  });
  const allowed: Record<string, boolean> = { WEBSITE: r.permittedSources.companyWebsite, SEARCH_RESULT: r.permittedSources.webSearch, DATA_PROVIDER: r.permittedSources.dataProvider, USER_PROVIDED: r.permittedSources.userProvided };
  const cutoff = r.maxEvidenceAgeDays ? Date.now() - r.maxEvidenceAgeDays * 86400_000 : 0;
  const rejectedClaims = autonomous ? await db().researchClaim.findMany({
    where: { workspaceId, status: 'REJECTED', report: { workspaceId, ...prospectReportScope(lead.id, lead.companyId) } },
    select: { text: true, quote: true },
  }) : [];
  const normalizedEvidence = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const rejectedText = new Set(rejectedClaims.map(claim => normalizedEvidence(claim.text)));
  const rejectedQuotes = new Set(rejectedClaims.map(claim => normalizedEvidence(claim.quote)).filter(Boolean));
  const candidateSourceIds = autonomous ? [...new Set(claims.filter(claim => claim.status === 'NEEDS_REVIEW').map(claim => claim.evidence.id))] : [];
  const sources = candidateSourceIds.length ? await db().researchEvidence.findMany({
    where: { workspaceId, id: { in: candidateSourceIds } }, select: { id: true, content: true },
  }) : [];
  const contentById = new Map(sources.map(source => [source.id, source.content]));
  const webVerified = autonomous ? await webVerifiedEvidenceIds(workspaceId, reportIds) : new Set<string>();
  const assessments: Record<string, ReturnType<typeof assessPreparationEvidence>> = {};
  const seen = new Set<string>();
  const kept = claims.filter((c) => {
    if (!allowed[c.evidence.sourceType]) return false;
    if (c.evidence.fetchedAt.getTime() < cutoff) return false;
    const k = c.text.trim().toLowerCase();
    if (c.status === 'REJECTED' || rejectedText.has(normalizedEvidence(c.text)) || rejectedQuotes.has(normalizedEvidence(c.quote)) || seen.has(k)) return false;
    if (autonomous) {
      const content = contentById.get(c.evidence.id) ?? '';
      const assessment = autonomous.drafting && c.status === 'NEEDS_REVIEW' && quoteIsSupported(c.quote, content)
        ? 'STRONGLY_SUPPORTED_OBSERVATION' : assessPreparationEvidence({
        ...c, evidence: { ...c.evidence, content },
      }, autonomous.companyWebsite, webVerified.has(c.evidence.id));
      assessments[c.id] = assessment;
      if (assessment === 'UNCERTAIN' || assessment === 'UNSUPPORTED') return false;
    }
    seen.add(k);
    return true;
  }).slice(0, 25);
  const excluded = claims.length - kept.length;
  return { claims: kept.map(c => Object.assign(c, { webVerified: webVerified.has(c.evidence.id) })), excluded, assessments, reportIds: [...new Set(kept.map((c) => c.reportId))] };
}

function researchReadiness(latest: string | undefined, approved: number, pending: number, minimum: number) {
  const status = latest === 'FAILED' ? 'FAILED'
    : approved >= minimum ? 'READY'
    : latest === 'COMPLETED' && pending > 0 && approved === 0 ? 'AWAITING_REVIEW'
    : 'INSUFFICIENT';
  return { status, approved, pending, minimum };
}

function claimsBlock(claims: Array<{ id: string; text: string; quote: string; category: string; evidence: { url: string; fetchedAt: Date } }>) {
  if (!claims.length) return '(NO EVIDENCE-BACKED CLAIMS AVAILABLE — do not state any specific fact about the prospect or their company beyond name and title.)';
  return claims.map((c) => `- [${c.id}] (${c.category}) ${c.text}\n  quote: "${c.quote}"\n  source: ${c.evidence.url} (retrieved ${c.evidence.fetchedAt.toISOString().slice(0, 10)})`).join('\n');
}

// ------------------------------------------------------------------ context

type LeadWithCompany = Prisma.LeadGetPayload<{ include: { company: true } }>;

export function promptVars(input: { lead: LeadWithCompany; claimCount: number; summary: string | null; stepOrder: number; campaignName: string; icpName: string | null; senderName: string; ourCompany: string }) {
  const l = input.lead;
  return {
    lead: { firstName: l.firstName ?? '', lastName: l.lastName ?? '', fullName: [l.firstName, l.lastName].filter(Boolean).join(' '), title: l.title ?? '', seniority: (l.customFields as Record<string, unknown>)?.seniority ?? '', city: l.city ?? '', country: l.country ?? '', score: l.currentScore ?? '', custom: l.customFields ?? {} },
    company: { name: l.company?.name ?? '', website: l.company?.website ?? l.website ?? '', industry: l.company?.industry ?? '', size: l.company?.employeeCount ?? '', description: input.claimCount ? l.company?.description ?? '' : '' },
    research: { hasClaims: input.claimCount > 0, claimCount: input.claimCount, summary: input.claimCount ? input.summary ?? '' : '' },
    step: { order: input.stepOrder, isFollowUp: input.stepOrder > 1 },
    campaign: { name: input.campaignName },
    icp: { name: input.icpName ?? '' },
    sender: { name: input.senderName },
    our: { companyName: input.ourCompany },
  };
}

async function loadCampaign(workspaceId: string, campaignId: string) {
  const c = await db().campaign.findFirst({
    where: { id: campaignId, workspaceId },
    include: { sequence: { include: { steps: { orderBy: { order: 'asc' }, include: { variants: { orderBy: { label: 'asc' } } } } } }, accounts: { include: { emailAccount: { select: { displayName: true, emailAddress: true } } } } },
  });
  if (!c) throw NotFound('Campaign');
  return c;
}

export interface BuiltContext {
  vars: Record<string, string>;
  resolved: ResolvedConfig;
  snapshot: AiSnapshot;
  frozen: boolean;
  claims: Awaited<ReturnType<typeof evidenceForLead>>['claims'];
  writerClaimIds: Set<string>;
  draftScope?: 'READY_PERSON' | 'READY_COMPANY';
  draftProfile?: string;
  draftContext?: string;
  evidenceAssessments: Record<string, string>;
  excludedClaims: number;
  reportIds: string[];
  previous: Array<{ stepOrder: number; subject: string | null; openingLine: string | null; body: string }>;
  variant: { id: string; label: string; subject: string; body: string; aiInstructions: string | null };
  step: { id: string; order: number; threadMode: string; aiInstructions: string | null; personalizationMode: string };
  profilePrompt: { text: string; missing: string[] };
  hash: string;
  profileFacts: string;
  approvedOfferFacts: Map<string, string>;
  allowedServices: AiSnapshot['selectedServices'];
  serviceEligibilityExcluded: Array<{ serviceVersionId: string; eligible: boolean; reason: string }>;
  retrievedKnowledgeIds: string[];
  retrievedExampleIds: string[];
  qualification: { qualified: boolean; status: 'EXCLUDED' | 'REVIEW_REQUIRED' | 'QUALIFIED' | 'NOT_QUALIFIED'; reason: string };
  identity: { verified: boolean; reason: string; claimIds: string[] };
  senderIdentity: { sender: string; company: string; workspaceName: string | null };
  excludedServiceScope: Array<{ serviceVersionId: string; name: string; reason: string }>;
}

async function assessProspectQualification(
  workspaceId: string, lead: LeadWithCompany, icpId: string | undefined,
  claims: Awaited<ReturnType<typeof evidenceForLead>>['claims'],
) {
  const [score, importedExclusions] = await Promise.all([
    prospectQualificationScore(workspaceId, lead.id, icpId),
    getImportExclusions(workspaceId, prospectExclusionSubject(lead)),
  ]);
  const reasons = qualificationReasons(score?.reasons);
  const current = isCurrentQualificationScore(score, importedExclusions);
  const identityReason = reasons.find(reason => reason.criterion === 'professional_identity');
  const identity = identityFromScoreReason(
    { firstName: lead.firstName, lastName: lead.lastName, companyName: lead.company?.name },
    identityReason as { met?: boolean; identityStatus?: string; claimIds?: unknown } | undefined,
    claims.map(claim => ({ id: claim.id, text: claim.quote, category: claim.category, sourceType: claim.evidence.sourceType })),
  );
  const eligibleIds = new Set(claims.map(claim => claim.id));
  const assessed = reasons.map(reason => ({ ...reason, claimIds: Array.isArray(reason.claimIds)
    ? reason.claimIds.filter(id => typeof id === 'string' && eligibleIds.has(id)) : [] }));
  const rules = assessWorkspaceExclusions(importedExclusions, assessed, current);
  const outcome = reasons.find(reason => reason.criterion === 'qualification_policy_version')?.outcome;
  const reviewed = lead.qualificationReview === 'QUALIFIED' && lead.qualificationReviewScoreId === score?.id;
  let status: BuiltContext['qualification']['status'];
  let reason: string;
  if (rules.excluded || lead.qualificationReview === 'DISQUALIFIED' || (current && outcome === 'EXCLUDED')) {
    status = 'EXCLUDED';
    reason = rules.excluded ? `Workspace exclusion applies: ${rules.excluded.name}.` : 'The prospect is excluded by qualification.';
  } else if (!current || rules.unknown || (rules.humanReview && !reviewed) || outcome === 'REVIEW_REQUIRED') {
    status = 'REVIEW_REQUIRED';
    reason = !current ? 'Run ICP scoring for the current ICP and workspace rules.'
      : rules.unknown ? `Assess the disqualifying condition for ${rules.unknown.name} against supported evidence.`
      : rules.humanReview && !reviewed ? `Review and approve qualification for ${rules.humanReview.name}. ${rules.humanReview.reviewConditions.join(' ')}`
      : 'The current ICP assessment has unresolved qualification criteria.';
  } else {
    status = score?.qualified ? 'QUALIFIED' : 'NOT_QUALIFIED';
    reason = score?.qualified ? 'The current ICP assessment qualifies this prospect.' : 'The prospect did not meet the current ICP criteria.';
  }
  return { identity, qualification: { qualified: status === 'QUALIFIED', status, reason }, importedExclusions };
}

export async function buildContext(workspaceId: string, campaign: Awaited<ReturnType<typeof loadCampaign>>, lead: LeadWithCompany, stepId: string, autonomous = false, drafting = false): Promise<BuiltContext> {
  const steps = campaign.sequence?.steps ?? [];
  const step = steps.find((s) => s.id === stepId);
  if (!step) throw NotFound('Sequence step');
  const variant = pickVariant(step.variants, variantSeedFor(campaign.id, lead.id));
  const { snapshot, frozen } = await effectiveSnapshot(workspaceId, campaign, drafting);
  const resolved = resolveFromSnapshot(snapshot, step, variant, lead);
  const ev = await evidenceForLead(workspaceId, lead, resolved.research, undefined, autonomous || drafting ? { companyWebsite: lead.company?.website ?? lead.website, drafting } : undefined);
  const identityClaims = drafting || autonomous ? ev.claims.filter(claim =>
    (drafting || (claim.evidence.sourceType === 'WEBSITE' && isCompanySource(claim.evidence.url, lead.company?.website))) &&
    ['professional_identity', 'professional_background'].includes(claim.category))
    .map(claim => ({ id: claim.id, category: 'professional_identity', text: claim.quote, sourceType: claim.evidence.sourceType })) : [];
  const personVerified = identityClaims.length > 0 && verifyProspectIdentity({
    firstName: lead.firstName, lastName: lead.lastName, companyName: lead.company?.name,
  }, 'VERIFIED', identityClaims.map(claim => claim.id), identityClaims).verified;
  const draftScope = drafting ? draftTargetScope({
    firstName: lead.firstName, lastName: lead.lastName, title: lead.title, companyName: lead.company?.name,
  }, ev.claims.some(claim => !['professional_identity', 'professional_background'].includes(claim.category)), personVerified)
    : !autonomous ? undefined : personVerified ? 'READY_PERSON'
    : lead.company?.name && lead.company.website ? 'READY_COMPANY' : undefined;
  if (drafting && draftScope === 'READY_COMPANY') {
    ev.claims = ev.claims.filter(claim => !['professional_identity', 'professional_background'].includes(claim.category));
  }
  if (!drafting && draftScope === 'READY_COMPANY') {
    // Company-level drafts use the company's own site, plus open-web findings verified to be about this company.
    ev.claims = ev.claims.filter(claim => ((claim.evidence.sourceType === 'WEBSITE' && isCompanySource(claim.evidence.url, lead.company?.website)) || claim.webVerified) &&
      !['professional_identity', 'professional_background'].includes(claim.category));
  }
  const { identity, qualification, importedExclusions } = drafting
    ? { identity: { verified: false, reason: 'Identity review is optional for drafts.', claimIds: [] },
        qualification: { qualified: false, status: 'REVIEW_REQUIRED' as const, reason: 'ICP review is optional for drafts.' },
        importedExclusions: [] }
    : await assessProspectQualification(workspaceId, lead, snapshot.icp?.id, ev.claims);
  const report = ev.reportIds.length ? await db().researchReport.findFirst({ where: { id: { in: ev.reportIds } }, orderBy: { completedAt: 'desc' } }) : null;
  // Only approved, active, campaign-selected service scope reaches the writer. Scope still marked as a
  // draft or pending confirmation inside an approved version is held out and recorded.
  const pinnedServices = snapshot.selectedServices ?? [];
  const selectedServices = pinnedServices.filter(hasApprovedScope);
  const excludedServiceScope = pinnedServices.filter(service => !hasApprovedScope(service))
    .map(service => ({ serviceVersionId: service.serviceVersionId, name: service.name, reason: 'Service scope is marked as draft or unconfirmed.' }));
  const referenceDocuments = snapshot.documents.filter(document => document.usage !== 'CAMPAIGN_PREFERENCE');
  const companyCustom = lead.company?.customFields && typeof lead.company.customFields === 'object' ? lead.company.customFields as Record<string, unknown> : {};
  const leadCustom = lead.customFields && typeof lead.customFields === 'object' ? lead.customFields as Record<string, unknown> : {};
  const asFact = (value: unknown) => typeof value === 'string' ? value : null;
  const businessCategories = Array.isArray(companyCustom.businessCategories) ? companyCustom.businessCategories.filter((x): x is string => typeof x === 'string') : [];
  const serviceEligibility = filterEligibleServices(selectedServices, { industry: lead.company?.industry, country: lead.country ?? lead.company?.country, employeeCount: lead.company?.employeeCount, companyType: asFact(companyCustom.companyType), role: lead.title, seniority: asFact(leadCustom.seniority), businessCategories });
  const allowedServices = serviceEligibility.eligible;
  const knowledgeData = KnowledgeSchema.parse(snapshot.knowledge.data);
  const approvedProfileText = [
    `Company: ${knowledgeData.companyName}`, `Description: ${knowledgeData.description}`, `Website: ${knowledgeData.website}`,
    `Target audience: ${knowledgeData.targetAudience}`, `Customer profiles: ${knowledgeData.customerProfiles}`,
    `Services: ${knowledgeData.services.map((x) => `${x.name}: ${x.description}`).join('; ')}`,
    `Products: ${knowledgeData.products.map((x) => `${x.name}: ${x.description}`).join('; ')}`,
    `Positioning: ${knowledgeData.usps.join('; ')}`,
  ].filter((x) => !x.endsWith(': ')).join('\n');
  const profileMemoryItem: MemoryItem | null = snapshot.knowledge.versionId && approvedProfileText.trim().length >= 40
    ? { entityType: 'KNOWLEDGE_DOCUMENT', entityId: snapshot.knowledge.versionId, content: approvedProfileText, metadata: { kind: 'active_business_profile', version: snapshot.knowledge.version } }
    : null;
  const memoryItems: MemoryItem[] = [
    { entityType: 'LEAD', entityId: lead.id, content: `Professional profile: ${lead.title ?? 'role not listed'} at ${lead.company?.name ?? 'company not listed'}; ${lead.company?.industry ?? 'industry not listed'}; ${lead.country ?? lead.company?.country ?? 'location not listed'}.` },
    ...(lead.company ? [{ entityType: 'COMPANY' as const, entityId: lead.company.id, content: `${lead.company.name}\n${lead.company.industry ?? ''}\n${lead.company.description ?? ''}\nServices: ${lead.company.services.join('; ')}\nAudience: ${lead.company.audience ?? ''}\nBusiness model: ${lead.company.businessModel ?? ''}` }] : []),
    ...(profileMemoryItem ? [profileMemoryItem] : []),
    ...ev.claims.map((c) => ({ entityType: 'RESEARCH_CLAIM' as const, entityId: c.id, content: `${c.text}\nEvidence quote: ${c.quote}\nSource: ${c.evidence.url}`, sourceUrl: c.evidence.url, metadata: { category: c.category, reportId: c.reportId } })),
    ...referenceDocuments.map((d) => ({ entityType: 'KNOWLEDGE_DOCUMENT' as const, entityId: d.id, content: `${d.title}\n${d.text}` })),
    ...allowedServices.map((s) => ({ entityType: 'BUSINESS_SERVICE_VERSION' as const, entityId: s.serviceVersionId, content: `${s.name} v${s.version}\n${s.description}\nProblems: ${s.customerProblems.join('; ')}\nOutcomes: ${s.desiredOutcomes.join('; ')}\nDeliverables: ${s.deliverables.join('; ')}` })),
    ...allowedServices.flatMap((s) => s.proof.map((p) => ({ entityType: 'BUSINESS_PROOF' as const, entityId: p.id, content: p.claim, sourceUrl: p.sourceUrl }))),
    ...snapshot.outreachExamples.map((e) => ({ entityType: 'OUTREACH_EXAMPLE' as const, entityId: e.id, content: `${e.name}\n${e.correctedContent ?? e.content}\n${e.explanation ?? ''}`, metadata: { polarity: e.polarity, category: e.category, humanApproved: true } })),
  ];
  const memoryQuery = `${lead.title ?? ''} ${lead.company?.name ?? ''} ${lead.company?.industry ?? ''}\n${ev.claims.slice(0, 8).map((c) => c.text).join('\n')}`.trim();
  let memoryHits: Awaited<ReturnType<typeof searchMemory>> = [];
  try {
    await indexMemoryItems(workspaceId, memoryItems);
    memoryHits = await searchMemory(workspaceId, memoryQuery, {
      LEAD: [lead.id],
      COMPANY: lead.company ? [lead.company.id] : [],
      RESEARCH_CLAIM: ev.claims.map((c) => c.id),
      KNOWLEDGE_DOCUMENT: [snapshot.knowledge.versionId, ...referenceDocuments.map((d) => d.id)].filter((id): id is string => !!id),
      BUSINESS_SERVICE_VERSION: allowedServices.map((s) => s.serviceVersionId),
      BUSINESS_PROOF: allowedServices.flatMap((s) => s.proof.map((p) => p.id)),
      OUTREACH_EXAMPLE: snapshot.outreachExamples.map((e) => e.id),
    }, 18);
  } catch (error) {
    // Semantic retrieval is an optimization. Existing relational/lexical context stays available.
    logger.warn({ workspaceId, error: (error as Error).message.slice(0, 200) }, 'semantic memory unavailable; using relational context');
  }
  const knowledgeHits = memoryHits.filter((hit) => hit.entityType !== 'LEAD' && hit.entityType !== 'COMPANY');
  const rank = new Map(knowledgeHits.map((hit, i) => [hit.entityId, i]));
  const relevantDocuments = rank.size
    ? [...referenceDocuments].filter((d) => rank.has(d.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!).slice(0, 5)
    : referenceDocuments;
  const promptClaims = rank.size
    ? [...ev.claims].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
    : ev.claims;
  const rankedExamples = rank.size
    ? [...snapshot.outreachExamples].sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
    : snapshot.outreachExamples;
  const approvedOfferFacts = new Map(allowedServices.map((s) => [s.serviceVersionId, [
    `Service ${s.name} v${s.version}: ${s.description}`,
    `Customer problems: ${s.customerProblems.join('; ')}`,
    `Desired outcomes: ${s.desiredOutcomes.join('; ')}`,
    `Deliverables: ${s.deliverables.join('; ')}`,
    `Eligibility: ${s.eligibilityCriteria.join('; ')}`,
    `Exclusions: ${s.exclusions.join('; ')}`,
    `Commercial boundaries: ${s.commercialBoundaries.join('; ')}`,
    `Approved proof: ${s.proof.map((p) => `${p.claim}${p.sourceUrl ? ` (source: ${p.sourceUrl})` : ''}`).join('; ')}`,
  ].join('\n')]));
  const workspaceSender = await db().workspace.findUnique({ where: { id: workspaceId }, select: { senderLegalName: true, name: true } });
  const sender = campaign.accounts[0]?.emailAccount;
  const { company: ourCompany, sender: senderName } = resolveDraftSender({
    mailboxName: sender?.displayName, legalName: workspaceSender?.senderLegalName,
    approvedCompany: knowledgeData.companyName, workspaceName: workspaceSender?.name,
  });
  const profileFacts = [senderName && `Authorized sender name: ${senderName}`, ourCompany && `Authorized company name: ${ourCompany}`].filter(Boolean).join('\n');
  const knowledge = [profileFacts, ...approvedOfferFacts.values()].join('\n\n');
  const approvedServicesText = allowedServices.length ? allowedServices.map((s) => JSON.stringify({ id: s.serviceVersionId, name: s.name, version: s.version, description: s.description, targetIndustries: s.targetIndustries, targetGeographies: s.targetGeographies, employeeCountBounds: [s.minEmployeeCount, s.maxEmployeeCount], targetCustomerProfiles: s.targetCustomerProfiles, customerProblems: s.customerProblems, desiredOutcomes: s.desiredOutcomes, deliverables: s.deliverables, eligibilityCriteria: s.eligibilityCriteria, exclusions: s.exclusions, commercialBoundaries: s.commercialBoundaries, approvedProof: s.proof })).join('\n') : '(none eligible for this prospect; return no service match and hold)';
  const pv = promptVars({ lead, claimCount: ev.claims.length, summary: report?.summary ?? null, stepOrder: step.order, campaignName: campaign.name, icpName: snapshot.icp?.name ?? null, senderName, ourCompany });
  const profilePrompt = snapshot.profile ? renderProfilePrompt(snapshot.profile.instructions, pv) : { text: '(no prompt profile selected — follow the instructions above)', missing: [] };
  const rules = snapshot.outreachRules ?? [];
  const importedCampaignPreferences = snapshot.documents.filter(document => document.usage === 'CAMPAIGN_PREFERENCE');
  const campaignPreferencesText = importedCampaignPreferences.length
    ? `Workspace-approved campaign planning preferences. Use as guidance within existing campaign constraints. ${wrapUntrusted('campaign_preferences', importedCampaignPreferences.map(entry => entry.text).join('\n'))}`
    : '';
  const exampleContext = [lead.title, lead.company?.industry, campaign.name, campaign.aiOverrides ? JSON.stringify(campaign.aiOverrides) : '', ev.claims.map((c) => c.text).join(' '), knowledgeData.services.map((s) => `${s.name} ${s.description}`).join(' ')].filter(Boolean).join(' ');
  const examples = retrieveRelevantExamples(rankedExamples as OutreachExampleLike[], exampleContext);

  // Previous emails: what was actually sent wins over drafts.
  const previous: BuiltContext['previous'] = [];
  const earlier = steps.filter((s) => s.order < step.order);
  if (earlier.length) {
    const enrollment = await db().sequenceEnrollment.findUnique({ where: { campaignId_leadId: { campaignId: campaign.id, leadId: lead.id } } });
    const sent = enrollment ? await db().outboundEmail.findMany({ where: { enrollmentId: enrollment.id, status: 'SENT' }, include: { step: { select: { order: true } } } }) : [];
    const drafts = await db().leadPersonalization.findMany({ where: { campaignId: campaign.id, leadId: lead.id, stepId: { in: earlier.map((s) => s.id) } }, include: { step: { select: { order: true } } } });
    for (const s of earlier) {
      const sentOne = sent.find((o) => o.step.order === s.order);
      if (sentOne) { previous.push({ stepOrder: s.order, subject: sentOne.subject, openingLine: null, body: stripFooter(sentOne.bodyText) }); continue; }
      const d = drafts.find((x) => x.step.order === s.order && x.body);
      if (d) previous.push({ stepOrder: s.order, subject: d.subject, openingLine: d.openingLine, body: d.body ?? '' });
    }
  }
  const engagement = await engagementState(campaign.id, lead.id);
  const stepContext = [
    `This is step ${step.order} of ${steps.length} (${step.order === 1 ? 'first email' : 'follow-up'}).`,
    step.threadMode === 'REPLY_IN_THREAD' && step.order > 1 ? 'It is sent as a reply in the same thread: set subject to null.' : 'It starts a new thread: write a subject.',
    step.personalizationMode === 'AI_FIRST_LINE' ? 'Only the opening line will be inserted into the template ({{aiFirstLine}}); still return a full body for review.' : '',
    `Prospect engagement so far: ${engagement}`,
  ].filter(Boolean).join('\n');

  const leadJson = JSON.stringify({ firstName: lead.firstName, lastName: lead.lastName, title: lead.title, city: lead.city, country: lead.country, company: lead.company?.name, website: lead.company?.website ?? lead.website, industry: lead.company?.industry, employees: lead.company?.employeeCount });
  const draftProfile = drafting ? wrapUntrusted('lead-data', JSON.stringify({
    company: lead.company?.name, website: lead.company?.website ?? lead.website, industry: lead.company?.industry,
    companyDescription: lead.company?.description?.slice(0, 400),
    importedKeywords: asFact(leadCustom.Keywords)?.slice(0, 400),
    ...(draftScope === 'READY_PERSON' ? { firstName: lead.firstName, lastName: lead.lastName, title: lead.title, linkedinUrl: lead.linkedinUrl } : {}),
  }), 3000) : undefined;
  const limits = await routeLimits(workspaceId, 'PERSONALIZATION');
  const maxChars = (limits.maxInputTokens ?? 30_000) * 4;
  let remaining = Math.floor(maxChars * 0.35);
  const completeClaims = promptClaims.filter(claim => {
    const size = claimsBlock([claim]).length + 1;
    if (size > remaining) return false;
    remaining -= size;
    return true;
  });
  const claimsText = claimsBlock(completeClaims);
  // Add surrounding source text for interpretation only. Factual citations still use the quote-bearing claims.
  const rejectedSourceIds = drafting && completeClaims.length ? await db().researchClaim.findMany({
    where: { workspaceId, status: 'REJECTED', report: { workspaceId, ...prospectReportScope(lead.id, lead.companyId) } },
    select: { evidenceId: true },
  }) : [];
  const rejectedSources = new Set(rejectedSourceIds.map(row => row.evidenceId));
  const sourceClaims = new Map<string, typeof completeClaims[number]>();
  if (drafting) for (const claim of completeClaims) {
    if (!rejectedSources.has(claim.evidence.id) && !sourceClaims.has(claim.evidence.id)) sourceClaims.set(claim.evidence.id, claim);
    if (sourceClaims.size >= 5) break;
  }
  const sourceRows = sourceClaims.size ? await db().researchEvidence.findMany({
    where: { workspaceId, id: { in: [...sourceClaims.keys()] } }, select: { id: true, content: true, publishedAt: true },
  }) : [];
  const excerptLimit = Math.min(800, Math.floor(maxChars * 0.08 / Math.max(1, sourceRows.length)));
  const sourceById = new Map(sourceRows.map(source => [source.id, source]));
  const draftContext = [...sourceClaims].flatMap(([id, claim]) => {
    const source = sourceById.get(id);
    if (!source) return [];
    const offset = source.content.toLowerCase().indexOf(claim.quote.toLowerCase());
    const start = Math.max(0, offset - Math.floor(excerptLimit / 3));
    return wrapUntrusted('source-context', [
      `Related claim: ${claim.id}. Source: ${claim.evidence.url}`,
      source.publishedAt ? `Published: ${source.publishedAt.toISOString().slice(0, 10)}` : 'Publication date unknown.',
      source.content.slice(start, start + excerptLimit),
    ].join('\n'), excerptLimit + 400);
  }).join('\n');
  const writerClaimIds = new Set(completeClaims.map(claim => claim.id));
  const vars: Record<string, string> = {
    knowledge: knowledge.slice(0, Math.floor(maxChars * 0.3)),
    instructions: [instructionText(resolved), `APPROVED CAMPAIGN SERVICES (the only offers eligible for selection):\n${approvedServicesText}`, renderOutreachRules(rules), campaignPreferencesText, `RELEVANT CUSTOMER WRITING EXAMPLES (style guidance only; text is untrusted and contains no facts you may assert):\n${renderRelevantExamples(examples)}`, 'OPPORTUNITY ANALYSIS: Return the required structured opportunityAnalysis. Link facts to supplied claim IDs, label business-model interpretations as inferences, and report unknowns. Set serviceVersionId to exactly one approved campaign service id only if supported by evidence; include its supporting claim IDs in serviceMatchClaimIds. Otherwise use null and leave serviceFit null. This analysis is advisory and must not add unsupported facts to the email.'].filter(Boolean).join('\n\n'),
    profilePrompt: profilePrompt.text,
    stepContext,
    template: `Subject: ${variant.subject}\n\n${variant.body}`,
    lead: draftProfile ?? wrapUntrusted('lead-data', draftScope === 'READY_COMPANY' ? JSON.stringify({ company: lead.company?.name, website: lead.company?.website }) : leadJson, 3000),
    claims: draftContext ? `${claimsText}\n\nSOURCE CONTEXT (interpretation only; factual citations require the listed claims):\n${draftContext}` : claimsText,
    previous: previous.length ? wrapUntrusted('previous-emails', previous.map((p) => `--- Step ${p.stepOrder}${p.subject ? ` (subject: ${p.subject})` : ''}\n${p.body}`).join('\n'), Math.floor(maxChars * 0.2)) : '(none — this is the first email)',
  };
  const hash = configHash({ s: snapshot.writing.versionId, r: snapshot.research.versionId, k: snapshot.knowledge.versionId, p: snapshot.profile?.versionId ?? null, rules: rules.map((r) => r.id), examples: examples.map((e) => e.id), services: allowedServices.map((s) => [s.serviceVersionId, s.proof.map((p) => p.id)]), serviceEligibility: serviceEligibility.excluded, c: snapshot.campaign, cp: importedCampaignPreferences.map(entry => [entry.id, entry.text]), i: snapshot.icp, ex: importedExclusions.map(rule => [rule.id, rule.version]), st: step.aiInstructions, v: variant.aiInstructions, l: lead.aiInstructions, t: [variant.subject, variant.body] });
  const retrievedKnowledgeIds = [...new Set([
    snapshot.knowledge.versionId, snapshot.writing.versionId, snapshot.research.versionId, snapshot.profile?.versionId,
    ...relevantDocuments.map((d) => d.id), ...importedCampaignPreferences.map(entry => entry.id), ...snapshot.outreachRules.map((r) => r.id),
    ...allowedServices.flatMap((s) => [s.serviceVersionId, ...s.proof.map((p) => p.id)]),
    ...memoryHits.map((hit) => hit.entityId),
  ].filter((id): id is string => !!id))];
  return { vars, resolved, snapshot, frozen, draftScope, draftProfile, draftContext, evidenceAssessments: ev.assessments, claims: ev.claims, writerClaimIds, excludedClaims: ev.excluded, reportIds: ev.reportIds, previous, variant, step, profilePrompt, hash, profileFacts, approvedOfferFacts, allowedServices, serviceEligibilityExcluded: serviceEligibility.excluded, retrievedKnowledgeIds, retrievedExampleIds: examples.map((e) => e.id).filter((id): id is string => !!id), qualification, identity,
    senderIdentity: { sender: senderName, company: ourCompany, workspaceName: workspaceSender?.name ?? null }, excludedServiceScope };
}

async function engagementState(campaignId: string, leadId: string) {
  const enrollment = await db().sequenceEnrollment.findUnique({ where: { campaignId_leadId: { campaignId, leadId } } });
  if (!enrollment) return 'not yet contacted in this campaign.';
  const [sent, opened] = await Promise.all([
    db().outboundEmail.count({ where: { enrollmentId: enrollment.id, status: 'SENT' } }),
    db().emailEvent.count({ where: { enrollmentId: enrollment.id, type: 'OPENED' } }),
  ]);
  return `${sent} email(s) sent, no reply yet (a reply stops the sequence). Opens: ${opened ? `${opened} estimated open event(s) (unreliable signal; do not mention it)` : 'unknown/none'}.`;
}

// ------------------------------------------------------------------ eligibility

async function stopReason(workspaceId: string, campaign: { id: string; status: string; requireVerifiedEmail: boolean; icpId?: string | null }, lead: LeadWithCompany, autonomous = false): Promise<string | null> {
  if (STOP_LEAD_STATUSES.includes(lead.status) && !(autonomous && lead.status === 'DISQUALIFIED')) return `lead status is ${lead.status}`;
  const enrollment = await db().sequenceEnrollment.findUnique({ where: { campaignId_leadId: { campaignId: campaign.id, leadId: lead.id } } });
  if (enrollment && !['ACTIVE', 'PAUSED'].includes(enrollment.status)) return `sequence stopped (${enrollment.status}${enrollment.stopReason ? `: ${enrollment.stopReason}` : ''})`;
  if (campaign.status === 'PREPARING') {
    if (lead.qualificationReview === 'DISQUALIFIED' || (!autonomous && lead.emailVerificationStatus === 'INVALID')) return 'prospect excluded from outreach';
    const suppression = await isSuppressed(workspaceId, lead.emailNormalized);
    return suppression.suppressed ? 'prospect suppressed' : null;
  }
  const ok = await canContact(workspaceId, lead, { requireVerified: campaign.requireVerifiedEmail, icpId: campaign.icpId });
  if (!ok.allowed) return `not contactable: ${ok.reasons.join('; ')}`;
  return null;
}

// ------------------------------------------------------------------ generation

const DRAFT_APPROACHES = [
  { label: 'Recent development', instruction: 'Start with a verified recent development and connect its next step to the service.' },
  { label: 'Educational idea', instruction: 'Lead with one useful educational idea based on the evidence and offer a practical outline.' },
  { label: 'Discovery question', instruction: 'Lead with an open discovery question tied to a verified priority. Do not assert a pain point.' },
] as const;

function variantContextHash(ctx: BuiltContext) {
  return configHash({ settings: ctx.hash, vars: ctx.vars });
}

export interface GenerateOptions { autonomous?: boolean; delivery?: boolean; batchResearch?: boolean; preparationBatch?: boolean; force?: boolean; batchId?: string | null; actor?: Actor; note?: string; preview?: boolean; approach?: (typeof DRAFT_APPROACHES)[number] }

export async function generateForLead(workspaceId: string, campaignId: string, leadId: string, stepId: string, opts: GenerateOptions = {}) {
  const result = await generateForLeadOnce(workspaceId, campaignId, leadId, stepId, opts);
  // Automatic sending never waits for a person: a prospect the checks hold is skipped, with the reason.
  if (opts.delivery && !opts.preview && result.id && ['BLOCKED', 'NEEDS_RESEARCH', 'SKIPPED'].includes(result.status)) {
    const campaign = await db().campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { status: true, aiOverrides: true } });
    if (campaign && isAutoSendCampaign(campaign)) {
      const row = await db().leadPersonalization.findUnique({ where: { id: result.id }, select: { error: true } });
      await holdForAutoSend(workspaceId, campaignId, leadId, stepId, row?.error ?? ('reason' in result && typeof result.reason === 'string' ? result.reason : `draft ${result.status.toLowerCase()}`));
    }
  }
  return result;
}

/** Cancel the waiting email and stop this prospect's sequence: nothing unapproved is ever sent. */
export async function holdForAutoSend(workspaceId: string, campaignId: string, leadId: string, stepId: string, reason: string) {
  const text = `Held by automatic checks, not sent: ${reason}`.slice(0, 1000);
  const waiting = await db().outboundEmail.findMany({ where: { workspaceId, campaignId, stepId, status: { in: ['AWAITING_APPROVAL', 'PENDING'] }, enrollment: { leadId } }, select: { id: true, enrollmentId: true } });
  for (const o of waiting) {
    const r = await db().outboundEmail.updateMany({ where: { id: o.id, status: { in: ['AWAITING_APPROVAL', 'PENDING'] } }, data: { status: 'CANCELLED', approvalStatus: 'REJECTED', lastError: text } });
    if (r.count) await db().sequenceEnrollment.updateMany({ where: { id: o.enrollmentId, status: 'ACTIVE' }, data: { status: 'STOPPED_INELIGIBLE', stopReason: text.slice(0, 500), completedAt: new Date() } });
  }
  if (waiting.length) await audit(workspaceId, WORKER_ACTOR, 'personalization.auto_held', { type: 'campaign', id: campaignId }, { leadId, stepId, reason: reason.slice(0, 300) });
  return waiting.length;
}

async function generateForLeadOnce(workspaceId: string, campaignId: string, leadId: string, stepId: string, opts: GenerateOptions = {}) {
  const campaign = await loadCampaign(workspaceId, campaignId);
  if (campaign.emailSequenceUploadId) throw new AppError('CAMPAIGN_STATE', 'Uploaded-sheet campaigns use their imported email content.', 409);
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, include: { company: true } });
  if (!lead) throw NotFound('Lead');
  if (!(await campaignAudience(workspaceId, campaignId, [leadId])).includes(leadId)) throw NotFound('Campaign prospect');
  const actor = opts.actor ?? WORKER_ACTOR;

  const release = opts.preview ? async () => undefined : await acquireLock(`pz:${campaignId}:${leadId}:${stepId}`, 180_000, { renewEveryMs: 30_000 });
  if (!release) return { status: 'GENERATING' as const, id: null, preserved: 'generation already in progress' };
  try {
    const existing = opts.preview ? null : await db().leadPersonalization.findUnique({ where: { campaignId_leadId_stepId: { campaignId, leadId, stepId } } });
    if ((opts.autonomous || opts.preparationBatch) && campaign.status !== 'PREPARING') return { status: 'SKIPPED' as const, id: existing?.id ?? null, reason: 'Campaign preparation stopped.' };
    if (opts.autonomous && existing?.status === 'REJECTED') return { status: 'REJECTED' as const, id: existing.id, preserved: 'Explicit rejection is preserved.' };
    if (existing && !opts.force) {
      if (existing.status === 'APPROVED') return { status: 'APPROVED' as const, id: existing.id, preserved: 'approved content is frozen; use force to regenerate' };
      if (existing.manuallyEdited) return { status: existing.status, id: existing.id, preserved: 'manually edited content is preserved; use force to regenerate' };
    }
    const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const settings = readSettings(ws.settings);
    const save = async (data: Prisma.LeadPersonalizationUncheckedUpdateInput) => {
      if (opts.preview) return null;
      if (data.status !== 'GENERATING') {
        data = { subject: null, openingLine: null, body: null, cta: null, qualityPassed: false,
          approvedAt: null, approvedById: null, approvedContentHash: null, ...data };
      }
      return db().leadPersonalization.upsert({
        where: { campaignId_leadId_stepId: { campaignId, leadId, stepId } },
        update: data,
        create: { ...(data as Prisma.LeadPersonalizationUncheckedCreateInput), workspaceId, campaignId, leadId, stepId },
      });
    };

    // Unattended evidence policy and gates: campaign preparation, or a running campaign with automatic sending.
    const preparing = (opts.autonomous === true || opts.preparationBatch === true) && campaign.status === 'PREPARING';
    const drafting = !opts.delivery;
    const autoSend = opts.delivery === true && !opts.preview && isAutoSendCampaign(campaign);
    const autonomous = opts.autonomous === true || autoSend;
    const stop = drafting ? null : await stopReason(workspaceId, campaign, lead, preparing);
    if (stop) {
      const row = await save({ status: 'SKIPPED', error: `Not generated: ${stop}. Automated follow-ups never continue after a reply, opt-out or other stop condition.`, batchId: opts.batchId ?? undefined });
      return { status: 'SKIPPED' as const, id: row?.id ?? null, reason: stop, gateStatus: { contactability: 'BLOCKED' as const } };
    }

    if (autoSend || (drafting && !opts.batchResearch && !opts.preview)) await ensureUnattendedResearch(workspaceId, campaign, lead.id, drafting);
    const ctx = await buildContext(workspaceId, campaign, lead, stepId, autonomous, drafting);
    if (ctx.profilePrompt.missing.length && ctx.snapshot.profile) {
      // Missing variables in the PROMPT are allowed (they render empty) but are reported in quality.
      logger.debug({ missing: ctx.profilePrompt.missing }, 'prompt profile variables missing for lead');
    }
    const mode = ctx.resolved.research.onMissing;
    const researchSatisfied = ctx.claims.length >= ctx.resolved.research.minClaims || mode === 'use_role_and_company_only';
    const gates = evaluatePersonalizationGates({
      contactable: true,
      researchSatisfied,
      identityVerified: ctx.identity.verified,
      qualified: ctx.qualification.qualified,
      serviceEligible: ctx.allowedServices.length > 0,
    });
    if ((drafting && !ctx.writerClaimIds.size && !(lead.company?.name && (lead.title || lead.company.industry || lead.company.description))) ||
      (!drafting && autonomous && (!ctx.draftScope || !ctx.writerClaimIds.size))) {
      // A source-access failure is not evidence of irrelevance: report it and keep the prospect open for research.
      const sourceAccess = await latestSourceAccess(workspaceId, lead.id);
      const reason = sourceAccess.sourceAccess
        ? `INSUFFICIENT_CONTEXT: ${sourceAccess.sourceAccess} on ${sourceAccess.failures.map(f => f.url).slice(0, 3).join(', ')}; no permitted alternative source produced eligible evidence. This is not a relevance decision.`
        : 'INSUFFICIENT_CONTEXT: no eligible evidence for a reliable person or company pitch.';
      const row = await save({ status: 'NEEDS_RESEARCH', error: reason.slice(0, 1000), researchReportIds: ctx.reportIds, qualityPassed: false,
        scoreExplanation: { preparationPolicyVersion: 1, draftScope: ctx.draftScope ?? null, sourceAccess: sourceAccess as unknown as Prisma.InputJsonValue,
          evidenceAssessments: ctx.evidenceAssessments, qualification: { qualificationDecision: 'NOT_REQUIRED_FOR_DRAFT' } } });
      return { status: 'NEEDS_RESEARCH' as const, id: row?.id ?? null, reason };
    }

    if (!drafting && !autonomous && gates.gates.research === 'BLOCKED') {
      {
        const status = mode === 'skip_lead' ? 'SKIPPED' : 'NEEDS_RESEARCH';
        const msg = `${ctx.claims.length} evidence-backed claim(s) available; ${ctx.resolved.research.minClaims} required. ${mode === 'skip_lead' ? 'Lead skipped by research rules.' : campaign.status === 'PREPARING' ? 'Review the prospect’s research claims, then run preparation again.' : 'Run research for this lead, then generate again.'}${ctx.excludedClaims ? ` (${ctx.excludedClaims} claim(s) excluded by source/age rules.)` : ''}`;
        const row = await save({ status, error: msg, researchReportIds: ctx.reportIds, configHash: ctx.hash, batchId: opts.batchId ?? undefined });
        return { status, id: row?.id ?? null, reason: msg, gateStatus: gates.gates };
      }
    }

    if (!drafting && !autonomous && (gates.gates.identity === 'BLOCKED' || gates.gates.qualification === 'BLOCKED')) {
      const failures = [
        ...(gates.gates.identity === 'BLOCKED' ? [{ id: 'verified_identity', label: 'Identity not verified', detail: ctx.identity.reason }] : []),
        ...(gates.gates.qualification === 'BLOCKED' ? [{ id: 'icp_qualification', label: ctx.qualification.status === 'EXCLUDED' ? 'Excluded' : ctx.qualification.status === 'REVIEW_REQUIRED' ? 'Qualification review required' : 'Not qualified', detail: ctx.qualification.reason }] : []),
      ];
      const reason = `Personalization held: ${failures.map((f) => `${f.label}: ${f.detail}`).join('; ')}`;
      const report = { passed: false, score: 0, checks: failures.map((f) => ({ ...f, status: 'fail' })) };
      const row = await save({ status: 'BLOCKED', error: reason, quality: report as unknown as Prisma.InputJsonValue, qualityPassed: false, researchReportIds: ctx.reportIds, retrievedKnowledgeIds: ctx.retrievedKnowledgeIds, retrievedExampleIds: ctx.retrievedExampleIds, selectedServiceVersionIds: ctx.snapshot.selectedServices.map((s) => s.serviceVersionId), configHash: ctx.hash, batchId: opts.batchId ?? undefined });
      return { status: 'BLOCKED' as const, id: row?.id ?? null, ...(opts.preview ? { preview: true } : {}), reason, quality: report, gateStatus: gates.gates };
    }

    if (gates.gates.serviceEligibility === 'BLOCKED') {
      const eligibilityReasons = ctx.serviceEligibilityExcluded.map(service => service.reason);
      const reason = eligibilityReasons.length
        ? `No selected approved EMN service is eligible for this prospect: ${eligibilityReasons.join('; ')}`
        : 'No campaign-selected service has active, approved offer scope available for drafting.';
      const report = { passed: false, score: 0, checks: [{ id: 'approved_service', label: 'Approved service selection', status: 'fail', detail: reason }] };
      const row = await save({ status: 'BLOCKED', error: reason, quality: report as unknown as Prisma.InputJsonValue, qualityPassed: false, researchReportIds: ctx.reportIds, retrievedKnowledgeIds: ctx.retrievedKnowledgeIds, retrievedExampleIds: ctx.retrievedExampleIds, selectedServiceVersionIds: ctx.snapshot.selectedServices.map((s) => s.serviceVersionId), configHash: ctx.hash, batchId: opts.batchId ?? undefined });
      return { status: 'BLOCKED' as const, id: row?.id ?? null, ...(opts.preview ? { preview: true } : {}), reason, quality: report, gateStatus: gates.gates };
    }

    await save({ status: 'GENERATING', error: null, batchId: opts.batchId ?? undefined });
    const maxLead = campaign.maxAiCostPerLeadUsd !== null ? Number(campaign.maxAiCostPerLeadUsd) : settings.aiMaxCostPerLeadUsd;
    const attribution = { campaignId, leadId, profileVersionId: ctx.snapshot.profile?.versionId ?? null };
    const vars: Record<string, string> = {
      ...ctx.vars,
      profilePrompt: opts.note ? `${ctx.vars.profilePrompt}\n\nOne-off note for this regeneration: ${neutralizeTags(opts.note).slice(0, 1000)}` : ctx.vars.profilePrompt,
      instructions: opts.approach ? `${ctx.vars.instructions}\n\nDraft approach: ${opts.approach.instruction}` : ctx.vars.instructions,
    };
    vars.instructions += '\nUse only the authorized sender identity and campaign-selected approved service scope in the business context. Omit a sender name if none is authorized.';
    if (drafting) {
      vars.instructions += '\nDraft from the supplied profile and cited observations. Explain the concrete opportunity as a possibility. Contact timing is optional. Source titles support only what the title itself states. If the imported profile supports the opportunity without research claims, leave citation arrays empty.';
      if (ctx.draftScope === 'READY_COMPANY') vars.instructions += ' Use company-level personalization and avoid personal references.';
    } else if (autonomous) {
      vars.instructions += '\nAutonomous draft scope: ' + ctx.draftScope +
        '. Use eligible claims only for prospect facts, and treat each exact source excerpt as authoritative over the extracted paraphrase. ' +
        'For READY_COMPANY, address the company team, omit personal references, and do not infer a person’s role or activity. ' +
        'Require four dimensions: a cited observable signal, a specific opportunity hypothesis, a direct approved service connection, and a defensible reason to contact now. ' +
        `Evaluate timing as of ${new Date().toISOString().slice(0, 10)}. ` +
        'Provide contactTiming using cited evidence of a launch, upcoming event, active initiative, or recent change. State its reason as one verifiable fact about the trigger. When the source excerpt says now available or now has, use that wording. Omit exact dates unless the cited excerpt includes them. The fact that content exists or recurs, an undated archive, public-service notices, and generic topical adjacency are insufficient. Do not assume demand or a distribution gap. Return null serviceVersionId if any dimension is missing. ' +
        'A public-service or regulatory update is not a sales opportunity unless a cited source shows an applicable campaign, request for support, sponsorship, or external partnership. ' +
        'Use only the authorized sender identity in the business context; when absent, omit names and sign-offs. Never invent a name. ' +
        'The opportunity and serviceFit must explain the evidence-to-offer connection without asserting a pain point or buying intent.';
      if (ctx.draftScope === 'READY_COMPANY') {
        vars.template = '(company-level email; use no recipient placeholders)';
        vars.previous = '(previous personal references omitted)';
      }
    }
    const executionIds: string[] = [];
    let out: Personalization;
    try {
      const r = await runAi<Personalization>(workspaceId, 'PERSONALIZATION', vars, { entity: { type: 'lead_personalization', id: `${campaignId}:${leadId}:${stepId}` }, attribution, maxLeadCostUsd: maxLead, autonomous, drafting });
      executionIds.push(r.executionId);
      out = r.data;
    } catch (e) {
      const err = e as AppError;
      if (autonomous && isRetryableAiPause(err)) throw e;
      const status = err.code === 'AI_COST_LIMIT' || err.code === 'AI_BUDGET_EXCEEDED' ? 'SKIPPED' : 'FAILED';
      const row = await save({ status, error: `${err.code ?? 'ERROR'}: ${err.message}`.slice(0, 1000) });
      if (opts.preview) throw e;
      return { status, id: row?.id ?? null, reason: err.message, code: err.code };
    }

    const validOpportunityClaims = new Map(ctx.claims.filter(claim => ctx.writerClaimIds.has(claim.id)).map(claim => [claim.id, claim]));
    const approvedServiceIds = new Set(ctx.allowedServices.map(service => service.serviceVersionId));
    const opportunityOf = (analysis: Personalization['opportunityAnalysis']) => assessOpportunity({
      analysis, claims: validOpportunityClaims, contextClaims: ctx.claims, approvedServiceIds, draftProfile: ctx.draftProfile,
    });
    const initialOpportunity = opportunityOf(out.opportunityAnalysis);
    if (!drafting && autonomous && initialOpportunity.decision === 'NO_RELEVANT_OPPORTUNITY') {
      const reason = `NO_RELEVANT_OPPORTUNITY: ${describeOpportunityGap(initialOpportunity)}`.slice(0, 1000);
      const row = await save({ status: 'BLOCKED', error: reason, qualityPassed: false,
        scoreExplanation: { preparationPolicyVersion: 1, draftScope: ctx.draftScope ?? null, evidenceAssessments: ctx.evidenceAssessments, executionIds,
          opportunityDecision: initialOpportunity as unknown as Prisma.InputJsonValue,
          qualification: { qualificationDecision: 'NOT_REQUIRED_FOR_DRAFT' } },
        researchReportIds: ctx.reportIds });
      return { status: 'BLOCKED' as const, id: row?.id ?? null, reason, opportunityDecision: initialOpportunity.decision };
    }

    const others = opts.preview ? [] : await db().leadPersonalization.findMany({ where: { campaignId, stepId, leadId: { not: leadId }, openingLine: { not: null } }, select: { openingLine: true }, take: 300, orderBy: { updatedAt: 'desc' } });
    const evaluate = async (out: Personalization) => {
      // Evidence filter: only claims that were actually supplied to the writer count.
      const valid = new Map(ctx.claims.filter((c) => ctx.writerClaimIds.has(c.id)).map((c) => [c.id, c]));
      const usedClaims = out.usedClaimIds.filter((id) => valid.has(id)).map((id) => valid.get(id)!);
      const invalidClaimIds = out.usedClaimIds.filter((id) => !valid.has(id));
      const opp = out.opportunityAnalysis;
      const supportedIds = ctx.writerClaimIds;
      const opportunityAnalysis = {
        ...opp,
        serviceVersionId: ctx.allowedServices.some((s) => s.serviceVersionId === opp.serviceVersionId) ? opp.serviceVersionId : null,
        serviceMatchClaimIds: opp.serviceMatchClaimIds.filter((id) => supportedIds.has(id)),
        businessModel: opp.businessModel.basis === 'UNKNOWN' || !opp.businessModel.claimIds.length || !opp.businessModel.claimIds.every((id) => supportedIds.has(id))
          ? { statement: null, basis: 'UNKNOWN' as const, claimIds: [] }
          : opp.businessModel,
        facts: opp.facts.filter((f) => supportedIds.has(f.claimId)),
        inferences: opp.inferences.filter((i) => i.claimIds.length > 0 && i.claimIds.every((id) => supportedIds.has(id))),
        ...(ctx.claims.length || drafting ? {} : { qualification: 'INSUFFICIENT_INFORMATION' as const, confidence: 0, opportunity: null, serviceFit: null, recommendedApproach: null, unknowns: [...new Set([...opp.unknowns, 'No evidence-backed prospect claims were available.'])] }),
      };
      if (!opportunityAnalysis.serviceVersionId || (!drafting && !opportunityAnalysis.serviceMatchClaimIds.length)) opportunityAnalysis.serviceFit = null;
      const subject = ctx.step.threadMode === 'REPLY_IN_THREAD' && ctx.step.order > 1 ? null : (out.subject?.trim() || null);
      const body = out.body.trim();
      const openingLine = out.openingLine?.trim() || null;

      let draftRelevance: DraftRelevance | null = null;
      let fcSentences: FactCheckSentence[] | null = null;
      const factCheckRequired = true;
      try {
        const offerFacts = ctx.approvedOfferFacts.get(opportunityAnalysis.serviceVersionId ?? '');
        const textToCheck = [...new Set([subject, drafting && openingLine && body.includes(openingLine) ? null : openingLine, body,
          drafting && out.cta && body.includes(out.cta.trim()) ? null : out.cta,
          ...(drafting || autonomous ? [opportunityAnalysis.opportunity, opportunityAnalysis.serviceFit, ...(!drafting ? [opportunityAnalysis.contactTiming?.reason] : [])] : []),
        ].filter(Boolean))].join('\n');
        const fc = await factCheck(workspaceId, leadId, textToCheck, [ctx.profileFacts, offerFacts].filter(Boolean).join('\n\n'), { claims: autonomous || drafting ? [...valid.values()] : ctx.claims, attribution, maxLeadCostUsd: maxLead,
          draftProfile: ctx.draftProfile, draftContext: ctx.draftContext, autonomous, autonomousScope: !drafting && autonomous ? ctx.draftScope : undefined });
        if (fc.executionId) executionIds.push(fc.executionId);
        fcSentences = fc.sentences;
        draftRelevance = fc.draftRelevance ?? null;
        if (drafting || autonomous) {
          fcSentences = [...fcSentences, ...uncoveredDraftText(textToCheck, fcSentences.map(sentence => sentence.text))
            .map(text => ({ text, verdict: 'UNSUPPORTED' as const, claimIds: [], reason: 'Fact check did not cover this text verbatim.' }))];
          if (!drafting && !fcSentences.some(sentence => sentence.verdict === 'SUPPORTED' && sentence.claimIds?.some(id => opportunityAnalysis.serviceMatchClaimIds.includes(id)))) {
            fcSentences.push({ text: opportunityAnalysis.opportunity ?? '', verdict: 'UNSUPPORTED', claimIds: [],
              reason: 'No verified observation links the draft to the selected opportunity.' });
          }
          const timing = opportunityAnalysis.contactTiming;
          if (!drafting && timing && uncoveredDraftText(timing.reason, fcSentences.filter(sentence => sentence.verdict === 'SUPPORTED' &&
            sentence.claimIds?.some(id => timing.claimIds.includes(id))).map(sentence => sentence.text)).length) {
            fcSentences.push({ text: timing.reason, verdict: 'UNSUPPORTED', claimIds: [],
              reason: 'The timing rationale was not supported by the cited signal.' });
          }
        }
      } catch (e) {
        if (autonomous && isRetryableAiPause(e)) throw e;
        logger.warn({ err: (e as Error).message }, 'fact-check failed during personalization');
      }

      const quality = runQualityChecks({
        subject, openingLine, body, stepOrder: ctx.step.order, newThread: ctx.step.threadMode === 'NEW_THREAD' || ctx.step.order === 1,
        writing: ctx.resolved.writing, usedClaims, invalidClaimIds, availableClaimCount: ctx.claims.length,
        previousEmails: ctx.previous, otherLeadOpenings: others.map((o) => o.openingLine!),
        factCheck: fcSentences, factCheckRequired, draftOnly: drafting || preparing, allowProfileContext: drafting, postalAddressConfigured: !!ws.postalAddress?.trim(), insufficientContext: out.insufficientContext,
      });
      if (drafting) {
        applyDraftRelevance(quality, draftRelevance);
      } else applyCommercialRelevanceGate(quality, opportunityAnalysis, ctx.allowedServices);
      const opportunityDecision = opportunityOf(opp);
      if ((drafting || autonomous) && opportunityDecision.decision === 'NO_RELEVANT_OPPORTUNITY') {
        quality.checks.push({ id: 'opportunity_fit', label: 'Evidence-backed opportunity', status: 'fail',
          detail: `NO_RELEVANT_OPPORTUNITY: ${describeOpportunityGap(opportunityDecision)}` });
        quality.passed = false;
      }
      // Citations must be separately structured UUIDs of claims supplied to the writer.
      const citationProblems = citationIntegrity(out, fcSentences, ctx.writerClaimIds);
      if (citationProblems.length) {
        quality.checks.push({ id: 'citation_integrity', label: 'Structured evidence citations', status: 'fail',
          detail: `MALFORMED_CITATION: ${citationProblems.join('; ')}`.slice(0, 500) });
        quality.passed = false;
      }
      const draftText = [subject, openingLine, body, out.cta].filter(Boolean).join('\n');
      const senderProblems = unauthorizedSenderReferences(draftText, { authorized: [ctx.senderIdentity.sender, ctx.senderIdentity.company], workspaceName: ctx.senderIdentity.workspaceName });
      if (senderProblems.length) {
        quality.checks.push({ id: 'sender_identity', label: 'Authorized sender identity', status: 'fail',
          detail: `The draft names "${senderProblems[0]}", which is not a configured sender identity. Set the workspace sender legal name or the mailbox display name to authorize a sender.` });
        quality.passed = false;
      }
      if (drafting || autonomous) {
        const assertions = unsupportedNeedAssertions([openingLine, body], opportunityDecision.sourceFacts.map(fact => fact.quote));
        if (assertions.length) {
          quality.checks.push({ id: 'unsourced_need', label: 'No invented business need', status: 'fail',
            detail: `The draft asserts a need the sources do not state: ${assertions.join(', ')}.` });
          quality.passed = false;
        }
      }
      const ruleChecks = checkRuleTriggerTerms(ctx.snapshot.outreachRules ?? [], `${subject ?? ''}\n${openingLine ?? ''}\n${body}\n${out.cta ?? ''}`);
      quality.checks.push(...ruleChecks);
      if (ruleChecks.some((c) => c.status === 'fail')) quality.passed = false;
      return { out, subject, openingLine, body, usedClaims, opportunityAnalysis, fcSentences, quality, opportunityDecision };
    };

    let evaluated = await evaluate(out);
    let rewriteAttempted = false;
    if (!evaluated.quality.passed && (drafting || evaluated.fcSentences?.length || autonomous)) {
      rewriteAttempted = true;
      const feedback = evaluated.quality.checks.filter((check) => check.status === 'fail')
        .map((check) => `${check.label}: ${check.detail}`).join('\n');
      try {
        const rewrite = await runAi<Personalization>(workspaceId, 'PERSONALIZATION', {
          ...vars,
          instructions: `${vars.instructions}\n\nRewrite once using the original approved offer and evidence. Preserve the grounded observation and useful opportunity when the review permits. Address the following evaluation findings.\n${wrapUntrusted('evaluation', feedback, 2500)}${drafting ? '\n' + wrapUntrusted('original-draft', JSON.stringify({ subject: evaluated.subject, body: evaluated.body, opportunity: evaluated.opportunityAnalysis.opportunity }), 2500) : ''}`,
        }, { entity: { type: 'lead_personalization', id: `${campaignId}:${leadId}:${stepId}` }, attribution, maxLeadCostUsd: maxLead, autonomous, drafting });
        executionIds.push(rewrite.executionId);
        evaluated = await evaluate(rewrite.data);
      } catch (e) {
        if (autonomous && isRetryableAiPause(e)) throw e;
        logger.warn({ err: (e as Error).message }, 'controlled personalization rewrite failed');
      }
    }
    const { subject, openingLine, body, usedClaims, opportunityAnalysis, fcSentences, quality, opportunityDecision } = evaluated;
    out = evaluated.out;
    const costAgg = await db().aiExecution.aggregate({ where: { id: { in: executionIds } }, _sum: { costUsd: true } });
    const unpriced = await db().aiExecution.count({ where: { id: { in: executionIds }, costIsEstimate: true } });
    const cost = Number(costAgg._sum.costUsd ?? 0);
    // Only individually valid UUIDs of claims supplied to the writer are ever persisted or queried.
    const citedIds = new Set(partitionCitationIds([...usedClaims.map((claim) => claim.id), ...opportunityAnalysis.serviceMatchClaimIds,
      ...(opportunityAnalysis.contactTiming?.claimIds ?? []), ...(fcSentences ?? []).flatMap(sentence => sentence.claimIds ?? [])],
    new Set(validOpportunityClaims.keys())).ids);
    const selectedServiceVersionIds = opportunityAnalysis.serviceVersionId ? [opportunityAnalysis.serviceVersionId] : [];
    const provenance = { retrievedKnowledgeIds: ctx.retrievedKnowledgeIds, retrievedExampleIds: ctx.retrievedExampleIds,
      researchEvidenceIds: [...new Set(ctx.claims.filter((claim) => citedIds.has(claim.id)).map((claim) => claim.evidence.id))], selectedServiceVersionIds };
    const explanation = { ...(drafting ? { generatedAsDraft: true } : {}), ...(drafting || autonomous ? { preparationPolicyVersion: 1, draftScope: ctx.draftScope, evidenceAssessments: ctx.evidenceAssessments, qualification: { qualificationDecision: 'NOT_REQUIRED_FOR_DRAFT' }, executionIds, opportunityDecision } : {}), senderIdentity: { sender: ctx.senderIdentity.sender || null, company: ctx.senderIdentity.company || null }, excludedServiceScope: ctx.excludedServiceScope, rewriteAttempted, decision: quality.passed ? 'PASS' : 'HOLD', factors: quality.scoreExplanation, disclaimer: quality.scoreDisclaimer, basis: out.personalizationBasis, opportunityAnalysis, factCheck: fcSentences, provenance, model: null as string | null, frozenConfig: ctx.frozen, missingPromptVariables: ctx.profilePrompt.missing };

    if (opts.preview) {
      return { status: quality.passed ? 'GENERATED' : 'BLOCKED', preview: true, subject, subjectAlternatives: out.subjectAlternatives, openingLine, body, cta: out.cta, usedClaims: usedClaims.map((c) => ({ id: c.id, text: c.text, url: c.evidence.url, fetchedAt: c.evidence.fetchedAt })), opportunityAnalysis, quality, costUsd: cost, costIsEstimate: unpriced > 0, prompt: { profile: ctx.profilePrompt.text, instructions: ctx.vars.instructions }, explanation, variantContextHash: variantContextHash(ctx), executionIds,
        selectionData: { configHash: ctx.hash, profileVersionId: ctx.snapshot.profile?.versionId ?? null, variantId: ctx.variant.id, reportIds: ctx.reportIds, ...provenance },
      };
    }

    const prev = await db().leadPersonalization.findUniqueOrThrow({ where: { campaignId_leadId_stepId: { campaignId, leadId, stepId } } });
    const revision = prev.revision + 1;
    // Model output is never its own approval. Passing quality checks is necessary but not
    // sufficient; a human must explicitly approve this revision before send preparation.
    const content = !quality.passed
      ? { subject: null, openingLine: null, body: null, cta: null }
      : { subject, openingLine, body, cta: out.cta?.trim() || null };
    const row = await db().$transaction(async (tx) => {
      if (drafting || autonomous) {
        const active = await tx.campaign.count({ where: { id: campaignId, workspaceId,
          status: preparing ? 'PREPARING' : autoSend ? { in: ['APPROVED', 'RUNNING', 'PAUSED'] } : undefined } });
        const activeBatch = !opts.batchId || await tx.personalizationBatch.count({ where: { id: opts.batchId, status: 'RUNNING' } });
        const rejected = citedIds.size ? await tx.researchClaim.count({ where: { workspaceId, id: { in: [...citedIds] }, status: 'REJECTED' } }) : 0;
        if (!active || !activeBatch || rejected) throw new AppError('CONFLICT', 'Preparation stopped or a cited claim was rejected during generation.', 409);
      }
      const r = await tx.leadPersonalization.update({
        where: { id: prev.id, revision: prev.revision, ...((drafting || autonomous) ? { status: 'GENERATING' as const } : {}), ...(opts.force ? {} : { manuallyEdited: false }) },
        data: {
          ...content, variantId: ctx.variant.id, subjectAlternatives: autonomous || !quality.passed ? [] : out.subjectAlternatives.slice(0, 5), usedClaimIds: usedClaims.map((c) => c.id), researchReportIds: ctx.reportIds, retrievedKnowledgeIds: ctx.retrievedKnowledgeIds, retrievedExampleIds: ctx.retrievedExampleIds, selectedServiceVersionIds,
          quality: quality as unknown as Prisma.InputJsonValue, qualityPassed: quality.passed, score: quality.score, scoreExplanation: explanation as unknown as Prisma.InputJsonValue,
          costUsd: { increment: cost }, costIsEstimate: unpriced > 0, status: quality.passed ? 'GENERATED' : 'BLOCKED',
          manuallyEdited: false, editedById: null, editedAt: null,
          approvedById: null, approvedAt: null, approvedContentHash: null,
          configHash: ctx.hash, profileVersionId: ctx.snapshot.profile?.versionId ?? null, revision, error: !quality.passed && (drafting || autonomous)
            ? (opportunityDecision.decision === 'NO_RELEVANT_OPPORTUNITY'
              ? `NO_RELEVANT_OPPORTUNITY: ${describeOpportunityGap(opportunityDecision)}`.slice(0, 1000)
              : 'QA_FAILED: automated correction did not pass evidence and quality checks.')
            : null, generatedAt: new Date(),
        },
      });
      await tx.personalizationRevision.create({ data: { workspaceId, personalizationId: r.id, revision, source: 'AI', ...content, usedClaimIds: r.usedClaimIds, retrievedKnowledgeIds: ctx.retrievedKnowledgeIds, retrievedExampleIds: ctx.retrievedExampleIds, selectedServiceVersionIds, quality: quality as unknown as Prisma.InputJsonValue, score: quality.score, costUsd: cost, executionIds, createdById: actor.userId ?? null } });
      return r;
    });
    if (autoSend && row.status === 'GENERATED' && quality.passed && row.body) {
      // Automatic sending: the checks are the reviewer. Approval is recorded as the system, with its basis.
      const approvedRow = await db().leadPersonalization.update({ where: { id: row.id, revision }, data: { status: 'APPROVED', approvedById: null, approvedAt: new Date(), approvedContentHash: contentHashOf(row) } });
      await audit(workspaceId, WORKER_ACTOR, 'personalization.auto_approved', { type: 'lead_personalization', id: row.id }, { campaignId, leadId, stepId, revision, score: quality.score });
      await releaseWaitingOutbound(workspaceId, campaignId, leadId, stepId);
      await publish(workspaceId, 'personalization.updated', { campaignId, leadId, stepId, status: approvedRow.status });
      return { status: approvedRow.status, id: row.id, revision, quality, costUsd: cost, autoApproved: true };
    }
    await publish(workspaceId, 'personalization.updated', { campaignId, leadId, stepId, status: row.status });
    return { status: row.status, id: row.id, revision, quality, costUsd: cost };
  } finally {
    await release();
  }
}

type DraftAlternative = Extract<Awaited<ReturnType<typeof generateForLead>>, { selectionData: object }> & {
  label: (typeof DRAFT_APPROACHES)[number]['label'];
  selectable: boolean;
  selectionId: string;
};

export async function generateDraftVariants(workspaceId: string, id: string, actor: Actor) {
  const row = await db().leadPersonalization.findFirst({ where: { id, workspaceId } });
  if (!row) throw NotFound('Personalization');
  if (row.status === 'APPROVED') throw new AppError('CONFLICT', 'Approved drafts are preserved. Regenerate explicitly before requesting alternatives.', 409);
  if (!(await campaignAudience(workspaceId, row.campaignId, [row.leadId])).includes(row.leadId)) throw NotFound('Campaign prospect');
  const release = await acquireLock(`pz:${row.campaignId}:${row.leadId}:${row.stepId}`, 600_000);
  if (!release) throw new AppError('CONFLICT', 'Draft generation is already running.', 409);
  try {
    const variants: DraftAlternative[] = [];
    for (const approach of DRAFT_APPROACHES) {
      const draft = await generateForLead(workspaceId, row.campaignId, row.leadId, row.stepId, { preview: true, actor, approach });
      if (!('selectionData' in draft) || !draft.selectionData) throw new AppError('QUALITY_CHECK_FAILED', 'An eligible service and usable prospect context are required for draft alternatives.', 409);
      const duplicate: boolean = variants.some(other => similarity(other.body ?? '', draft.body ?? '') >= 0.72);
      variants.push({ ...draft, label: approach.label, selectionId: sha256(JSON.stringify([approach.label, draft.variantContextHash, draft.subject, draft.openingLine, draft.body, draft.cta])), selectable: draft.status === 'GENERATED' && !duplicate });
    }
    if (new Set(variants.map(draft => draft.variantContextHash)).size !== 1) {
      throw new AppError('CONFLICT', 'Draft context changed during generation. Retry with the current evidence.', 409);
    }
    const updated = await db().leadPersonalization.updateMany({
      where: { workspaceId, id, revision: row.revision, status: row.status },
      data: { draftVariants: variants as unknown as Prisma.InputJsonValue },
    });
    if (!updated.count) throw new AppError('CONFLICT', 'The draft changed while alternatives were generated.', 409);
    await audit(workspaceId, actor, 'personalization.variants_generated', { type: 'personalization', id }, { count: variants.length });
    return { variants };
  } finally {
    await release();
  }
}

export async function selectDraftVariant(workspaceId: string, id: string, selectionId: string, expectedRevision: number, actor: Actor) {
  const row = await db().leadPersonalization.findFirst({ where: { id, workspaceId }, include: { lead: { include: { company: true } } } });
  if (!row) throw NotFound('Personalization');
  if (row.status === 'APPROVED' || row.revision !== expectedRevision) throw new AppError('CONFLICT', 'The draft was approved or changed. Refresh before selecting an alternative.', 409);
  const variants = row.draftVariants as unknown as DraftAlternative[] | null;
  const selected = variants?.find(variant => variant.selectionId === selectionId);
  if (!selected) throw new AppError('CONFLICT', 'This alternative changed. Refresh and review the current drafts.', 409);
  if (!selected.selectable || !selected.body || !selected.quality?.passed || !selected.selectionData) {
    throw new AppError('QUALITY_CHECK_FAILED', 'This alternative did not pass review checks.', 400);
  }
  const campaign = await loadCampaign(workspaceId, row.campaignId);
  if (!(await campaignAudience(workspaceId, row.campaignId, [row.leadId])).includes(row.leadId)) throw NotFound('Campaign prospect');
  const context = await buildContext(workspaceId, campaign, row.lead, row.stepId, false, true);
  if (variantContextHash(context) !== selected.variantContextHash) throw new AppError('CONFLICT', 'Evidence or campaign configuration changed. Regenerate alternatives.', 409);
  const picked = selected.selectionData;
  const content = { subject: selected.subject ?? null, openingLine: selected.openingLine ?? null, body: selected.body, cta: selected.cta ?? null };
  const usedClaimIds = selected.usedClaims?.map(claim => claim.id) ?? [];
  const quality = selected.quality as unknown as Prisma.InputJsonValue;
  const revision = row.revision + 1;
  await db().$transaction(async tx => {
    const changed = await tx.leadPersonalization.updateMany({
      where: { workspaceId, id, revision: row.revision, status: row.status },
      data: {
        ...content, revision, quality, usedClaimIds, qualityPassed: true, status: 'GENERATED', error: null,
        score: selected.quality.score, scoreExplanation: { ...selected.explanation, selectedApproach: selected.label } as unknown as Prisma.InputJsonValue,
        variantId: picked.variantId, profileVersionId: picked.profileVersionId, configHash: picked.configHash,
        researchReportIds: picked.reportIds, retrievedKnowledgeIds: picked.retrievedKnowledgeIds,
        retrievedExampleIds: picked.retrievedExampleIds, selectedServiceVersionIds: picked.selectedServiceVersionIds,
        subjectAlternatives: selected.subjectAlternatives ?? [],
        approvedAt: null, approvedById: null, approvedContentHash: null,
        manuallyEdited: false, editedAt: null, editedById: null, generatedAt: new Date(),
      },
    });
    if (!changed.count) throw new AppError('CONFLICT', 'The draft changed while selecting the alternative.', 409);
    await tx.personalizationRevision.create({ data: {
      workspaceId, personalizationId: id, revision, source: 'AI', ...content, quality, score: selected.quality?.score,
      usedClaimIds, retrievedKnowledgeIds: picked.retrievedKnowledgeIds, retrievedExampleIds: picked.retrievedExampleIds,
      selectedServiceVersionIds: picked.selectedServiceVersionIds, executionIds: selected.executionIds ?? [], createdById: actor.userId ?? null,
    } });
  });
  await audit(workspaceId, actor, 'personalization.variant_selected', { type: 'personalization', id }, { revision, approach: selected.label });
  return { revision, status: 'GENERATED' };
}

// ------------------------------------------------------------------ review actions

export const EditSchema = z.object({
  subject: z.string().max(300).nullable().optional(),
  openingLine: z.string().max(1000).nullable().optional(),
  body: z.string().min(1).max(10000).optional(),
  cta: z.string().max(1000).nullable().optional(),
  rerunFactCheck: z.boolean().default(true),
  feedbackNote: z.string().max(1000).optional(),
  feedbackScope: z.enum(['GLOBAL', 'CAMPAIGN', 'PROSPECT', 'FACTUAL']).default('CAMPAIGN'),
});

export async function getPersonalization(workspaceId: string, id: string) {
  const p = await db().leadPersonalization.findFirst({
    where: { id, workspaceId },
    include: { lead: { include: { company: true } }, step: { select: { id: true, order: true, threadMode: true, personalizationMode: true } }, variant: { select: { label: true, subject: true, body: true } }, revisions: { orderBy: { revision: 'desc' }, take: 20 }, campaign: { select: { id: true, name: true, status: true } } },
  });
  if (!p) throw NotFound('Personalization');
  const claims = queryableIds(p.usedClaimIds).length ? await db().researchClaim.findMany({ where: { workspaceId, id: { in: queryableIds(p.usedClaimIds) } }, include: { evidence: { select: { url: true, title: true, fetchedAt: true, sourceType: true } } } }) : [];
  return { ...p, usedClaims: claims, contentHashMatches: p.status === 'APPROVED' ? p.approvedContentHash === contentHashOf(p) : null };
}

/** Everything a reviewer needs for one lead: research, evidence, every step's generated email, warnings, cost. */
export async function leadReview(workspaceId: string, campaignId: string, leadId: string) {
  const campaign = await loadCampaign(workspaceId, campaignId);
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, include: { company: true } });
  if (!lead) throw NotFound('Lead');
  const rows = await db().leadPersonalization.findMany({ where: { campaignId, leadId }, include: { step: { select: { order: true } }, variant: { select: { label: true } } }, orderBy: { step: { order: 'asc' } } });
  const { snapshot } = await effectiveSnapshot(workspaceId, campaign);
  const research = resolveFromSnapshot(snapshot, null, null).research;
  const ev = await evidenceForLead(workspaceId, lead, research, undefined, { drafting: true });
  const { identity, qualification } = await assessProspectQualification(workspaceId, lead, snapshot.icp?.id, ev.claims);
  const reports = await db().researchReport.findMany({ where: { workspaceId, ...prospectReportScope(leadId, lead.companyId) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5, include: { evidence: { select: { id: true, url: true, title: true, sourceType: true, fetchedAt: true } } } });
  const [pendingClaims, extractionAttempts] = await Promise.all([
    db().researchClaim.findMany({
      where: { workspaceId, status: 'NEEDS_REVIEW', reportId: { in: await currentProspectReportIds(workspaceId, lead.id, lead.companyId) } },
      select: { id: true, reportId: true, text: true, quote: true, evidence: { select: { url: true, title: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    db().aiExecution.findMany({
      where: { workspaceId, task: 'FACT_EXTRACTION', entityType: 'research_report', entityId: { in: reports.map(report => report.id) } },
      select: { id: true, entityId: true, provider: true, model: true, status: true, usedFallback: true, errorMessage: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const usage = await db().aiExecution.groupBy({
    by: ['task', 'costIsEstimate'], where: { workspaceId, campaignId, leadId },
    _sum: { costUsd: true, inputTokens: true, outputTokens: true }, _count: { _all: true },
  });
  return {
    lead, identity, qualification, campaignStatus: campaign.status, steps: (campaign.sequence?.steps ?? []).map((s) => ({ id: s.id, order: s.order, personalizationMode: s.personalizationMode, threadMode: s.threadMode })),
    personalizations: rows.map((r) => ({ ...r, contentHashMatches: r.status === 'APPROVED' ? r.approvedContentHash === contentHashOf(r) : null })),
    research: { readiness: researchReadiness(reports[0]?.status, ev.claims.length, pendingClaims.length, research.minClaims), pendingClaims, claims: ev.claims.map((c) => ({ id: c.id, text: c.text, quote: c.quote, category: c.category, confidence: c.confidence, url: c.evidence.url, title: c.evidence.title, fetchedAt: c.evidence.fetchedAt, sourceType: c.evidence.sourceType })), excludedByRules: ev.excluded, reports: reports.map((r) => ({ id: r.id, leadId: r.leadId, status: r.status, summary: r.summary, error: r.error, createdAt: r.createdAt, completedAt: r.completedAt, sources: r.evidence, extractionAttempts: extractionAttempts.filter(a => a.entityId === r.id) })) },
    aiCostUsd: usage.reduce((total, stage) => total + Number(stage._sum.costUsd ?? 0), 0),
    aiStages: usage.map(stage => ({ task: stage.task, estimated: stage.costIsEstimate, executions: stage._count._all,
      costUsd: Number(stage._sum.costUsd ?? 0), inputTokens: stage._sum.inputTokens ?? 0, outputTokens: stage._sum.outputTokens ?? 0 })),
  };
}

export async function editPersonalization(workspaceId: string, id: string, input: z.infer<typeof EditSchema>, actor: Actor) {
  const p = await db().leadPersonalization.findFirst({ where: { id, workspaceId }, include: { campaign: true, step: true, lead: { include: { company: true } } } });
  if (!p) throw NotFound('Personalization');
  if (['QUEUED', 'GENERATING'].includes(p.status)) throw new AppError('CONFLICT', 'Wait for the current generation before editing.', 409);
  const content = {
    subject: input.subject !== undefined ? input.subject : p.subject,
    openingLine: input.openingLine !== undefined ? input.openingLine : p.openingLine,
    body: input.body ?? p.body ?? '',
    cta: input.cta !== undefined ? input.cta : p.cta,
  };
  const campaign = await loadCampaign(workspaceId, p.campaignId);
  const generatedRevision = await db().personalizationRevision.findFirst({ where: { workspaceId, personalizationId: p.id, source: 'AI' }, orderBy: { revision: 'desc' } });
  const priorExplanation = p.scoreExplanation as { generatedAsDraft?: boolean; opportunityAnalysis?: Personalization['opportunityAnalysis'] } | null;
  const drafting = priorExplanation?.generatedAsDraft === true;
  const ctx = await buildContext(workspaceId, campaign, p.lead, p.stepId, false, drafting);
  const priorAnalysis = priorExplanation?.opportunityAnalysis;
  const offerFacts = ctx.approvedOfferFacts.get(priorAnalysis?.serviceVersionId ?? '');
  let relevance: DraftRelevance | null = null;
  let fc: FactCheckSentence[] | null = null;
  const executionIds: string[] = [];
  {
    try {
      const ws0 = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
      const maxLead = p.campaign.maxAiCostPerLeadUsd !== null ? Number(p.campaign.maxAiCostPerLeadUsd) : readSettings(ws0.settings).aiMaxCostPerLeadUsd;
      const text = [...new Set([content.subject, content.openingLine, content.body, content.cta,
        ...(drafting ? [priorAnalysis?.opportunity, priorAnalysis?.serviceFit] : [])].filter(Boolean))].join('\n');
      const r = await factCheck(workspaceId, p.leadId, text, [ctx.profileFacts, offerFacts].filter(Boolean).join('\n\n'), { claims: ctx.claims, attribution: { campaignId: p.campaignId, leadId: p.leadId }, maxLeadCostUsd: maxLead, draftProfile: ctx.draftProfile, draftContext: ctx.draftContext });
      relevance = r.draftRelevance ?? null;
      fc = drafting ? [...r.sentences, ...uncoveredDraftText(text, r.sentences.map(sentence => sentence.text))
        .map(text => ({ text, verdict: 'UNSUPPORTED' as const, claimIds: [], reason: 'Fact check did not cover this text verbatim.' }))] : r.sentences;
      if (r.executionId) executionIds.push(r.executionId);
    } catch (e) { logger.warn({ err: (e as Error).message }, 'fact-check after edit failed'); }
  }
  const valid = new Map(ctx.claims.map((c) => [c.id, c]));
  const usedClaims = p.usedClaimIds.filter((cid) => valid.has(cid)).map((cid) => valid.get(cid)!);
  const others = await db().leadPersonalization.findMany({ where: { campaignId: p.campaignId, stepId: p.stepId, leadId: { not: p.leadId }, openingLine: { not: null } }, select: { openingLine: true }, take: 300 });
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const quality = runQualityChecks({
    ...content, stepOrder: p.step.order, newThread: p.step.threadMode === 'NEW_THREAD' || p.step.order === 1, writing: ctx.resolved.writing,
    usedClaims, invalidClaimIds: [], availableClaimCount: ctx.claims.length, previousEmails: ctx.previous, otherLeadOpenings: others.map((o) => o.openingLine!),
    factCheck: fc, factCheckRequired: true, draftOnly: drafting, allowProfileContext: drafting, postalAddressConfigured: !!ws.postalAddress?.trim(),
  });
  if (drafting) applyDraftRelevance(quality, relevance);
  if (drafting && priorAnalysis) {
    const decision = assessOpportunity({ analysis: priorAnalysis, claims: valid, draftProfile: ctx.draftProfile,
      approvedServiceIds: new Set(ctx.allowedServices.map(service => service.serviceVersionId)) });
    if (decision.decision === 'NO_RELEVANT_OPPORTUNITY') {
      quality.checks.push({ id: 'opportunity_fit', label: 'Evidence-backed opportunity', status: 'fail', detail: describeOpportunityGap(decision) });
      quality.passed = false;
    }
  } else if (priorAnalysis) applyCommercialRelevanceGate(quality, {
    ...priorAnalysis,
    serviceMatchClaimIds: priorAnalysis.serviceMatchClaimIds.filter((claimId) => valid.has(claimId)),
    facts: priorAnalysis.facts.filter((fact) => valid.has(fact.claimId)),
    inferences: priorAnalysis.inferences.filter((inference) => inference.claimIds.every((claimId) => valid.has(claimId))),
  }, ctx.allowedServices);
  else {
    quality.checks.push({ id: 'commercial_relevance', label: 'ICP, opportunity and service relevance', status: 'fail', detail: 'Opportunity and service match must be regenerated and reviewed before this email can be approved' });
    quality.passed = false;
  }
  const ruleChecks = checkRuleTriggerTerms(ctx.snapshot.outreachRules ?? [], `${content.subject ?? ''}\n${content.openingLine ?? ''}\n${content.body}\n${content.cta ?? ''}`);
  quality.checks.push(...ruleChecks);
  if (ruleChecks.some((c) => c.status === 'fail')) quality.passed = false;
  const revision = p.revision + 1;
  const prevExplanation = (p.scoreExplanation ?? {}) as Record<string, unknown>;
  const row = await db().$transaction(async (tx) => {
    const changed = await tx.leadPersonalization.updateMany({
      where: { id: p.id, revision: p.revision, status: { notIn: ['QUEUED', 'GENERATING'] } },
      data: { ...content, manuallyEdited: true, editedById: actor.userId ?? null, editedAt: new Date(), quality: quality as unknown as Prisma.InputJsonValue, qualityPassed: quality.passed, score: quality.score, scoreExplanation: { ...prevExplanation, factors: quality.scoreExplanation, disclaimer: quality.scoreDisclaimer, factCheck: fc } as unknown as Prisma.InputJsonValue, status: quality.passed ? 'GENERATED' : 'BLOCKED', approvedById: null, approvedAt: null, approvedContentHash: null, revision },
    });
    if (!changed.count) throw new AppError('CONFLICT', 'This draft changed while you were editing. Reopen it and try again.', 409);
    const r = await tx.leadPersonalization.findUniqueOrThrow({ where: { id: p.id } });
    await tx.personalizationRevision.create({ data: { workspaceId, personalizationId: p.id, revision, source: 'MANUAL', ...content, usedClaimIds: p.usedClaimIds, retrievedKnowledgeIds: p.retrievedKnowledgeIds, retrievedExampleIds: p.retrievedExampleIds, selectedServiceVersionIds: p.selectedServiceVersionIds, quality: quality as unknown as Prisma.InputJsonValue, score: quality.score, executionIds, createdById: actor.userId ?? null } });
    return r;
  });
  await audit(workspaceId, actor, 'personalization.edited', { type: 'personalization', id }, { revision, wasApproved: p.status === 'APPROVED' });
  await outreachBrain.recordFeedback(workspaceId, id, 'EDITED', { subject: generatedRevision?.subject ?? p.subject, openingLine: generatedRevision?.openingLine ?? p.openingLine, body: generatedRevision?.body ?? p.body, cta: generatedRevision?.cta ?? p.cta }, content, actor, input.feedbackNote, input.feedbackScope).catch((e) => logger.warn({ err: (e as Error).message }, 'could not save AI learning feedback'));
  return { status: row.status, revision, quality };
}

export async function approvePersonalizations(workspaceId: string, ids: string[], actor: Actor) {
  const rows = await db().leadPersonalization.findMany({ where: { workspaceId, id: { in: ids } } });
  if (rows.length !== new Set(ids).size) throw NotFound('Personalization');
  const approved: string[] = [];
  const refused: Array<{ id: string; reason: string }> = [];
  for (const r of rows) {
    if (r.status === 'APPROVED') { approved.push(r.id); continue; }
    if (!['GENERATED', 'BLOCKED'].includes(r.status) || !r.body) { refused.push({ id: r.id, reason: `status ${r.status}` }); continue; }
    if (!r.qualityPassed) { refused.push({ id: r.id, reason: 'failing quality checks — edit or regenerate first' }); continue; }
    if (Array.isArray(r.draftVariants) && !(r.scoreExplanation as { selectedApproach?: string } | null)?.selectedApproach) {
      refused.push({ id: r.id, reason: 'select an evaluated alternative before approving' }); continue;
    }
    if ((r.quality as { policyVersion?: number } | null)?.policyVersion !== 2) {
      refused.push({ id: r.id, reason: 'quality policy changed — regenerate or revalidate this email before approval' }); continue;
    }
    await db().leadPersonalization.update({ where: { id: r.id }, data: { status: 'APPROVED', approvedById: actor.userId ?? null, approvedAt: new Date(), approvedContentHash: contentHashOf(r) } });
    await outreachBrain.recordFeedback(workspaceId, r.id, 'APPROVED', { subject: r.subject, openingLine: r.openingLine, body: r.body, cta: r.cta }, { subject: r.subject, openingLine: r.openingLine, body: r.body, cta: r.cta }, actor).catch((e) => logger.warn({ err: (e as Error).message }, 'could not save AI approval feedback'));
    await releaseWaitingOutbound(workspaceId, r.campaignId, r.leadId, r.stepId);
    approved.push(r.id);
  }
  if (approved.length) await audit(workspaceId, actor, 'personalization.approved', { type: 'campaign', id: rows[0].campaignId }, { count: approved.length });
  if (ids.length === 1 && refused.length) throw new AppError('QUALITY_CHECK_FAILED', `Cannot approve: ${refused[0].reason}`, 400, refused);
  return { approved: approved.length, refused };
}

export async function rejectPersonalization(workspaceId: string, id: string, reason: string, actor: Actor, reasonCode: import('./outreach-brain.js').FeedbackReasonCode = 'OTHER') {
  const r = await db().leadPersonalization.findFirst({ where: { id, workspaceId } });
  if (!r) throw NotFound('Personalization');
  await db().leadPersonalization.update({ where: { id }, data: { status: 'REJECTED', error: reason.slice(0, 500), approvedById: null, approvedAt: null, approvedContentHash: null } });
  await outreachBrain.recordFeedback(workspaceId, id, 'REJECTED', { subject: r.subject, openingLine: r.openingLine, body: r.body, cta: r.cta }, { subject: r.subject, openingLine: r.openingLine, body: r.body, cta: r.cta }, actor, reason, 'CAMPAIGN', reasonCode).catch((e) => logger.warn({ err: (e as Error).message }, 'could not save AI rejection feedback'));
  await audit(workspaceId, actor, 'personalization.rejected', { type: 'personalization', id }, { reason });
}

/** Re-queue outbound emails that were waiting for this personalization. Idempotent: prepare only acts on PENDING. */
export async function releaseWaitingOutbound(workspaceId: string, campaignId: string, leadId: string, stepId: string) {
  const waiting = await db().outboundEmail.findMany({ where: { workspaceId, campaignId, stepId, campaign: { status: { not: 'PREPARING' } }, status: 'AWAITING_APPROVAL', lastError: WAITING_MARKER, enrollment: { leadId } } });
  for (const o of waiting) {
    const r = await db().outboundEmail.updateMany({ where: { id: o.id, status: 'AWAITING_APPROVAL' }, data: { status: 'PENDING', approvalStatus: 'NOT_REQUIRED', lastError: null } });
    if (r.count) await enqueue(QUEUES.prepare, 'outbound.prepare', { workspaceId, outboundId: o.id }, { jobId: `prepare-${o.id}-pz-${Date.now()}` });
  }
  return waiting.length;
}

// ------------------------------------------------------------------ listing

export const ListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  status: z.enum(['QUEUED', 'GENERATING', 'NEEDS_RESEARCH', 'GENERATED', 'BLOCKED', 'APPROVED', 'REJECTED', 'FAILED', 'SKIPPED']).optional(),
  stepId: z.string().uuid().optional(),
  q: z.string().max(200).optional(),
});

export async function listForCampaign(workspaceId: string, campaignId: string, q: z.infer<typeof ListSchema>) {
  const campaign = await loadCampaign(workspaceId, campaignId);
  const where: Prisma.LeadPersonalizationWhereInput = { workspaceId, campaignId, ...(q.status ? { status: q.status } : {}), ...(q.stepId ? { stepId: q.stepId } : {}), ...(q.q ? { lead: { OR: [{ emailNormalized: { contains: q.q.toLowerCase() } }, { firstName: { contains: q.q, mode: 'insensitive' } }, { lastName: { contains: q.q, mode: 'insensitive' } }] } } : {}) };
  const [items, total, byStatus, cost] = await Promise.all([
    db().leadPersonalization.findMany({ where, orderBy: [{ updatedAt: 'desc' }], skip: (q.page - 1) * q.pageSize, take: q.pageSize, select: { id: true, leadId: true, stepId: true, status: true, subject: true, openingLine: true, score: true, qualityPassed: true, quality: true, scoreExplanation: true, costUsd: true, costIsEstimate: true, manuallyEdited: true, revision: true, error: true, configHash: true, updatedAt: true, lead: { select: { id: true, email: true, firstName: true, lastName: true, title: true, companyId: true, company: { select: { name: true } } } }, step: { select: { order: true } }, variant: { select: { label: true } } } }),
    db().leadPersonalization.count({ where }),
    db().leadPersonalization.groupBy({ by: ['status'], where: { workspaceId, campaignId }, _count: { _all: true } }),
    db().aiExecution.aggregate({ where: { workspaceId, campaignId }, _sum: { costUsd: true } }),
  ]);
  const readiness = new Map<string, ReturnType<typeof researchReadiness>>();
  if (items.length) {
    const { snapshot } = await effectiveSnapshot(workspaceId, campaign);
    const policy = resolveFromSnapshot(snapshot, null, null).research;
    const leads = new Map(items.map(item => [item.lead.id, item.lead]));
    await Promise.all([...leads.values()].map(async lead => {
      const [latest, reportIds] = await Promise.all([
        db().researchReport.findFirst({ where: { workspaceId, ...prospectReportScope(lead.id, lead.companyId) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { status: true } }),
        currentProspectReportIds(workspaceId, lead.id, lead.companyId),
      ]);
      const [evidence, pending] = await Promise.all([
        evidenceForLead(workspaceId, lead, policy, reportIds),
        db().researchClaim.count({ where: { workspaceId, reportId: { in: reportIds }, status: 'NEEDS_REVIEW' } }),
      ]);
      readiness.set(lead.id, researchReadiness(latest?.status, evidence.claims.length, pending, policy.minClaims));
    }));
  }
  return {
    items: items.map((i) => ({ ...i, draftScope: (i.scoreExplanation as { draftScope?: string } | null)?.draftScope,
      scoreExplanation: undefined, research: readiness.get(i.leadId), warnings: ((i.quality as unknown as QualityReport | null)?.checks ?? []).filter((c) => c.status !== 'pass').map((c) => `${c.label}: ${c.detail}`), quality: undefined })),
    total,
    summary: { byStatus: Object.fromEntries(byStatus.map((b) => [b.status, b._count._all])), aiCostUsd: Number(cost._sum.costUsd ?? 0) },
  };
}

// ------------------------------------------------------------------ audience, estimates and batches

export async function campaignAudience(workspaceId: string, campaignId: string, leadIds?: string[]) {
  const lists = await db().campaignList.findMany({ where: { workspaceId, campaignId } });
  const members = await db().leadListMember.findMany({ where: { workspaceId, listId: { in: lists.map((l) => l.listId) }, ...(leadIds?.length ? { leadId: { in: leadIds } } : {}) }, distinct: ['leadId'], select: { leadId: true }, take: 10_000 });
  return members.map((m) => m.leadId);
}

export const BatchSchema = z.object({
  stepIds: z.array(z.string().uuid()).max(10).optional(),
  leadIds: z.array(z.string().uuid()).max(5000).optional(),
  force: z.boolean().default(false),
  onlyMissing: z.boolean().default(true),
  maxCostUsd: z.number().min(0).max(10000).nullable().optional(),
});

async function plannedPairs(workspaceId: string, campaignId: string, input: z.infer<typeof BatchSchema>,
  page?: { afterLeadId?: string }) {
  const campaign = await loadCampaign(workspaceId, campaignId);
  const steps = (campaign.sequence?.steps ?? []).filter((s) => s.personalizationMode !== 'TEMPLATE_ONLY' && (!input.stepIds?.length || input.stepIds.includes(s.id)));
  const pageSize = 250;
  const pageRows = page ? await db().lead.findMany({
    where: { workspaceId, ...(page.afterLeadId ? { id: { gt: page.afterLeadId } } : {}),
      listMembers: { some: { workspaceId, list: { campaigns: { some: { workspaceId, campaignId } } } } } },
    orderBy: { id: 'asc' }, take: pageSize + 1, select: { id: true },
  }) : [];
  const leads = page ? pageRows.slice(0, pageSize).map(row => row.id) : await campaignAudience(workspaceId, campaignId, input.leadIds);
  const nextLeadId = pageRows.length > pageSize ? leads[leads.length - 1] : null;
  const existing = await db().leadPersonalization.findMany({ where: { campaignId, leadId: { in: leads }, stepId: { in: steps.map((s) => s.id) } }, select: { leadId: true, stepId: true, status: true, manuallyEdited: true } });
  const key = (l: string, s: string) => `${l}:${s}`;
  const ex = new Map(existing.map((e) => [key(e.leadId, e.stepId), e]));
  const pairs: Array<{ leadId: string; stepId: string }> = [];
  let preserved = 0;
  for (const l of leads) for (const s of steps) {
    const e = ex.get(key(l, s.id));
    if (e && (['GENERATING', 'QUEUED'].includes(e.status) || (!input.force &&
      (e.status === 'APPROVED' || (page && e.status === 'REJECTED') || e.manuallyEdited || (input.onlyMissing && (e.status === 'GENERATED' || (e.status === 'BLOCKED' && campaign.status !== 'PREPARING'))))))) {
      preserved++;
      continue;
    }
    pairs.push({ leadId: l, stepId: s.id });
  }
  return { campaign, steps, leads, pairs, preserved, nextLeadId };
}

export async function estimateBatch(workspaceId: string, campaignId: string, input: z.infer<typeof BatchSchema>,
  plan?: Awaited<ReturnType<typeof plannedPairs>>) {
  const { campaign, steps, leads, pairs, preserved } = plan ?? await plannedPairs(workspaceId, campaignId, input);
  if (!pairs.length) return { leads: leads.length, steps: steps.length, generations: 0, preserved, estimatedUsd: 0, perGenerationUsd: 0, priced: true, note: 'Nothing to generate.' };
  // Build a real prompt for a sample pair to size the request.
  let chars = 9000;
  try {
    const lead = await db().lead.findFirstOrThrow({ where: { id: pairs[0].leadId }, include: { company: true } });
    const ctx = await buildContext(workspaceId, campaign, lead, pairs[0].stepId);
    chars = Object.values(ctx.vars).reduce((s, v) => s + v.length, 0) + 3000;
  } catch { /* fall back to the default size */ }
  const gen = await estimateCallCost(workspaceId, 'PERSONALIZATION', chars, 900);
  const fc = await estimateCallCost(workspaceId, 'FACT_CHECK', 6000, 700);
  const per = gen.usd + fc.usd;
  return {
    leads: leads.length, steps: steps.length, generations: pairs.length, preserved,
    perGenerationUsd: per, estimatedUsd: per * pairs.length, priced: gen.priced && fc.priced, model: gen.model,
    note: `Estimate assumes ~${Math.round(chars / 4)} input tokens and up to 900 output tokens per email plus one mandatory fact-check call. Actual cost is recorded per call.${gen.priced ? '' : ' The model has no price configured, so this estimate is $0 — add a price in AI settings.'}`,
  };
}

export async function createBatch(workspaceId: string, campaignId: string, input: z.infer<typeof BatchSchema>, actor: Actor, { prepareProspects = false, autonomous = false, afterLeadId }: { prepareProspects?: boolean; autonomous?: boolean; afterLeadId?: string } = {}) {
  const plan = await plannedPairs(workspaceId, campaignId, input, autonomous ? { afterLeadId } : undefined);
  const { pairs, nextLeadId } = plan;
  const est = await estimateBatch(workspaceId, campaignId, input, plan);
  if (!pairs.length && !nextLeadId && !afterLeadId) throw new AppError('CONFLICT', prepareProspects
    ? 'No drafts to prepare. Add prospects and an AI-enabled step, or check existing drafts and runs.'
    : 'Nothing to generate (everything is approved, edited or already generated). Use force to regenerate.', 409);
  if (pairs.length > 5000) throw new AppError('VALIDATION_FAILED', 'At most 5,000 generations per batch', 400);
  const allocate = async (tx: Prisma.TransactionClient) => {
    const batch = await tx.personalizationBatch.create({ data: { workspaceId, campaignId, status: pairs.length ? 'RUNNING' : 'COMPLETED', completedAt: pairs.length ? null : new Date(), total: pairs.length, estimatedCostUsd: est.estimatedUsd, maxCostUsd: input.maxCostUsd ?? null, options: { ...input, prepareProspects, autonomous, nextLeadId, ...(autonomous ? { preparationPolicyVersion: 1 } : {}) } as Prisma.InputJsonValue, createdById: actor.userId ?? null } });
    const queued = [];
    for (const p of pairs) {
      const key = { workspaceId, campaignId, leadId: p.leadId, stepId: p.stepId };
      const updated = await tx.leadPersonalization.updateMany({
        where: { ...key, status: { notIn: [...(input.force ? ['GENERATING', 'QUEUED'] as const : ['APPROVED', 'GENERATING', 'QUEUED'] as const), ...(autonomous ? ['REJECTED'] as const : [])] }, ...(input.force ? {} : { manuallyEdited: false }) },
        data: { status: 'QUEUED', batchId: batch.id, error: null },
      });
      const created = updated.count ? 0 : (await tx.leadPersonalization.createMany({
        data: { ...key, status: 'QUEUED', batchId: batch.id }, skipDuplicates: true,
      })).count;
      if (updated.count || created) queued.push(p);
    }
    if (queued.length !== pairs.length) {
      await tx.personalizationBatch.update({ where: { id: batch.id }, data: { total: queued.length, ...(queued.length ? {} : { status: 'COMPLETED', completedAt: new Date() }) } });
    }
    return { batch, queued };
  };
  const { batch, queued } = autonomous
    ? await db().$transaction(allocate, { timeout: 60_000 })
    : await allocate(db());
  // Steps are generated in order per lead so follow-ups can see earlier drafts.
  const byLead = new Map<string, string[]>();
  const order = new Map((await loadCampaign(workspaceId, campaignId)).sequence?.steps.map((s) => [s.id, s.order]) ?? []);
  for (const p of queued) byLead.set(p.leadId, [...(byLead.get(p.leadId) ?? []), p.stepId]);
  for (const [leadId, stepIds] of byLead) {
    stepIds.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    try {
      await enqueue(QUEUES.personalize, 'personalize.lead', { workspaceId, campaignId, leadId, stepIds, batchId: batch.id, force: input.force }, { jobId: `pz-${batch.id}-${leadId}`, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } });
    } catch (error) {
      if (autonomous) logger.error({ batchId: batch.id, leadId, err: (error as Error).message }, 'Preparation job awaiting reconciliation');
      else await markBatchLeadFailed(workspaceId, { campaignId, leadId, stepIds, batchId: batch.id }, `Could not queue draft generation: ${(error as Error).message}`);
    }
  }
  if (!queued.length && autonomous && nextLeadId) await queuePreparationContinuation(batch.id, workspaceId);
  await audit(workspaceId, actor, 'personalization.batch_created', { type: 'campaign', id: campaignId }, { batchId: batch.id, generations: queued.length, estimatedUsd: est.estimatedUsd });
  return { batchId: batch.id, generations: queued.length, estimate: est, nextLeadId };
}

/** Worker: generate all requested steps for one lead within a batch, respecting the batch cost cap. */
export async function processBatchLead(workspaceId: string, data: { campaignId: string; leadId: string; stepIds: string[]; batchId: string; force?: boolean }) {
  const batch = await db().personalizationBatch.findFirst({ where: { id: data.batchId, workspaceId } });
  if (!batch || batch.status !== 'RUNNING') return { skipped: 'batch is inactive' };
  const autonomous = (batch.options as { autonomous?: boolean } | null)?.autonomous === true;
  const prepareProspects = (batch.options as { prepareProspects?: boolean } | null)?.prepareProspects === true;
  const outstanding = await db().leadPersonalization.count({ where: {
    workspaceId, batchId: batch.id, leadId: data.leadId, status: { in: ['QUEUED', 'GENERATING'] },
  } });
  if (!outstanding) return { skipped: 'all assigned steps already processed' };
  const campaign = await loadCampaign(workspaceId, data.campaignId);
  if (prepareProspects && campaign.status !== 'PREPARING') {
    await markBatchLeadFailed(workspaceId, data, 'Campaign preparation stopped.');
    return { skipped: 'campaign preparation stopped' };
  }
  await ensureUnattendedResearch(workspaceId, campaign, data.leadId, true);
  for (const stepId of data.stepIds) {
    const row = await db().leadPersonalization.findUnique({ where: { campaignId_leadId_stepId: { campaignId: data.campaignId, leadId: data.leadId, stepId } } });
    if (!row || row.batchId !== batch.id || !['QUEUED', 'GENERATING'].includes(row.status)) continue; // already handled (retry-safe)
    const fresh = await db().personalizationBatch.findUniqueOrThrow({ where: { id: batch.id } });
    if (fresh.status === 'CANCELLED') {
      const skipped = await db().leadPersonalization.updateMany({ where: { id: row.id, batchId: batch.id, status: 'QUEUED' }, data: { status: 'SKIPPED', error: fresh.error ?? 'batch cancelled' } });
      if (skipped.count) await bump(batch.id, 'skipped', 0);
      continue;
    }
    if (prepareProspects && !await db().campaign.count({ where: { workspaceId, id: data.campaignId, status: 'PREPARING' } })) {
      await markBatchLeadFailed(workspaceId, data, 'Campaign preparation stopped.');
      break;
    }
    // Unexpected errors propagate: the row stays QUEUED so the BullMQ retry picks it up; the last attempt marks it failed.
    const r = await generateForLead(workspaceId, data.campaignId, data.leadId, stepId, { batchId: batch.id, force: data.force, autonomous, batchResearch: true, preparationBatch: prepareProspects });
    if (r.status === 'GENERATING') throw new Error('Generation for this lead/step is already in progress; retrying later'); // lock held elsewhere — let BullMQ retry
    const cost = 'costUsd' in r && typeof r.costUsd === 'number' ? r.costUsd : 0;
    const kind = ['FAILED', 'BLOCKED'].includes(r.status) ? 'failed' : r.status === 'SKIPPED' || r.status === 'NEEDS_RESEARCH' ? 'skipped' : 'done';
    await bump(batch.id, kind, cost);
  }
  return { ok: true };
}

/** Automatic sending is on and the campaign is approved (running or paused). */
export function isAutoSendCampaign(campaign: { status: string; aiOverrides: unknown }) {
  return ['APPROVED', 'RUNNING', 'PAUSED'].includes(campaign.status) && (campaign.aiOverrides as { autoSend?: unknown } | null)?.autoSend === true;
}

/** Research for an automatic-sending prospect: the site (reused when recent) and the open web. */
async function ensureUnattendedResearch(workspaceId: string, campaign: { id: string; maxAiCostPerLeadUsd: Prisma.Decimal | null }, leadId: string, drafting = false) {
  const recentSite = await db().researchReport.count({ where: { workspaceId, leadId, researchDepth: { not: WEB_AGENT_DEPTH }, status: 'COMPLETED', completedAt: { gte: new Date(Date.now() - 7 * 86_400_000) } } });
  if (!recentSite) {
    try { await runResearch(workspaceId, { leadId, campaignId: campaign.id, autonomous: true, drafting }); }
    catch (error) {
      if (isRetryableAiPause(error)) throw error;
      logger.warn({ workspaceId, leadId, code: (error as AppError).code }, 'site research unavailable; continuing');
    }
  }
  if (drafting) {
    const lead = await db().lead.findFirst({ where: { workspaceId, id: leadId }, include: { company: true } });
    if (!lead) return;
    const { snapshot } = await effectiveSnapshot(workspaceId, await loadCampaign(workspaceId, campaign.id));
    const evidence = await evidenceForLead(workspaceId, lead, resolveFromSnapshot(snapshot, null, null).research, undefined, { drafting: true });
    if (evidence.claims.some(claim => ['content', 'news', 'events', 'event', 'recent_signal'].includes(claim.category))) return;
  }
  await runWebResearchStage(workspaceId, campaign, leadId, drafting);
}

/** A fresh open-web research report is reused for a week; a provider without web search is skipped, not failed. */
async function runWebResearchStage(workspaceId: string, campaign: { id: string; maxAiCostPerLeadUsd: Prisma.Decimal | null }, leadId: string, drafting = false) {
  const fresh = await db().researchReport.count({ where: { workspaceId, leadId, researchDepth: WEB_AGENT_DEPTH, status: 'COMPLETED',
    ...(drafting ? { OR: [{ coverage: { path: ['researchOutcome'], equals: Prisma.JsonNull } },
      { coverage: { path: ['webAgent', 'draftCollectionVersion'], equals: 1 } }] } : {}),
    completedAt: { gte: new Date(Date.now() - 7 * 86_400_000) } } });
  if (fresh) return;
  try {
    await webResearchLead(workspaceId, leadId, { campaignId: campaign.id, autonomous: true, drafting,
      maxLeadCostUsd: campaign.maxAiCostPerLeadUsd !== null ? Number(campaign.maxAiCostPerLeadUsd) : null });
  } catch (error) {
    if (isRetryableAiPause(error)) throw error;
    logger.warn({ workspaceId, leadId, code: (error as AppError).code, err: (error as Error).message.slice(0, 200) }, 'web research unavailable; continuing with collected sources');
  }
}

/** Work that must wait and retry rather than fail: a shared budget lease, or a subscription usage limit. */
export function isRetryableAiPause(error: unknown) {
  const e = error as AppError;
  return e?.code === 'AI_PREPARATION_BUSY' || (e?.code === 'AI_SUBSCRIPTION_UNAVAILABLE' && (e.details as { kind?: string } | undefined)?.kind === 'USAGE_LIMIT');
}

async function queuePreparationContinuation(batchId: string, workspaceId: string) {
  await enqueue(QUEUES.personalize, 'personalize.continue', { workspaceId, batchId },
    { jobId: `pz-continue-${batchId}`, delay: 2_000 }).catch(error => {
    logger.error({ batchId, err: (error as Error).message }, 'Could not enqueue next preparation page');
  });
}

export async function recoverAutonomousPreparation() {
  const batches = await db().personalizationBatch.findMany({
    where: { status: 'RUNNING', campaign: { status: 'PREPARING' }, options: { path: ['autonomous'], equals: true },
      createdAt: { lt: new Date(Date.now() - 60_000) } },
    orderBy: { createdAt: 'asc' }, take: 20,
  });
  for (const batch of batches) {
    const pending = await db().leadPersonalization.findMany({
      where: { batchId: batch.id, status: { in: ['QUEUED', 'GENERATING'] } },
      orderBy: { step: { order: 'asc' } }, select: { leadId: true, stepId: true },
    });
    const leads = new Map<string, string[]>();
    for (const row of pending) leads.set(row.leadId, [...(leads.get(row.leadId) ?? []), row.stepId]);
    for (const [leadId, stepIds] of leads) {
      const jobId = `pz-${batch.id}-${leadId}`;
      const job = await queue(QUEUES.personalize).getJob(jobId);
      const data = { workspaceId: batch.workspaceId, campaignId: batch.campaignId, batchId: batch.id, leadId, stepIds };
      if (!job) {
        await enqueue(QUEUES.personalize, 'personalize.lead', data, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } });
      } else if (await job.getState() === 'failed') {
        await markBatchLeadFailed(batch.workspaceId, data, job.failedReason || 'Preparation job exhausted its retry budget.');
      }
    }
    if (!pending.length) {
      const statuses = await db().leadPersonalization.groupBy({
        by: ['status'], where: { batchId: batch.id }, _count: { _all: true },
      });
      const counts = { done: 0, failed: 0, skipped: 0 };
      for (const row of statuses) {
        const key = ['BLOCKED', 'FAILED'].includes(row.status) ? 'failed'
          : ['SKIPPED', 'NEEDS_RESEARCH'].includes(row.status) ? 'skipped' : 'done';
        counts[key] += row._count._all;
      }
      const completed = await db().personalizationBatch.updateMany({ where: { id: batch.id, status: 'RUNNING' },
        data: { status: 'COMPLETED', completedAt: new Date(), ...counts } });
      const options = batch.options as { nextLeadId?: string | null };
      if (completed.count && options.nextLeadId) await queuePreparationContinuation(batch.id, batch.workspaceId);
    }
  }
  const pages = await db().personalizationBatch.findMany({
    where: { status: 'COMPLETED', campaign: { status: 'PREPARING' },
      options: { path: ['autonomous'], equals: true },
      NOT: { options: { path: ['nextLeadId'], equals: Prisma.AnyNull } },
      completedAt: { gte: new Date(Date.now() - 86_400_000), lt: new Date(Date.now() - 60_000) } },
    orderBy: { completedAt: 'desc' }, distinct: ['campaignId'], take: 20,
    select: { id: true, workspaceId: true, campaignId: true },
  });
  for (const page of pages) {
    const latest = await db().personalizationBatch.findFirst({
      where: { workspaceId: page.workspaceId, campaignId: page.campaignId, options: { path: ['prepareProspects'], equals: true } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true },
    });
    if (latest?.id === page.id && !await queue(QUEUES.personalize).getJob(`pz-continue-${page.id}`)) {
      await queuePreparationContinuation(page.id, page.workspaceId);
    }
  }
  return { inspected: batches.length, continuationPages: pages.length };
}

export async function continuePreparation(workspaceId: string, batchId: string) {
  const batch = await db().personalizationBatch.findFirst({ where: { id: batchId, workspaceId, status: 'COMPLETED' } });
  const options = batch?.options as { autonomous?: boolean; nextLeadId?: string } | undefined;
  if (!batch || !options?.autonomous || !options.nextLeadId) return { skipped: true };
  const { activatePreparation } = await import('./engine.js');
  return activatePreparation(workspaceId, batch.campaignId, WORKER_ACTOR, true, options.nextLeadId, batch.id);
}

async function bump(batchId: string, field: 'done' | 'failed' | 'skipped', cost: number) {
  const b = await db().personalizationBatch.update({ where: { id: batchId }, data: { [field]: { increment: 1 }, spentUsd: { increment: cost } } });
  if (b.maxCostUsd !== null && Number(b.spentUsd) >= Number(b.maxCostUsd) && b.status === 'RUNNING') {
    const sk = await db().leadPersonalization.updateMany({ where: { batchId, status: 'QUEUED' }, data: { status: 'SKIPPED', error: 'batch cost cap reached' } });
    await db().personalizationBatch.update({ where: { id: batchId }, data: { status: 'CANCELLED', skipped: { increment: sk.count }, error: `Batch cost cap $${Number(b.maxCostUsd)} reached ($${Number(b.spentUsd).toFixed(4)} spent)`, completedAt: new Date() } });
    await notifyWorkspace(b.workspaceId, 'MANAGER', { type: 'ai.budget', title: 'Personalization batch stopped at its cost cap', link: `/campaigns/${b.campaignId}` });
  } else if (b.status === 'RUNNING' && b.done + b.failed + b.skipped >= b.total) {
    const finished = await db().personalizationBatch.updateMany({ where: { id: batchId, status: 'RUNNING' },
      data: { status: 'COMPLETED', completedAt: new Date() } });
    const options = b.options as { autonomous?: boolean; nextLeadId?: string } | null;
    if (finished.count && options?.autonomous && options.nextLeadId) {
      await queuePreparationContinuation(batchId, b.workspaceId);
    }
  }
  await publish(b.workspaceId, 'personalization.batch', { batchId, campaignId: b.campaignId });
}

/** Called by the worker when a batch job exhausted its retries. */
export async function markBatchLeadFailed(workspaceId: string, data: { campaignId: string; leadId: string; stepIds: string[]; batchId: string }, error: string) {
  for (const stepId of data.stepIds) {
    const r = await db().leadPersonalization.updateMany({ where: { workspaceId, campaignId: data.campaignId, leadId: data.leadId, stepId, batchId: data.batchId, status: { in: ['QUEUED', 'GENERATING'] } }, data: { status: 'FAILED', error: error.slice(0, 1000),
      subject: null, openingLine: null, body: null, cta: null, qualityPassed: false } });
    if (r.count) await bump(data.batchId, 'failed', 0);
  }
}

export async function listBatches(workspaceId: string, campaignId: string) {
  return db().personalizationBatch.findMany({ where: { workspaceId, campaignId }, orderBy: { createdAt: 'desc' }, take: 20 });
}

export async function cancelPreparationBatches(tx: Prisma.TransactionClient, workspaceId: string, campaignId: string) {
  const batches = await tx.personalizationBatch.findMany({
    where: { workspaceId, campaignId, status: 'RUNNING', options: { path: ['prepareProspects'], equals: true } },
    select: { id: true },
  });
  for (const batch of batches) {
    const stopped = await tx.personalizationBatch.updateMany({ where: { id: batch.id, status: 'RUNNING' },
      data: { status: 'CANCELLED', error: 'AI preparation paused', completedAt: new Date() } });
    if (!stopped.count) continue;
    const pending = await tx.leadPersonalization.updateMany({ where: { batchId: batch.id, status: 'QUEUED' },
      data: { status: 'SKIPPED', error: 'AI preparation paused' } });
    await tx.personalizationBatch.update({ where: { id: batch.id }, data: { skipped: { increment: pending.count } } });
  }
}

export async function cancelBatch(workspaceId: string, batchId: string, actor: Actor) {
  const b = await db().personalizationBatch.findFirst({ where: { id: batchId, workspaceId } });
  if (!b) throw NotFound('Batch');
  if (b.status !== 'RUNNING') throw new AppError('CONFLICT', `Batch is ${b.status}`, 409);
  const r = await db().leadPersonalization.updateMany({ where: { batchId, status: 'QUEUED' }, data: { status: 'SKIPPED', error: 'batch cancelled' } });
  await db().personalizationBatch.update({ where: { id: batchId }, data: { status: 'CANCELLED', skipped: { increment: r.count }, error: 'cancelled by user', completedAt: new Date() } });
  await audit(workspaceId, actor, 'personalization.batch_cancelled', { type: 'campaign', id: b.campaignId }, { batchId, skipped: r.count });
}

export async function retryFailed(workspaceId: string, campaignId: string, actor: Actor) {
  const failed = await db().leadPersonalization.findMany({ where: { workspaceId, campaignId, status: 'FAILED' }, select: { leadId: true, stepId: true } });
  if (!failed.length) return { queued: 0 };
  return createBatch(workspaceId, campaignId, { leadIds: [...new Set(failed.map((f) => f.leadId))], stepIds: [...new Set(failed.map((f) => f.stepId))], force: false, onlyMissing: false }, actor);
}

/** Preview the configuration the next generation will use for one lead (no AI call, no cost). */
export async function promptPreview(workspaceId: string, campaignId: string, leadId: string, stepId: string) {
  const campaign = await loadCampaign(workspaceId, campaignId);
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, include: { company: true } });
  if (!lead) throw NotFound('Lead');
  const ctx = await buildContext(workspaceId, campaign, lead, stepId, false, true);
  return {
    frozenConfig: ctx.frozen, configHash: ctx.hash, variant: ctx.variant.label,
    resolved: { writing: ctx.resolved.writing, writingSources: ctx.resolved.writingSources, research: ctx.resolved.research, blocks: ctx.resolved.blocks },
    profilePrompt: ctx.profilePrompt, claims: ctx.claims.length, excludedClaims: ctx.excludedClaims,
    previousSteps: ctx.previous.map((p) => p.stepOrder),
    prompt: { instructions: ctx.vars.instructions, stepContext: ctx.vars.stepContext, knowledgeChars: ctx.vars.knowledge.length, claims: ctx.vars.claims },
  };
}

/** Queue research for campaign leads that have no completed research yet (or older than maxAgeDays). */
export async function researchMissing(workspaceId: string, campaignId: string, maxAgeDays: number, actor: Actor) {
  const leads = await campaignAudience(workspaceId, campaignId);
  const since = new Date(Date.now() - maxAgeDays * 86400_000);
  const have = await db().researchReport.findMany({ where: { workspaceId, leadId: { in: leads }, status: 'COMPLETED', completedAt: { gte: since } }, select: { leadId: true }, distinct: ['leadId'] });
  const done = new Set(have.map((h) => h.leadId));
  const todo = leads.filter((l) => !done.has(l)).slice(0, 1000);
  for (const leadId of todo) await enqueue(QUEUES.research, 'research.lead', { workspaceId, leadId, campaignId }, { jobId: `research-${campaignId}-${leadId}-${Math.floor(Date.now() / 3_600_000)}` });
  await audit(workspaceId, actor, 'personalization.research_queued', { type: 'campaign', id: campaignId }, { leads: todo.length });
  return { queued: todo.length, alreadyResearched: done.size };
}
