const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export function isCompanySource(url: string, companyWebsite?: string | null) {
  try {
    const domain = new URL(companyWebsite ?? '').hostname.replace(/^www\./, '');
    const source = new URL(url);
    return source.protocol === 'https:' && source.hostname.replace(/^www\./, '') === domain;
  } catch {
    return false;
  }
}

export function draftTargetScope(profile: { firstName?: string | null; lastName?: string | null; title?: string | null; companyName?: string | null },
  hasCompanyContext: boolean, corroboratedIdentity: boolean) {
  const nameKey = (value: string) => normalize(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const name = nameKey([profile.firstName, profile.lastName].filter(Boolean).join(' '));
  const namedContact = profile.firstName?.trim() && profile.title?.trim() &&
    name !== nameKey(profile.companyName ?? '') && name !== nameKey(profile.title ?? '');
  return namedContact && (corroboratedIdentity || !hasCompanyContext) ? 'READY_PERSON' : 'READY_COMPANY';
}

export function assessPreparationEvidence(claim: {
  status: string;
  confidence: number;
  quote: string;
  evidence: { sourceType: string; url: string; content: string };
}, companyWebsite?: string | null, webVerified = false) {
  if (claim.status === 'REJECTED') return 'UNSUPPORTED';
  if (claim.status === 'SUPPORTED') return 'VERIFIED_FACT';
  const quote = normalize(claim.quote);
  // Web research findings whose quote the server found on the page or in provider-returned text.
  if (webVerified && claim.status === 'NEEDS_REVIEW' && claim.confidence >= 0.8 && quote.length >= 16 &&
    normalize(claim.evidence.content).includes(quote)) return 'STRONGLY_SUPPORTED_OBSERVATION';
  if (claim.status !== 'NEEDS_REVIEW' || claim.confidence < 0.8 || claim.evidence.sourceType !== 'WEBSITE') return 'UNCERTAIN';
  if (isCompanySource(claim.evidence.url, companyWebsite) && quote.length >= 16 &&
    normalize(claim.evidence.content).includes(quote)) return 'STRONGLY_SUPPORTED_OBSERVATION';
  return 'UNCERTAIN';
}

export function uncoveredDraftText(text: string, reviewed: string[]) {
  const normalizeText = (value: string) => value.normalize('NFKC')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
  const covered = reviewed.map(normalizeText).filter(Boolean);
  const paragraphs = text.split(/\n+/).map(value => value.trim()).filter(Boolean);
  return paragraphs.filter(paragraph => {
    let remaining = normalizeText(paragraph);
    while (remaining) {
      const match = covered.filter(segment => remaining.startsWith(segment))
        .sort((a, b) => b.length - a.length)[0];
      if (!match) return true;
      remaining = remaining.slice(match.length).trimStart();
    }
    return false;
  });
}

export type SourceFailureCode = 'SOURCE_RESTRICTED' | 'SOURCE_UNAVAILABLE' | 'INVALID_ROBOTS_RESPONSE';
export function sourceFailureCode(code?: string, status?: number): SourceFailureCode {
  if (code === 'ROBOTS_MALFORMED') return 'INVALID_ROBOTS_RESPONSE';
  if (code === 'ROBOTS_DISALLOWED' || status === 401 || status === 403) return 'SOURCE_RESTRICTED';
  return 'SOURCE_UNAVAILABLE';
}

/**
 * Research outcome when collection produced no usable evidence. A source-access failure is reported
 * as such: it says nothing about whether the prospect is relevant.
 */
export function researchContextOutcome(evidenceCount: number, failures: ReadonlyArray<{ code: SourceFailureCode; url: string }>) {
  if (evidenceCount > 0) return { outcome: null, sourceAccess: null };
  const order: SourceFailureCode[] = ['SOURCE_RESTRICTED', 'INVALID_ROBOTS_RESPONSE', 'SOURCE_UNAVAILABLE'];
  const primary = order.find(code => failures.some(failure => failure.code === code)) ?? null;
  return { outcome: 'INSUFFICIENT_CONTEXT' as const, sourceAccess: primary };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/**
 * Citations must be arrays of individual UUIDs. An entry holding several IDs ("a, b"), a non-UUID or
 * a non-string is malformed; it is reported, never split or guessed, and never reaches a UUID query.
 */
export function partitionCitationIds(values: unknown, eligible?: ReadonlySet<string>) {
  const list = Array.isArray(values) ? values : values == null ? [] : [values];
  const ids: string[] = [];
  const malformed: string[] = [];
  const ineligible: string[] = [];
  for (const value of list) {
    if (!isUuid(value)) malformed.push(String(value).slice(0, 120));
    else if (eligible && !eligible.has(value)) ineligible.push(value);
    else if (!ids.includes(value)) ids.push(value);
  }
  return { ids, malformed, ineligible };
}

/** Defensive filter for stored ID lists before a UUID column query. */
export const queryableIds = (values: readonly unknown[]) => values.filter(isUuid);

export function hasApprovedScope(service: { description: string; deliverables: string[]; customerProblems?: string[]; desiredOutcomes?: string[]; commercialBoundaries?: string[] }) {
  const fields = [service.description, ...service.deliverables, ...(service.customerProblems ?? []), ...(service.desiredOutcomes ?? []), ...(service.commercialBoundaries ?? [])];
  return !!service.description.trim() && !fields.some(text =>
    /(?:^|\n)\s*(?:\[\s*)?draft\s*(?:\]|[:–—-])|\b(?:test draft|unapproved|not (?:yet )?approved|pending approval|scope (?:is )?(?:pending|unconfirmed|tbd)|confirm (?:exact )?scope|confirm deliverables|to be confirmed|placeholder|lorem ipsum)\b|\bTBD\b/i.test(text));
}

const EDUCATIONAL = /\b(?:how to|how-to|guides?|tips?|tutorials?|learn(?:ing)?|lessons?|ways to|steps to|strategies for|playbooks?|checklists?|best practices|beginner'?s|101)\b/i;
const FIRST_PARTY_CHANGE = /\b(?:launch(?:ed|es|ing)?|introduc(?:es|ed|ing)|unveil(?:s|ed|ing)?|announc(?:es|ed|ing)|now (?:has|offers|supports|available|live)|is (?:here|live|now available)|registration (?:is )?(?:open|opens)|just (?:got|launched|released))\b/i;
const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const TIMING_PATTERNS: Record<string, RegExp> = {
  LAUNCH: new RegExp(String.raw`\b(?:launch(?:ed|es|ing)?|introduc(?:es|ed|ing)|unveil(?:s|ed|ing)?|releas(?:ed|es|ing)|now (?:has|offers|supports|available|live)|is (?:here|live|out))\b|(?:^|[.!?]\s+)new\s*:|\bnew (?:feature|product|version|release|app|integration|connector|edition|tool|service)s?\b`, 'i'),
  UPCOMING_EVENT: /\b(?:conference|summit|event|webinar|meetup|workshop|festival|expo|convention|symposium|qcon)\b/i,
  ACTIVE_INITIATIVE: /\b(?:pilot|initiative|partnership|expansion|new series|(?:launch(?:ed|es|ing)?|running|kick(?:ed|s)? off)\b.{0,30}\bcampaign|campaign (?:launch(?:ed|es)?|is live))\b/i,
  RECENT_CHANGE: /\b(?:recently|announc(?:ed|es|ing)|expand(?:ed|s|ing)|launch(?:ed|es|ing)|rebrand(?:ed|s)?|acquir(?:ed|es)|opened|now (?:has|offers|supports|available|live)|just got)\b/i,
};
const EVENT_TIMING = /\b(?:upcoming|registration|register|tickets|save the date|call for (?:papers|speakers)|early[- ]bird|will (?:take place|be held))\b/i;

/**
 * A defensible reason to contact now: the cited quote itself evidences the trigger.
 * Publishing activity, an archive, evergreen educational content or a bare year is not a trigger.
 */
export function assessOpportunityTiming(
  timing: { signal: string; reason: string; claimIds: string[] } | null | undefined,
  claims: ReadonlyMap<string, { quote: string }>,
  now = Date.now(),
) {
  if (!timing?.reason.trim() || !timing.claimIds.length || !timing.claimIds.every(id => claims.has(id))) return false;
  const pattern = TIMING_PATTERNS[timing.signal];
  if (!pattern) return false;
  return timing.claimIds.some(id => {
    const quote = claims.get(id)!.quote;
    if (EDUCATIONAL.test(quote) && !FIRST_PARTY_CHANGE.test(quote)) return false;
    const dateTexts = quote.match(new RegExp(String.raw`\b(?:20\d{2}-\d{2}-\d{2}|(?:${MONTHS}) \d{1,2},? 20\d{2})\b`, 'gi')) ?? [];
    const dates = dateTexts.map(value => Date.parse(value)).filter(Number.isFinite);
    if (timing.signal === 'UPCOMING_EVENT') {
      if (!pattern.test(quote)) return false;
      return dates.length ? dates.some(date => date >= now - 86_400_000) : EVENT_TIMING.test(quote);
    }
    if (!pattern.test(quote)) return false;
    return !dates.length || dates.some(date => date <= now && date >= now - 90 * 86_400_000);
  });
}

/** Words that assert a prospect's problem, gap, goal or demand. They must come from a cited source, never from the model. */
const NEED_ASSERTION = /\b(?:struggl\w*|pain points?|(?:marketing|content|distribution|growth|visibility|engagement) gaps?|gaps? in|lacks?|lacking|missing out|underperform\w*|under-?utili[sz]\w*|losing|falling behind|bottlenecks?|needs? (?:help|more|better|to (?:grow|improve|increase|reach|scale))|looking (?:for|to)|trying to|wants? to (?:grow|scale|reach|increase)|aims? to (?:grow|scale|reach|increase)|growth (?:goals?|targets?|objectives?)|demand for|untapped|not (?:reaching|converting|getting))\b/gi;

export function unsupportedNeedAssertions(texts: ReadonlyArray<string | null | undefined>, citedQuotes: readonly string[]) {
  const sources = normalize(citedQuotes.join(' '));
  const found = new Set<string>();
  for (const text of texts) for (const match of (text ?? '').matchAll(NEED_ASSERTION)) {
    const term = normalize(match[0]);
    if (!sources.includes(term)) found.add(term);
  }
  return [...found];
}

const STOP = new Set('the and for with that this from into your their they them its our are was were has have had will would could should about over more most than then also just like such very what when where which while who whom whose why how can may might must each other some only same both into onto upon through across after before under between within without these those there here been being team teams company business businesses content service services offer help email emails short form'.split(' '));
const tokens = (value: string) => new Set(normalize(value).match(/[\p{L}\p{N}][\p{L}\p{N}'-]{3,}/gu)?.filter(token => !STOP.has(token)) ?? []);

type Dimension = { met: boolean; detail: string };
export type OpportunityAssessment = {
  decision: 'RELEVANT_OPPORTUNITY' | 'NO_RELEVANT_OPPORTUNITY';
  dimensions: { signal: Dimension; opportunity: Dimension; service: Dimension; timing: Dimension };
  /** Exact source excerpts the assessment relies on (facts). */
  sourceFacts: Array<{ claimId: string; quote: string }>;
  /** Model-generated interpretations, never treated as facts. */
  hypotheses: string[];
  unsupportedAssertions: string[];
};

/**
 * Four required dimensions: an observable cited signal, a specific opportunity derived from that
 * signal, a direct connection to an approved service, and a defensible reason to contact now.
 * Any missing dimension yields NO_RELEVANT_OPPORTUNITY, however much research exists.
 */
export function assessOpportunity(input: {
  analysis: {
    opportunity: string | null; serviceFit: string | null; recommendedApproach?: string | null; serviceVersionId: string | null;
    serviceMatchClaimIds: string[]; facts: Array<{ statement: string; claimId: string }>;
    inferences: Array<{ statement: string; claimIds: string[] }>;
    contactTiming: { signal: string; reason: string; claimIds: string[] } | null | undefined;
  };
  claims: ReadonlyMap<string, { quote: string; text?: string }>;
  contextClaims?: readonly { quote: string }[];
  approvedServiceIds: ReadonlySet<string>;
  now?: number;
  draftProfile?: string;
}): OpportunityAssessment {
  const { analysis, claims } = input;
  const drafting = input.draftProfile !== undefined;
  const matchIds = analysis.serviceMatchClaimIds;
  const cited = matchIds.filter(id => claims.has(id));
  const linkedFacts = analysis.facts.filter(fact => fact.statement.trim() && cited.includes(fact.claimId));
  const sourceFacts = [...new Set([...cited, ...(analysis.contactTiming?.claimIds ?? []).filter(id => claims.has(id))])]
    .map(claimId => ({ claimId, quote: claims.get(claimId)!.quote }));
  const quotes = sourceFacts.map(fact => fact.quote);
  const signal: Dimension = drafting && !matchIds.length && input.draftProfile
    ? { met: true, detail: 'The opportunity uses supplied prospect context. QA checks the connection.' }
    : !matchIds.length ? { met: false, detail: 'No observable source signal was cited.' }
    : cited.length !== matchIds.length ? { met: false, detail: 'A cited signal is not an eligible source claim.' }
    : !drafting && !linkedFacts.length ? { met: false, detail: 'The cited signal is not stated as a source fact.' }
    : { met: true, detail: `Cited source signal: ${quotes[0]}` };

  const hypotheses = [analysis.opportunity, analysis.serviceFit, analysis.recommendedApproach, ...analysis.inferences.map(i => i.statement)]
    .filter((value): value is string => !!value?.trim());
  const unsupportedAssertions = unsupportedNeedAssertions([analysis.opportunity, analysis.serviceFit, analysis.recommendedApproach, analysis.contactTiming?.reason], quotes);
  const signalTokens = tokens(cited.map(id => claims.get(id)!.quote).join(' '));
  const sharesSignal = [...tokens(analysis.opportunity ?? '')].some(token => signalTokens.has(token));
  const opportunity: Dimension = !analysis.opportunity?.trim() ? { met: false, detail: 'No opportunity hypothesis was stated.' }
    : unsupportedAssertions.length ? { met: false, detail: `The hypothesis asserts an unsourced need: ${unsupportedAssertions.join(', ')}.` }
    : !drafting && !sharesSignal ? { met: false, detail: 'The opportunity is generic; it is not derived from the cited signal.' }
    : { met: true, detail: analysis.opportunity.trim() };

  const commercial = hasCommercialOutreachContext([...(input.contextClaims ?? claims.values()), ...(input.draftProfile ? [{ quote: input.draftProfile }] : [])], cited.map(id => claims.get(id)!));
  const service: Dimension = !analysis.serviceVersionId || !input.approvedServiceIds.has(analysis.serviceVersionId)
    ? { met: false, detail: 'No campaign-approved service was matched.' }
    : !analysis.serviceFit?.trim() ? { met: false, detail: 'The service connection was not explained.' }
    : !commercial ? { met: false, detail: 'The cited signal concerns a public function, not a commercial engagement.' }
    : { met: true, detail: analysis.serviceFit.trim() };

  const timing: Dimension = drafting ? { met: true, detail: 'An ongoing activity can support a conversation.' }
    : assessOpportunityTiming(analysis.contactTiming, claims, input.now)
    ? { met: true, detail: analysis.contactTiming!.reason.trim() }
    : { met: false, detail: 'No cited launch, upcoming event, active initiative or recent change supports contacting now.' };

  const dimensions = { signal, opportunity, service, timing };
  const decision = Object.values(dimensions).every(d => d.met) ? 'RELEVANT_OPPORTUNITY' : 'NO_RELEVANT_OPPORTUNITY';
  return { decision, dimensions, sourceFacts, hypotheses, unsupportedAssertions };
}

export function describeOpportunityGap(assessment: OpportunityAssessment) {
  return (Object.entries(assessment.dimensions) as Array<[string, Dimension]>)
    .filter(([, d]) => !d.met).map(([name, d]) => `${name}: ${d.detail}`).join(' ');
}

/**
 * Sender identity comes only from explicit configuration: the campaign mailbox display name,
 * the workspace sender legal name, or the approved business profile company name. A workspace's own
 * display name (often a test or sandbox label) is never used unless it is the configured legal name.
 */
export function resolveDraftSender(identity: {
  mailboxName?: string | null; legalName?: string | null; approvedCompany?: string | null; workspaceName?: string | null;
}) {
  const workspace = identity.workspaceName?.trim().toLowerCase() ?? '';
  const legal = identity.legalName?.trim() ?? '';
  const usable = (value?: string | null) => {
    const text = value?.trim() ?? '';
    if (!text || text.includes('@')) return '';
    return text.toLowerCase() === workspace && text.toLowerCase() !== legal.toLowerCase() ? '' : text;
  };
  const company = legal || usable(identity.approvedCompany);
  return { company, sender: usable(identity.mailboxName) || company };
}

/** Names in the draft that are not an authorized sender identity (e.g. the workspace display name). */
export function unauthorizedSenderReferences(text: string, identity: { authorized: Array<string | null | undefined>; workspaceName?: string | null }) {
  const workspace = identity.workspaceName?.trim();
  if (!workspace || workspace.length < 3) return [];
  const authorized = identity.authorized.map(value => normalize(value ?? '')).filter(Boolean);
  if (authorized.includes(normalize(workspace))) return [];
  const escaped = workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`(?:^|[^\p{L}\p{N}])${escaped}(?:$|[^\p{L}\p{N}])`, 'iu').test(text) ? [workspace] : [];
}

/**
 * An organization whose cited sources describe a public, regulatory or standards function is not a
 * sales prospect for routine updates to that function. Only an explicit external engagement (a request
 * for proposals, partners or sponsors) counts as an opportunity there.
 */
const PUBLIC_FUNCTION = [
  /\b(?:role|function|mission|work)\b.{0,45}\b(?:is|as|provides?)\b.{0,20}\b(?:a public service|a public function|in the public interest)\b/i,
  /\b(?:is|as) (?:a |an )?(?:public service|public function|regulatory (?:body|authority)|standards body|government (?:agency|department))\b/i,
  /\b(?:on behalf of|for) the (?:global )?internet community\b/i,
];
export function hasCommercialOutreachContext(
  claims: readonly { quote: string }[],
  citedSignals: readonly { quote: string }[],
) {
  const publicFunction = claims.some(({ quote }) => PUBLIC_FUNCTION.some(pattern => pattern.test(quote)));
  if (!publicFunction) return true;
  // A change to a public function itself establishes no outreach opportunity.
  return citedSignals.some(({ quote }) =>
    /\b(?:seeking|inviting|request for proposals|rfp|procurement|tender|partner(?:ing)? with|sponsor(?:s|ship)?(?: opportunities)?)\b/i.test(quote) &&
    /\b(?:seeking|inviting|request for|rfp|procurement|tender|opportunit(?:y|ies)|apply|submit)\b/i.test(quote));
}
