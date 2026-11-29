/**
 * Open-web prospect research, the way a person researches in a chat: the model searches the web, reads the
 * prospect's site, news, events and public social profiles, and reports findings with a verbatim quote and
 * the URL it came from. Runs on API keys (Claude or OpenAI hosted web search) or on the selected Claude /
 * Codex subscription (its own web tools) through the same prompt and output schema.
 *
 * Nothing the model reports is trusted as is. A finding is kept only when its quote is found verbatim in:
 *   1. the page itself, fetched by the platform's own fetcher (robots.txt respected), or
 *   2. text the provider's web tools returned for that same URL (search result excerpts / fetched page text),
 * and the finding, its URL or its page names the prospect. Kept findings are stored as research evidence and
 * claims, so drafting, fact-checking and every opportunity gate work on them unchanged.
 */
import { db, Prisma } from '../core/db.js';
import { sha256 } from '../core/crypto.js';
import { AppError } from '../core/errors.js';
import { logger } from '../core/logger.js';
import { adapters } from '../core/container.js';
import { wrapUntrusted } from '../../../integrations/src/ai/guard.js';
import { isRestrictedResearchHost } from '../../../integrations/src/research/fetcher.js';
import { isCompanySource } from '../../../shared/src/autonomous-evidence.js';
import type { WebResearch } from '../../../shared/src/ai-schemas.js';
import { runAi, type AiRunResult } from './ai.js';

export const WEB_AGENT_DEPTH = 'WEB_AGENT';
const MAX_PAGE_CHECKS = 8;

type Source = { url: string; title?: string | null; text?: string | null };
type Finding = WebResearch['findings'][number];
export type FindingDecision =
  | { keep: true; verification: 'PAGE' | 'PROVIDER_EXCERPT'; url: string; title: string | null; content: string; httpStatus?: number }
  | { keep: false; reason: string };

const norm = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

export function sameSource(a: string, b: string) {
  try {
    const key = (value: string) => { const u = new URL(value); return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`.toLowerCase(); };
    return key(a) === key(b);
  } catch { return false; }
}

/** Names that identify the prospect: company name, domain root, person's full name. */
export function prospectIdentifiers(p: { companyName?: string | null; website?: string | null; email?: string | null; firstName?: string | null; lastName?: string | null }) {
  const ids = new Set<string>();
  const company = norm(p.companyName ?? '').replace(/\b(inc|llc|ltd|limited|gmbh|pvt|private|co|corp|corporation|plc)\.?$/i, '').trim();
  if (company.length >= 3) ids.add(company);
  for (const raw of [p.website, p.email?.split('@')[1]]) {
    if (!raw) continue;
    try {
      const host = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`).hostname.replace(/^www\./, '');
      const root = host.split('.').slice(0, -1).join('.') || host;
      if (root.length >= 3 && !/^(gmail|yahoo|outlook|hotmail|icloud|proton|aol)$/.test(root)) { ids.add(host); ids.add(root); }
    } catch { /* ignore */ }
  }
  const person = norm([p.firstName, p.lastName].filter(Boolean).join(' '));
  if (person.includes(' ')) ids.add(person);
  return [...ids];
}

export function mentionsProspect(identifiers: string[], ...texts: Array<string | null | undefined>) {
  const haystack = norm(texts.filter(Boolean).join(' ')).replace(/[-_]/g, ' ');
  const compact = haystack.replace(/\s+/g, '');
  return identifiers.some(id => haystack.includes(id.replace(/[-_]/g, ' ')) || compact.includes(id.replace(/[\s._-]+/g, '')));
}

/**
 * Decide whether one model finding is grounded. `fetchPage` is the platform fetcher (robots.txt respected);
 * restricted social hosts are never fetched and can only be grounded by provider-returned text.
 */
export async function groundFinding(
  finding: Finding, sources: Source[], identifiers: string[],
  fetchPage: (url: string) => Promise<{ url: string; title: string | null; text: string; status: number } | null>,
): Promise<FindingDecision> {
  let url: URL;
  try { url = new URL(finding.url); } catch { return { keep: false, reason: 'invalid URL' }; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { keep: false, reason: 'unsupported URL' };
  const quote = norm(finding.quote);
  if (quote.length < 16 || quote.length > 600) return { keep: false, reason: 'quote too short or too long to verify' };
  url.hash = '';
  if (!isRestrictedResearchHost(url.hostname)) {
    const page = await fetchPage(url.href).catch(() => null);
    if (page && page.status >= 200 && page.status < 300 && norm(page.text).includes(quote)) {
      // Only source material counts as identification; the model's own sentence does not.
      if (!mentionsProspect(identifiers, finding.quote, page.url, page.title, page.text.slice(0, 4000))) return { keep: false, reason: 'page is not about this prospect' };
      return { keep: true, verification: 'PAGE', url: page.url, title: page.title ?? finding.sourceTitle, content: page.text.slice(0, 30_000), httpStatus: page.status };
    }
  }
  const excerpts = sources.filter(source => source.text && sameSource(source.url, url.href)).map(source => source.text!);
  const excerpt = excerpts.find(text => norm(text).includes(quote));
  if (excerpt) {
    if (!mentionsProspect(identifiers, finding.quote, url.href, excerpt.slice(0, 4000))) return { keep: false, reason: 'source is not about this prospect' };
    return { keep: true, verification: 'PROVIDER_EXCERPT', url: url.href, title: finding.sourceTitle, content: excerpt.slice(0, 30_000) };
  }
  return { keep: false, reason: 'quote not found on the page or in the search results' };
}

/** Provider-supplied page metadata can establish a title, even when the page body is unavailable. */
export function firstPartyContentTitle(finding: Finding, sources: Source[], companyWebsite?: string | null) {
  if (!['content', 'interview'].includes(finding.category) || !isCompanySource(finding.url, companyWebsite)) return null;
  const source = sources.find(item => sameSource(item.url, finding.url) && item.title &&
    isCompanySource(item.url, companyWebsite) && item.title.trim().length >= 16);
  return source?.title ? { url: source.url, title: source.title.trim().slice(0, 500) } : null;
}

function prospectBlock(lead: Prisma.LeadGetPayload<{ include: { company: true } }>) {
  const links = new Set<string>();
  for (const value of [lead.linkedinUrl, lead.company?.linkedinUrl, lead.website, lead.company?.website,
    ...Object.values((lead.customFields ?? {}) as Record<string, unknown>), ...Object.values((lead.company?.customFields ?? {}) as Record<string, unknown>)]) {
    if (typeof value === 'string' && /^https?:\/\/\S+$/i.test(value.trim())) links.add(value.trim());
  }
  return JSON.stringify({
    person: [lead.firstName, lead.lastName].filter(Boolean).join(' ') || null, title: lead.title, email_domain: lead.email.split('@')[1] ?? null,
    company: lead.company?.name ?? null, website: lead.company?.website ?? lead.website ?? null, industry: lead.company?.industry ?? null,
    location: [lead.city, lead.country ?? lead.company?.country].filter(Boolean).join(', ') || null, known_links: [...links].slice(0, 10),
  });
}

export async function webResearchLead(workspaceId: string, leadId: string, opts: {
  campaignId?: string | null; autonomous?: boolean; drafting?: boolean; maxLeadCostUsd?: number | null; maxSearches?: number;
} = {}) {
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId }, include: { company: true } });
  if (!lead) return null;
  const { getConfig } = await import('./ai-studio.js');
  const rules = (await getConfig(workspaceId, 'RESEARCH')).data;
  if (!rules.permittedSources.webSearch) return { skipped: 'Web search is turned off in the research policy.' } as const;
  const identifiers = prospectIdentifiers({ companyName: lead.company?.name, website: lead.company?.website ?? lead.website, email: lead.email, firstName: lead.firstName, lastName: lead.lastName });
  if (!identifiers.length) return { skipped: 'Not enough identifying details (company, website or full name) to research this prospect.' } as const;
  const maxSearches = Math.max(2, Math.min(15, opts.maxSearches ?? Math.max(rules.maxSearchesPerProspect, 6)));
  const focus = [
    rules.companyTopics.length ? `Company topics: ${rules.companyTopics.join('; ')}` : '',
    rules.personTopics.length ? `Person topics: ${rules.personTopics.join('; ')}` : '',
    `Signals that matter: ${rules.signals.join('; ')}`,
    `Prefer activity from the last ${rules.recentSignalDays} days.`,
    rules.mustNotInfer.length ? `Never infer: ${rules.mustNotInfer.join(', ')}` : '',
  ].filter(Boolean).join('\n');

  const report = await db().researchReport.create({ data: { workspaceId, leadId, companyId: lead.companyId, researchDepth: WEB_AGENT_DEPTH, status: 'RUNNING' } });
  let result: AiRunResult<WebResearch>;
  try {
    result = await runAi<WebResearch>(workspaceId, 'WEB_RESEARCH', {
      prospect: wrapUntrusted('prospect', prospectBlock(lead), 3000), focus, maxSearches: String(maxSearches),
    }, { webResearch: { maxSearches }, entity: { type: 'research_report', id: report.id }, attribution: { leadId, campaignId: opts.campaignId ?? null },
      maxLeadCostUsd: opts.maxLeadCostUsd, autonomous: opts.autonomous });
  } catch (error) {
    await db().researchReport.update({ where: { id: report.id }, data: { status: 'FAILED', completedAt: new Date(), error: `${(error as AppError).code ?? 'ERROR'}: ${(error as Error).message}`.slice(0, 1000) } });
    throw error;
  }

  const sources = result.web?.sources ?? [];
  const pages = new Map<string, Awaited<ReturnType<Parameters<typeof groundFinding>[3]>>>();
  let pageChecks = 0;
  const fetchPage = async (url: string) => {
    if (pages.has(url)) return pages.get(url)!;
    if (pageChecks >= MAX_PAGE_CHECKS) return null;
    pageChecks++;
    const page = await adapters().fetcher.fetchPage(url).then(p => ({ url: p.url, title: p.title ?? null, text: p.text, status: p.status })).catch(() => null);
    pages.set(url, page);
    return page;
  };
  const kept: Array<{ claimId: string; evidenceId: string; verification: string; url: string }> = [];
  const dropped: Array<{ url: string; reason: string }> = [];
  const evidenceBySource = new Map<string, string>();
  for (const finding of result.data.findings) {
    const decision = await groundFinding(finding, sources, identifiers, fetchPage);
    if (!decision.keep) { dropped.push({ url: finding.url.slice(0, 300), reason: decision.reason }); continue; }
    // A search provider can return distinct text excerpts for the same URL.
    const contentHash = sha256(decision.content);
    const sourceKey = `${decision.url}:${contentHash}`;
    let evidenceId = evidenceBySource.get(sourceKey);
    if (!evidenceId) {
      const publishedAt = finding.publishedAt && Number.isFinite(Date.parse(finding.publishedAt)) && Date.parse(finding.publishedAt) <= Date.now() ? new Date(finding.publishedAt) : undefined;
      const evidence = await db().researchEvidence.create({ data: {
        workspaceId, reportId: report.id, url: decision.url, title: decision.title?.slice(0, 500) ?? null,
        sourceType: isCompanySource(decision.url, lead.company?.website ?? lead.website) ? 'WEBSITE' : 'SEARCH_RESULT',
        content: decision.content, contentHash, httpStatus: decision.verification === 'PAGE' ? decision.httpStatus ?? 200 : null, publishedAt,
      } });
      evidenceId = evidence.id;
      evidenceBySource.set(sourceKey, evidenceId);
    }
    const claim = await db().researchClaim.create({ data: {
      workspaceId, reportId: report.id, evidenceId, category: finding.category, text: finding.text.slice(0, 1000), quote: finding.quote.slice(0, 1000),
      confidence: decision.verification === 'PAGE' ? 0.9 : 0.85, status: 'NEEDS_REVIEW',
    } });
    kept.push({ claimId: claim.id, evidenceId, verification: decision.verification, url: decision.url });
  }
  if (!kept.length && opts.drafting) {
    const used = new Set<string>();
    for (const finding of result.data.findings) {
      const metadata = firstPartyContentTitle(finding, sources, lead.company?.website ?? lead.website);
      if (!metadata || used.has(metadata.url)) continue;
      used.add(metadata.url);
      const evidence = await db().researchEvidence.create({ data: {
        workspaceId, reportId: report.id, url: metadata.url, title: metadata.title, sourceType: 'WEBSITE',
        content: metadata.title, contentHash: sha256(metadata.title),
      } });
      const claim = await db().researchClaim.create({ data: {
        workspaceId, reportId: report.id, evidenceId: evidence.id, category: 'content',
        text: `Public page title: ${metadata.title}`, quote: metadata.title, confidence: 0.65, status: 'NEEDS_REVIEW',
      } });
      kept.push({ claimId: claim.id, evidenceId: evidence.id, verification: 'PROVIDER_TITLE', url: metadata.url });
      if (used.size >= 3) break;
    }
  }
  const verifiedEvidenceIds = [...new Set(kept.filter(k => k.verification !== 'PROVIDER_TITLE').map(k => k.evidenceId))];
  await db().researchReport.update({ where: { id: report.id }, data: {
    status: 'COMPLETED', completedAt: new Date(), summary: result.data.summary.slice(0, 4000), searchCount: result.web?.searches ?? 0, pageCount: pageChecks,
    coverage: {
      researchOutcome: kept.length ? null : 'INSUFFICIENT_CONTEXT',
      webAgent: { ...(opts.drafting ? { draftCollectionVersion: 1 } : {}), provider: result.provider, model: result.model, searches: result.web?.searches ?? 0, findings: result.data.findings.length,
        kept: kept.length, dropped, verifiedEvidenceIds, socialProfiles: result.data.socialProfiles, unknowns: result.data.unknowns },
    } as Prisma.InputJsonValue,
  } });
  logger.info({ workspaceId, leadId, reportId: report.id, findings: result.data.findings.length, kept: kept.length, searches: result.web?.searches ?? 0 }, 'web research completed');
  return { reportId: report.id, claims: kept.length, dropped: dropped.length, searches: result.web?.searches ?? 0 } as const;
}

/** Evidence IDs that web research verified against a page or provider-returned text, for the given reports. */
export async function webVerifiedEvidenceIds(workspaceId: string, reportIds: string[]) {
  if (!reportIds.length) return new Set<string>();
  const reports = await db().researchReport.findMany({ where: { workspaceId, id: { in: reportIds }, researchDepth: WEB_AGENT_DEPTH }, select: { coverage: true } });
  return new Set(reports.flatMap(r => ((r.coverage as { webAgent?: { verifiedEvidenceIds?: unknown } } | null)?.webAgent?.verifiedEvidenceIds as string[] | undefined) ?? []).filter(id => typeof id === 'string'));
}
