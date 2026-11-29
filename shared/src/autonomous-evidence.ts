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

export function assessPreparationEvidence(claim: {
  status: string;
  confidence: number;
  quote: string;
  evidence: { sourceType: string; url: string; content: string };
}, companyWebsite?: string | null) {
  if (claim.status === 'REJECTED') return 'UNSUPPORTED';
  if (claim.status === 'SUPPORTED') return 'VERIFIED_FACT';
  if (claim.status !== 'NEEDS_REVIEW' || claim.confidence < 0.8 || claim.evidence.sourceType !== 'WEBSITE') return 'UNCERTAIN';
  const quote = normalize(claim.quote);
  if (isCompanySource(claim.evidence.url, companyWebsite) && quote.length >= 16 &&
    normalize(claim.evidence.content).includes(quote)) return 'STRONGLY_SUPPORTED_OBSERVATION';
  return 'UNCERTAIN';
}

export function uncoveredDraftText(text: string, reviewed: string[]) {
  const normalizeText = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const covered = reviewed.map(normalizeText).filter(Boolean);
  const paragraphs = text.split(/\n+/).map(normalizeText).filter(Boolean);
  return paragraphs.filter(paragraph => {
    let remaining = paragraph;
    while (remaining) {
      const match = covered.filter(segment => remaining.startsWith(segment))
        .sort((a, b) => b.length - a.length)[0];
      if (!match) return true;
      remaining = remaining.slice(match.length).trimStart();
    }
    return false;
  });
}

export function sourceFailureCode(code?: string, status?: number) {
  if (code === 'ROBOTS_MALFORMED') return 'INVALID_ROBOTS_RESPONSE';
  if (code === 'ROBOTS_DISALLOWED' || status === 401 || status === 403) return 'SOURCE_RESTRICTED';
  return 'SOURCE_UNAVAILABLE';
}

export function hasApprovedScope(service: { description: string; deliverables: string[] }) {
  const fields = [service.description, ...service.deliverables];
  return !!service.description.trim() && !fields.some(text =>
    /(?:^|\n)\s*draft\s*[:–—-]|\b(?:test draft|unapproved|not approved|scope (?:is )?(?:pending|unconfirmed)|confirm (?:exact )?scope|confirm deliverables)\b/i.test(text));
}

export function assessOpportunityTiming(
  timing: { signal: string; reason: string; claimIds: string[] } | null | undefined,
  claims: ReadonlyMap<string, { quote: string }>,
  now = Date.now(),
) {
  if (!timing?.reason.trim() || !timing.claimIds.length || !timing.claimIds.every(id => claims.has(id))) return false;
  const patterns: Record<string, RegExp> = {
    LAUNCH: /\b(?:launch(?:ed|ing)?|new(?:ly)?|release[ds]?|introduc(?:ing|ed)|now (?:has|offers|supports|available))\b/i,
    UPCOMING_EVENT: /\b(?:upcoming|registration|register|tickets|save the date|20[2-9][0-9])\b/i,
    ACTIVE_INITIATIVE: /\b(?:pilot|initiative|campaign|launched|launching|new series|partnership|expansion)\b/i,
    RECENT_CHANGE: /\b(?:new|recently|announced|announcing|expanded|expanding|launched|launching|now (?:has|offers|supports|available))\b/i,
  };
  const pattern = patterns[timing.signal];
  if (!pattern) return false;
  return timing.claimIds.some(id => {
    const quote = claims.get(id)!.quote;
    const dateTexts = quote.match(/\b(?:20\d{2}-\d{2}-\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2},? 20\d{2})\b/gi) ?? [];
    const dates = dateTexts.map(value => Date.parse(value)).filter(Number.isFinite);
    if (timing.signal === 'UPCOMING_EVENT') {
      return pattern.test(quote) && (!dates.length || dates.some(date => date >= now - 86_400_000));
    }
    if (dates.length) return dates.some(date => date <= now && date >= now - 90 * 86_400_000);
    return pattern.test(quote);
  });
}

export function resolveDraftSender(identity: {
  mailboxName?: string | null; legalName?: string | null; approvedCompany?: string | null; workspaceName?: string | null;
}) {
  const configuredCompany = identity.approvedCompany?.trim();
  const company = identity.legalName?.trim() ||
    (configuredCompany && configuredCompany.toLowerCase() !== identity.workspaceName?.trim().toLowerCase() ? configuredCompany : '') || '';
  return { company, sender: identity.mailboxName?.trim() || company };
}

export function hasCommercialOutreachContext(
  claims: readonly { quote: string }[],
  citedSignals: readonly { quote: string }[],
) {
  const publicFunction = claims.some(({ quote }) =>
    /\b(?:role|function|mission)\b.{0,45}\b(?:is|as|provides?)\b.{0,20}\b(?:a public service|a public function)\b/i.test(quote));
  if (!publicFunction) return true;
  // A change to a public function itself establishes no outreach opportunity.
  return citedSignals.some(({ quote }) =>
    /\b(?:seeking|inviting|request for proposals|procurement|partner(?:ing)? with|sponsor(?:ship)? opportunities)\b/i.test(quote));
}
