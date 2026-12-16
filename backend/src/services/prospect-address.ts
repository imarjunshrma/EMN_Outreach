import { db } from '../core/db.js';
import { adapters } from '../core/container.js';
import { sha256 } from '../core/crypto.js';
import { acquireLock } from '../core/redis.js';
import { logger } from '../core/logger.js';
import { enqueue, QUEUES } from '../core/queues.js';
import { isRestrictedResearchHost } from '../../../integrations/src/research/fetcher.js';
import { canContact, isSuppressed } from './compliance.js';
import { getConfig } from './ai-studio.js';
import { getSecret, recordUsage } from './integrations.js';
import { readSettings } from './workspace.js';
import { insufficientIdentityMayPass } from './prospect-address-policy.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const recipientInclude = { company: { select: { workspaceId: true, name: true, domain: true, website: true, updatedAt: true } } } as const;

async function loadRecipient(workspaceId: string, id: string) {
  return db().lead.findUnique({ where: { workspaceId_id: { workspaceId, id } }, include: recipientInclude });
}
type Recipient = NonNullable<Awaited<ReturnType<typeof loadRecipient>>>;
type Source = { url: string; quote: string; fetchedAt: string };
const normalize = (value: string) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function prospectAddressFingerprint(lead: Recipient) {
  const company = lead.company?.workspaceId === lead.workspaceId ? lead.company : null;
  return sha256(JSON.stringify([lead.emailNormalized, lead.firstName, lead.lastName, lead.title, lead.linkedinUrl,
    lead.website, company?.name, company?.domain, company?.website]));
}

function publicUrl(raw: string) {
  try {
    const url = new URL(raw);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !isRestrictedResearchHost(url.hostname) ? url : null;
  } catch { return null; }
}
const host = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, '');

/** Only an explicit name/address contact entry can establish ownership. Shared mentions are insufficient. */
export function assessAddress(
  firstName: string | null, lastName: string | null, email: string, sources: Source[],
) {
  if (!firstName?.trim() || !lastName?.trim()) return { status: 'NEEDS_REVIEW' as const, confidence: 0, reason: 'A full prospect name is required.', evidence: [] };
  const name = normalize(`${firstName} ${lastName}`);
  const matches: Source[] = [];
  const conflicts: Source[] = [];
  for (const source of sources) {
    for (const line of source.quote.split(/\r?\n/)) {
      const entry = line.trim().match(/^([\p{L}\p{M}][\p{L}\p{M}.'’ -]{1,99}?)\s*(?:[–—|:]\s*(?:email\s*:\s*)?|\s+email\s*:\s*)([^\s<>]+)\s*$/iu);
      if (!entry || normalize(entry[2]) !== normalize(email)) continue;
      const evidence = { ...source, quote: line.trim() };
      if (normalize(entry[1]) === name) matches.push(evidence);
      else if (normalize(entry[1]).split(' ').length >= 2 && !/\b(?:general|inquiries|support|office|sales|media|team|contact|editorial|service|press)\b/i.test(entry[1])) conflicts.push(evidence);
    }
  }
  if (matches.length && conflicts.length) return { status: 'NEEDS_REVIEW' as const, confidence: 0, reason: 'Public contact listings disagree about this address.', evidence: [...matches, ...conflicts].slice(0, 8) };
  if (matches.length) return { status: 'VERIFIED' as const, confidence: 95, reason: 'An official contact listing explicitly associates the exact address with the full name.', evidence: matches.slice(0, 8) };
  if (conflicts.length) return { status: 'MISMATCH' as const, confidence: 90, reason: 'An official contact listing assigns the exact address to a different name.', evidence: conflicts.slice(0, 8) };
  return { status: 'INSUFFICIENT_EVIDENCE' as const, confidence: 0, reason: 'No exact-address ownership listing was found; identity evidence is insufficient.', evidence: [] };
}

export async function prospectAddressStatus(workspaceId: string, leadId: string) {
  const lead = await loadRecipient(workspaceId, leadId);
  if (!lead) return null;
  return { lead, assessment: await currentAssessment(lead) };
}

async function currentAssessment(lead: Recipient) {
  const assessment = await db().prospectAddressAssessment.findFirst({
    where: { workspaceId: lead.workspaceId, leadId: lead.id, email: lead.emailNormalized }, orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
  });
  const current = assessment?.fingerprint === prospectAddressFingerprint(lead) && assessment.expiresAt > new Date();
  return current ? assessment : null;
}

export async function canContactCampaign(
  workspaceId: string, lead: Parameters<typeof canContact>[1], opts: Parameters<typeof canContact>[2],
): Promise<Awaited<ReturnType<typeof canContact>> & {
  identity?: { assessmentId: string; leadUpdatedAt: Date; companyUpdatedAt: Date | null };
}> {
  const current = lead.id ? await loadRecipient(workspaceId, lead.id) : null;
  if (!current || current.emailNormalized !== lead.emailNormalized) {
    return { allowed: false, reasons: ['Prospect address changed before identity verification.'] };
  }
  const eligibility = await canContact(workspaceId, current, opts);
  if (!eligibility.allowed) return eligibility;
  const workspaceSettings = readSettings((await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } })).settings);
  if (!workspaceSettings.prospectAddressIdentityRequired) return eligibility;
  const assessment = await currentAssessment(current);
  const verificationSettings = assessment?.status === 'INSUFFICIENT_EVIDENCE'
    ? readSettings((await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } })).settings)
    : null;
  const freshValid = insufficientIdentityMayPass({ firstName: current.firstName, lastName: current.lastName,
    status: current.emailVerificationStatus, verifiedAt: current.emailVerifiedAt,
    freshnessDays: verificationSettings?.verificationFreshnessDays ?? 0 });
  if (assessment?.status === 'VERIFIED' || (assessment?.status === 'INSUFFICIENT_EVIDENCE'
    && !!current.firstName?.trim() && !!current.lastName?.trim()
    && freshValid)) return { ...eligibility, identity: {
    assessmentId: assessment.id, leadUpdatedAt: current.updatedAt, companyUpdatedAt: current.company?.updatedAt ?? null,
  } };
  if (assessment?.status === 'MISMATCH') return { allowed: false, reasons: ['Prospect identity mismatch: ' + assessment.reason] };
  if (!assessment) {
    const fingerprintKey = prospectAddressFingerprint(current);
    try {
      await enqueue(QUEUES.research, 'prospect.address', { workspaceId, leadId: current.id, fingerprint: fingerprintKey },
        { jobId: `prospect-address-${workspaceId}-${current.id}-${fingerprintKey}-${Math.floor(Date.now() / HOUR)}`, attempts: 2 });
    } catch {
      logger.warn({ workspaceId, leadId: current.id }, 'Could not queue campaign address research');
    }
  }
  return { allowed: false, reasons: ['Prospect identity needs review: ' + (assessment?.reason ?? 'Automated address research is pending.')],
    retryAt: assessment?.expiresAt ?? new Date(Date.now() + HOUR) };
}

export async function researchProspectAddress(workspaceId: string, leadId: string, expectedFingerprint: string) {
  const release = await acquireLock(`prospect-address:${workspaceId}:${leadId}`, 300_000);
  if (!release) return;
  try { await collectAddressEvidence(workspaceId, leadId, expectedFingerprint); }
  finally { await release(); }
}

async function collectAddressEvidence(workspaceId: string, leadId: string, expectedFingerprint: string) {
  const entry = await prospectAddressStatus(workspaceId, leadId);
  if (!entry || entry.assessment || prospectAddressFingerprint(entry.lead) !== expectedFingerprint) return;
  const { lead } = entry;
  if ((await isSuppressed(workspaceId, lead.emailNormalized)).suppressed) return;
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(ws.settings);
  const rules = (await getConfig(workspaceId, 'RESEARCH')).data;
  const company = lead.company?.workspaceId === workspaceId ? lead.company : null;
  const sites = [lead.website, company?.website, company?.domain && `https://${company.domain}`]
    .flatMap(value => { const url = value && publicUrl(value); return url ? [url] : []; });
  const exclusions = Object.values(rules.importedRules ?? {}).flatMap(rule => rule.excludedSources)
    .map(value => value.trim().toLowerCase()).filter(Boolean);
  const trusted = (url: URL) => !exclusions.some(value => url.href.toLowerCase().includes(value))
    && sites.some(site => host(site) === host(url));
  const candidates = new Set(rules.permittedSources.companyWebsite ? sites.filter(trusted).map(site => site.href) : []);
  const sources: Source[] = [];
  const completeName = !!lead.firstName?.trim() && !!lead.lastName?.trim();
  if (completeName && rules.permittedSources.companyWebsite && candidates.size) {
    const previouslyFound = await db().researchEvidence.findMany({
      where: { workspaceId, sourceType: { in: ['WEBSITE', 'SEARCH_RESULT'] }, httpStatus: 200,
        fetchedAt: { gte: new Date(Date.now() - 30 * DAY) },
        report: { workspaceId, leadId, status: 'COMPLETED' } },
      orderBy: { fetchedAt: 'desc' }, take: 5, select: { url: true },
    });
    for (const source of previouslyFound) {
      const url = publicUrl(source.url);
      if (url && trusted(url)) candidates.add(url.href);
    }
  }
  let searchCount = 0;
  if (completeName && rules.permittedSources.companyWebsite && rules.permittedSources.webSearch && settings.searchProvider !== 'none' && rules.maxSearchQueriesPerRun > 0 && rules.maxSearchesPerProspect > 0 && sites.length) {
    const [secret, used, researchUsed] = await Promise.all([
      getSecret(workspaceId, settings.searchProvider),
      db().prospectAddressAssessment.aggregate({ where: { workspaceId, leadId }, _sum: { searchCount: true } }),
      db().researchReport.aggregate({ where: { workspaceId, leadId }, _sum: { searchCount: true } }),
    ]);
    if (secret && (used._sum.searchCount ?? 0) + (researchUsed._sum.searchCount ?? 0) < rules.maxSearchesPerProspect) {
      try {
        searchCount++;
        const hits = await adapters().search[settings.searchProvider].search(secret.secret, JSON.stringify(lead.emailNormalized), 5);
        await recordUsage(workspaceId, settings.searchProvider, 'web_search', 1, { leadId, purpose: 'prospect_address' });
        for (const hit of hits) {
          const url = publicUrl(hit.url);
          if (url && trusted(url)) candidates.add(url.href);
        }
      } catch {
        logger.warn({ workspaceId, leadId }, 'Prospect address search unavailable');
      }
    }
  }
  const pageBudget = Math.min(rules.maxPagesPerRun, 5);
  let attempted = 0;
  for (const url of candidates) {
    if (!completeName || !rules.permittedSources.companyWebsite || attempted >= pageBudget) break;
    attempted++;
    try {
      const page = await adapters().fetcher.fetchPage(url);
      const finalUrl = publicUrl(page.url);
      if (page.status < 200 || page.status >= 300 || !finalUrl || finalUrl.protocol !== 'https:' || !trusted(finalUrl)) continue;
      sources.push({ url: finalUrl.href, quote: page.text, fetchedAt: new Date().toISOString() });
      for (const link of page.links) {
        if (candidates.size >= 12) break;
        const target = publicUrl(link);
        if (target && trusted(target) && /\/(?:contact|about|team|staff|people)(?:[-/]|$)/i.test(target.pathname)) candidates.add(target.href);
      }
    } catch {
      logger.warn({ workspaceId, leadId }, 'Prospect address source unavailable');
    }
  }
  const decision = assessAddress(lead.firstName, lead.lastName, lead.emailNormalized, sources);
  const current = await loadRecipient(workspaceId, leadId);
  if (!current || prospectAddressFingerprint(current) !== expectedFingerprint) return;
  await db().prospectAddressAssessment.create({
    data: { workspaceId, leadId, email: lead.emailNormalized, fingerprint: expectedFingerprint, searchCount, ...decision,
      expiresAt: new Date(Date.now() + (decision.status === 'NEEDS_REVIEW' ? DAY : 30 * DAY)) },
  });
  logger.info({ workspaceId, leadId, identityStatus: decision.status }, 'Campaign address research completed');
}
