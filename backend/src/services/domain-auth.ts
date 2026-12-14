import { z } from 'zod';
import { db, Prisma } from '../core/db.js';
import { adapters } from '../core/container.js';
import { AppError, NotFound } from '../core/errors.js';
import { audit, notifyWorkspace, publish, WORKER_ACTOR, type Actor } from '../core/audit.js';
import { enqueue, QUEUES } from '../core/queues.js';
import { logger } from '../core/logger.js';
import { ProviderError } from '../../../integrations/src/http.js';
import {
  checkDmarc, checkMx, checkSpf, normalizeHost, spfAuthorises, validateDkimRecord, verifyDkimRequirement,
  type DkimOutcome, type DomainIssue, type SpfResult,
} from '../../../integrations/src/research/dns.js';
import {
  AUTH_SUMMARY_VERSION, DOMAIN_AUTH_PROFILES, LEGACY_DKIM_PROVIDER, authProfile, googleManagesMailboxAuthentication, isGoogleConsumerDomain, mailboxProviderId, usesGoogleSmtp, providerLabel, type MailboxConnection,
} from '../../../shared/src/provider-registry.js';
import { AUTH_FRESH_MS, DMARC_SENDABLE, mailboxAuthenticationReason } from './deliverability.js';

// The single authority for domain authentication. It owns:
//   1. provider configuration  → DOMAIN_AUTH_PROFILES (shared/src/provider-registry.ts)
//   2. expected DNS records     → DomainDnsRequirement rows (per domain, per provider; admin, provider API or defaults)
//   3. observed DNS records     → the verification engine (integrations/src/research/dns.ts)
//   4. per-record results       → persisted on each requirement row and in DomainHealthCheck history
//   5. the domain verdict       → Domain.{spf,dkim,dmarc}Status + sendingHoldReason + authSummary
// Every gate (campaign enrollment, send time, warm-up, campaign validation, Mailbox Health, Domains page) reads the
// verdict persisted here through deliverability.mailboxAuthenticationReason() (per mailbox, per provider); nothing else
// evaluates DNS.

/** A record that is missing this soon after it was configured is reported as propagation pending, not missing. */
export const PROPAGATION_WINDOW_MS = 48 * 3600_000;

type Requirement = Prisma.DomainDnsRequirementGetPayload<object>;
type RequirementStatus = Requirement['status'];

export type AuthCode =
  | 'VERIFIED' | 'LEGACY_SELECTOR_VERIFIED' | 'PROVIDER_CONFIGURATION_MISSING' | 'DNS_RECORD_MISSING' | 'DNS_PROPAGATION_PENDING'
  | 'INVALID_DKIM_KEY' | 'DNS_RECORD_MISMATCH' | 'DNS_LOOKUP_FAILED' | 'VERIFICATION_PENDING';

const CODE_OF: Record<RequirementStatus, AuthCode> = {
  VERIFIED: 'VERIFIED', PENDING: 'VERIFICATION_PENDING', PROPAGATION_PENDING: 'DNS_PROPAGATION_PENDING', RECORD_MISSING: 'DNS_RECORD_MISSING',
  INVALID_RECORD: 'INVALID_DKIM_KEY', MISMATCH: 'DNS_RECORD_MISMATCH', LOOKUP_FAILED: 'DNS_LOOKUP_FAILED',
};
// Which failure to report first when several records fail: the one an administrator must fix, not the transient one.
const SEVERITY: RequirementStatus[] = ['INVALID_RECORD', 'MISMATCH', 'RECORD_MISSING', 'PROPAGATION_PENDING', 'LOOKUP_FAILED', 'PENDING'];
const STATUS_TEXT: Record<RequirementStatus, string> = {
  VERIFIED: 'verified', PENDING: 'not checked yet', PROPAGATION_PENDING: 'not visible in DNS yet (propagation pending)', RECORD_MISSING: 'record missing',
  INVALID_RECORD: 'invalid record', MISMATCH: 'does not match the provider configuration', LOOKUP_FAILED: 'DNS lookup failed',
};

/**
 * A requirement counts as satisfied when it is verified, or when only the latest lookup failed and it was verified
 * within the same freshness window every gate already enforces (a resolver outage is not evidence of a broken record).
 */
export function requirementPasses(r: Pick<Requirement, 'status' | 'verifiedAt'>, now: Date) {
  return r.status === 'VERIFIED' || (r.status === 'LOOKUP_FAILED' && !!r.verifiedAt && now.getTime() - r.verifiedAt.getTime() <= AUTH_FRESH_MS);
}

export interface ProviderVerdict { provider: string; label: string; ok: boolean; code: AuthCode; reason: string | null; mode: 'all_required' | 'any_of' | 'legacy' | 'none' }
export interface DkimVerdict { ok: boolean; code: AuthCode; reason: string | null; providers: ProviderVerdict[]; legacyOnly: boolean }

function worst(rows: Requirement[], now: Date) {
  const failing = rows.filter(r => !requirementPasses(r, now));
  return failing.sort((a, b) => SEVERITY.indexOf(a.status) - SEVERITY.indexOf(b.status))[0];
}

const DEFAULT_SELECTORS = new Set(DOMAIN_AUTH_PROFILES.flatMap(p => p.dkimDefaults.map(d => d.selector)));

/**
 * One provider's verdict on one domain: its own DKIM records and its own SPF mechanisms. Legacy selector guesses can
 * stand in only for providers that publish documented default selectors (Google, Microsoft), and only through a
 * selector that is that provider's default or belongs to no provider. Providers with per-domain selectors (Mailpool,
 * custom SMTP) must have explicit records; a legacy guess never authenticates them.
 */
export function providerVerdict(domain: string, providerId: string, requirements: Requirement[], now: Date): ProviderVerdict {
  const profile = authProfile(providerId);
  const label = providerLabel(providerId);
  const own = requirements.filter(r => r.provider === providerId);
  const dkim = own.filter(r => r.purpose === 'DKIM');
  const spfFailing = own.filter(r => r.purpose === 'SPF_INCLUDE' && r.required && !requirementPasses(r, now));
  const spfReason = spfFailing.length ? spfFailing.map(r => `${label} SPF ${r.expectedValue}: ${r.lastError ?? STATUS_TEXT[r.status]}`).join(' ') : null;
  const fail = (code: AuthCode, reason: string, mode: ProviderVerdict['mode']): ProviderVerdict => ({ provider: providerId, label, ok: false, code, reason, mode });
  let mode: ProviderVerdict['mode'];
  if (dkim.length) {
    const required = dkim.filter(r => r.required);
    mode = required.length ? 'all_required' : 'any_of';
    const ok = mode === 'all_required' ? required.every(r => requirementPasses(r, now)) : dkim.some(r => requirementPasses(r, now));
    if (!ok) {
      const w = worst(mode === 'all_required' ? required : dkim, now)!;
      return fail(CODE_OF[w.status], `${label} DKIM ${w.hostname}: ${w.lastError ?? STATUS_TEXT[w.status]}`, mode);
    }
  } else {
    const ownDefaults = new Set(profile?.dkimDefaults.map(d => d.selector) ?? []);
    const legacy = profile?.dkimDefaults.length
      ? requirements.filter(r => r.purpose === 'DKIM' && r.provider === LEGACY_DKIM_PROVIDER && (ownDefaults.has(r.matchKey) || !DEFAULT_SELECTORS.has(r.matchKey)))
      : [];
    if (!legacy.some(r => requirementPasses(r, now))) {
      return fail('PROVIDER_CONFIGURATION_MISSING', `${label} DKIM configuration missing for ${domain}. ${profile?.configurationHelp ?? 'Add the provider\'s DKIM record under Provider DNS records.'}`, 'none');
    }
    mode = 'legacy';
  }
  if (spfReason) return fail(CODE_OF[worst(spfFailing, now)!.status], spfReason, mode);
  return { provider: providerId, label, ok: true, code: mode === 'legacy' ? 'LEGACY_SELECTOR_VERIFIED' : 'VERIFIED', reason: null, mode };
}

/**
 * Aggregate verdict over the providers the domain's mailboxes send through (`null` = an SMTP mailbox whose provider
 * has not been selected). A domain without mailboxes is judged on its explicitly configured providers.
 */
export function evaluateDkim(domain: string, requirements: Requirement[], mailboxProviders: Array<string | null>, now: Date): DkimVerdict {
  const configured = [...new Set(requirements.filter(r => r.provider !== LEGACY_DKIM_PROVIDER).map(r => r.provider))];
  const relevant: Array<string | null> = mailboxProviders.length ? [...new Set(mailboxProviders)] : configured;
  if (!relevant.length) {
    const legacyPass = requirements.some(r => r.purpose === 'DKIM' && r.provider === LEGACY_DKIM_PROVIDER && requirementPasses(r, now));
    return legacyPass
      ? { ok: true, code: 'LEGACY_SELECTOR_VERIFIED', reason: null, providers: [], legacyOnly: true }
      : { ok: false, code: 'PROVIDER_CONFIGURATION_MISSING', reason: `DKIM provider configuration missing for ${domain}. Add the DKIM record name shown by your email provider under Domains → ${domain} → Provider DNS records.`, providers: [], legacyOnly: true };
  }
  const providers = relevant.map(id => id === null
    ? { provider: 'unidentified', label: 'SMTP mailbox', ok: false, mode: 'none' as const, code: 'PROVIDER_CONFIGURATION_MISSING' as const,
      reason: `An SMTP mailbox on ${domain} has no sending provider selected. Choose its provider (for example Mailpool) under Domains → ${domain} → Provider DNS records.` }
    : providerVerdict(domain, id, requirements, now));
  const failed = providers.filter(p => !p.ok);
  return { ok: !failed.length, code: failed[0]?.code ?? (providers.every(p => p.mode === 'legacy') ? 'LEGACY_SELECTOR_VERIFIED' : 'VERIFIED'), reason: failed.map(p => p.reason).join(' ') || null, providers, legacyOnly: false };
}

/** Domain-wide records shared by every provider: one valid SPF record and an enforcing DMARC policy. */
export function domainWideVerdict(input: { spfStatus: string; spfIssue: string | null; dmarcStatus: string; dmarcIssue: string | null }) {
  const reasons: string[] = [];
  if (input.spfStatus !== 'PASS') reasons.push(`SPF: ${input.spfIssue ?? `status ${input.spfStatus}`}`);
  // A published DMARC record with p=none (graded WARN) meets mailbox-provider sender requirements, and it is what this
  // app recommends to start with, so it is advice only. A missing, invalid or unknown DMARC result still holds sending.
  if (!DMARC_SENDABLE.has(input.dmarcStatus)) reasons.push(`DMARC: ${input.dmarcIssue ?? `status ${input.dmarcStatus}`}`);
  return { ok: !reasons.length, reason: reasons.join(' ') || null };
}

const statusFromDkim = (outcome: DkimOutcome, configuredAt: Date, now: Date): RequirementStatus =>
  outcome === 'MISSING' ? (now.getTime() - configuredAt.getTime() < PROPAGATION_WINDOW_MS ? 'PROPAGATION_PENDING' : 'RECORD_MISSING') : outcome;

function spfRequirementResult(r: Requirement, spf: SpfResult, now: Date): { status: RequirementStatus; observed: string | null; error: string | null } {
  const mechanism = r.expectedValue ?? r.matchKey;
  const fresh = now.getTime() - r.configuredAt.getTime() < PROPAGATION_WINDOW_MS;
  if (spf.status === 'UNKNOWN') return { status: 'LOOKUP_FAILED', observed: null, error: 'The SPF lookup failed.' };
  if (!spf.record) return { status: fresh ? 'PROPAGATION_PENDING' : 'RECORD_MISSING', observed: null, error: 'The domain has no SPF record.' };
  if (spf.mechanisms.length === 0 && spf.record.includes(' | ')) return { status: 'INVALID_RECORD', observed: spf.record, error: 'The domain publishes more than one SPF record; merge them into one.' };
  if (spfAuthorises(spf, mechanism)) return { status: 'VERIFIED', observed: spf.record, error: null };
  if (spf.lookupFailed) return { status: 'LOOKUP_FAILED', observed: spf.record, error: 'A nested SPF include could not be resolved.' };
  return { status: fresh ? 'PROPAGATION_PENDING' : 'MISMATCH', observed: spf.record,
    error: `The SPF record does not authorise ${mechanism}. Add it to the existing SPF record; never publish a second SPF record.` };
}

async function domainMailboxes(workspaceId: string, domain: { id: string; name: string }) {
  return db().emailAccount.findMany({ where: { workspaceId, OR: [{ domainId: domain.id }, { emailAddress: { endsWith: `@${domain.name}` } }] }, select: { id: true, emailAddress: true, provider: true, sendingProvider: true, connectionConfig: true }, orderBy: { emailAddress: 'asc' } });
}

type PriorSummary = { version?: number; spf?: { observedAt?: string | null }; dmarc?: { observedAt?: string | null } } | null;
/** A lookup failure may keep the previous result only while the last successful observation is within the freshness window. */
const freshObservation = (observedAt: string | null | undefined, now: Date) => !!observedAt && now.getTime() - Date.parse(observedAt) <= AUTH_FRESH_MS;

/** Checks every expected record of one domain and persists record results, history and the per-mailbox-provider verdict. */
export async function verifyDomain(workspaceId: string, domainId: string, now = new Date()) {
  const d = await db().domain.findFirst({ where: { id: domainId, workspaceId }, include: { dnsRequirements: true } });
  if (!d) return null;
  const resolver = adapters().dns;
  const [spf, dmarc, mx] = await Promise.all([checkSpf(d.name, resolver), checkDmarc(d.name, resolver), checkMx(d.name, resolver)]);
  const results: Array<{ id: string; provider: string; purpose: string; recordType: string; hostname: string; selector: string | null; required: boolean; source: string; status: RequirementStatus; observed: string | null; error: string | null }> = [];
  const updated: Requirement[] = [];
  for (const r of d.dnsRequirements) {
    const result = r.purpose === 'DKIM'
      ? await verifyDkimRequirement({ hostname: r.hostname, recordType: r.recordType, expectedValue: r.expectedValue }, resolver).then(c => ({ status: statusFromDkim(c.outcome, r.configuredAt, now), observed: c.observed, error: c.error }))
      : spfRequirementResult(r, spf, now);
    const next = { ...r, status: result.status, observedValue: result.observed, lastError: result.error, lastCheckedAt: now, verifiedAt: result.status === 'VERIFIED' ? now : r.verifiedAt };
    // Guarded by configuredAt: an administrator edit during the check wins over this (now stale) result.
    await db().domainDnsRequirement.updateMany({ where: { id: r.id, workspaceId, configuredAt: r.configuredAt },
      data: { status: next.status, observedValue: next.observedValue, lastError: next.lastError, lastCheckedAt: now, verifiedAt: next.verifiedAt } });
    updated.push(next);
    results.push({ id: r.id, provider: r.provider, purpose: r.purpose, recordType: r.recordType, hostname: r.hostname, selector: r.selector, required: r.required, source: r.source, status: next.status, observed: next.observedValue, error: next.lastError });
  }
  const mailboxes = await domainMailboxes(workspaceId, d);
  const customerMailboxes = mailboxes.filter(m => !googleManagesMailboxAuthentication(m));
  const providerManaged = mailboxes.length > 0 && customerMailboxes.length === 0;
  const mailboxProviders = customerMailboxes.map(m => mailboxProviderId(m));
  const dkim: DkimVerdict = providerManaged
    ? { ok: true, code: 'VERIFIED', reason: null, providers: [], legacyOnly: false }
    : evaluateDkim(d.name, updated, mailboxProviders, now);
  const providers = Object.fromEntries(DOMAIN_AUTH_PROFILES.map(p => [p.providerId, providerVerdict(d.name, p.providerId, updated, now)]));
  // A failed lookup keeps the previous status only while the last successful observation is fresh; after that the
  // record is UNKNOWN, which no gate accepts. A missing or invalid record observed now replaces any earlier PASS.
  const prior = (d.authSummary as PriorSummary)?.version === AUTH_SUMMARY_VERSION ? d.authSummary as PriorSummary : null;
  const spfKept = spf.status === 'UNKNOWN' && freshObservation(prior?.spf?.observedAt, now);
  const dmarcKept = dmarc.lookupFailed && freshObservation(prior?.dmarc?.observedAt, now);
  const spfStatus = spf.status === 'UNKNOWN' ? (spfKept ? d.spfStatus : 'UNKNOWN') : spf.status;
  const dmarcStatus = dmarc.lookupFailed ? (dmarcKept ? d.dmarcStatus : 'UNKNOWN') : dmarc.status;
  const mxStatus = mx.lookupFailed ? d.mxStatus : mx.status;
  const spfObservedAt = spf.status === 'UNKNOWN' ? (spfKept ? prior?.spf?.observedAt ?? null : null) : now.toISOString();
  const dmarcObservedAt = dmarc.lookupFailed ? (dmarcKept ? prior?.dmarc?.observedAt ?? null : null) : now.toISOString();
  const spfIssue = spf.issues.find(i => i.severity === 'critical' || i.code === 'SPF_WEAK')?.message ?? spf.issues[0]?.message ?? null;
  const domainWide = domainWideVerdict({ spfStatus, spfIssue, dmarcStatus, dmarcIssue: dmarc.issues[0]?.message ?? null });
  const ok = providerManaged || (domainWide.ok && dkim.ok);
  const reason = ok ? null : `Domain authentication failed for ${d.name}. ${[domainWide.reason, dkim.reason].filter(Boolean).join(' ')}`.slice(0, 1900);
  const dkimIssues: DomainIssue[] = dkim.ok ? [] : [{ code: dkim.code, severity: ['DNS_PROPAGATION_PENDING', 'DNS_LOOKUP_FAILED', 'VERIFICATION_PENDING'].includes(dkim.code) ? 'warning' : 'critical', message: dkim.reason ?? 'DKIM is not verified.' }];
  const issues = providerManaged ? mx.issues : [...spf.issues, ...dkimIssues, ...dmarc.issues, ...mx.issues];
  const health = issues.some(i => i.severity === 'critical') ? 'CRITICAL' : issues.length ? 'WARNING' : 'HEALTHY';
  const sendingHoldReason = reason;
  const authSummary = {
    version: AUTH_SUMMARY_VERSION, checkedAt: now.toISOString(), ok, reason, domainWide, providerManaged,
    spf: { status: spfStatus, record: spf.record, observedAt: spfObservedAt }, dmarc: { status: dmarcStatus, record: dmarc.record, policy: dmarc.policy, observedAt: dmarcObservedAt },
    dkim: { ok: dkim.ok, code: dkim.code, reason: dkim.reason, legacyOnly: dkim.legacyOnly, providers: dkim.providers },
    providers, connections: [...new Set(mailboxes.map(m => m.provider))],
  };
  const dkimStatus = providerManaged ? 'UNKNOWN' : dkim.ok ? 'PASS' : 'FAIL';
  const changed = await db().$transaction(async tx => {
    const res = await tx.domain.updateMany({ where: { id: domainId, workspaceId, lastCheckedAt: d.lastCheckedAt }, data: {
      spfStatus, dkimStatus, dmarcStatus, mxStatus, healthStatus: health, lastCheckedAt: now, sendingHoldReason, authSummary: authSummary as unknown as Prisma.InputJsonValue,
    } });
    if (!res.count) return false;
    await tx.domainHealthCheck.create({ data: { workspaceId, domainId, spfStatus, spfRecord: spf.record, dkimStatus,
      dkimResults: results as Prisma.InputJsonValue, dmarcStatus, dmarcRecord: dmarc.record, mxStatus, mxRecords: mx.records as Prisma.InputJsonValue, issues: issues as unknown as Prisma.InputJsonValue, checkedAt: now } });
    return true;
  });
  if (changed && sendingHoldReason !== d.sendingHoldReason) {
    await audit(workspaceId, WORKER_ACTOR, sendingHoldReason ? 'domain.sending_held' : 'domain.sending_recovered', { type: 'domain', id: domainId },
      { authentication: { SPF: spfStatus, DKIM: dkimStatus, DMARC: dmarcStatus }, code: dkim.code, reason: sendingHoldReason });
    await notifyWorkspace(workspaceId, 'ADMIN', {
      type: sendingHoldReason ? 'domain.sending_held' : 'domain.sending_recovered',
      title: sendingHoldReason ? `Sending held for ${d.name}` : `Authentication recovered for ${d.name}`,
      body: sendingHoldReason ?? (providerManaged ? 'Google manages authentication for this sending domain.' : 'A fresh DNS check verified SPF, DKIM and DMARC.'), link: `/domains/${domainId}`,
    });
  }
  if (changed) logger.info({ workspaceId, domainId, ok, dkimCode: dkim.code, requirements: results.length }, 'domain authentication verified');
  await publish(workspaceId, 'domain.checked', { domainId, health });
  return { ok, reason, providerManaged, spf: { status: spfStatus, record: spf.record }, dkim, providers, dmarc: { status: dmarcStatus, record: dmarc.record, policy: dmarc.policy }, mx: { status: mxStatus, records: mx.records }, requirements: results, issues };
}

// ---------------------------------------------------------------------------------------------------- configuration

const providerIds = DOMAIN_AUTH_PROFILES.map(p => p.providerId) as [string, ...string[]];
const SELECTOR = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MECHANISM = /^(include:[a-z0-9._-]+\.[a-z]{2,}|ip4:[0-9]{1,3}(\.[0-9]{1,3}){3}(\/[0-9]{1,2})?|ip6:[0-9a-f:]+(\/[0-9]{1,3})?)$/;

/** Accepts "abc", "abc._domainkey" or "abc._domainkey.example.com" exactly as providers display it. */
export function selectorFrom(input: string, domain: string) {
  const host = normalizeHost(input);
  const suffix = `._domainkey.${domain}`;
  const bare = host.endsWith(suffix) ? host.slice(0, -suffix.length) : host.endsWith('._domainkey') ? host.slice(0, -'._domainkey'.length) : host;
  if (!SELECTOR.test(bare) || bare.includes('_domainkey')) throw new AppError('VALIDATION_FAILED', `"${input}" is not a DKIM selector for ${domain}.`, 400);
  return bare;
}

export const RequirementInputSchema = z.discriminatedUnion('purpose', [
  z.object({
    purpose: z.literal('DKIM'), provider: z.enum(providerIds), selector: z.string().trim().min(1).max(253),
    recordType: z.enum(['TXT', 'CNAME']).default('TXT'), expectedValue: z.string().trim().max(4000).nullable().optional(), required: z.boolean().default(true),
  }),
  z.object({ purpose: z.literal('SPF_INCLUDE'), provider: z.enum(providerIds), mechanism: z.string().trim().toLowerCase().regex(MECHANISM, 'Use include:, ip4: or ip6:'), required: z.boolean().default(true) }),
]);
export type RequirementInput = z.infer<typeof RequirementInputSchema>;
type SaveSource = 'ADMIN' | 'PROVIDER_DEFAULT' | 'PROVIDER_API';

async function domainOr404(workspaceId: string, domainId: string) {
  const d = await db().domain.findFirst({ where: { id: domainId, workspaceId }, select: { id: true, name: true } });
  if (!d) throw NotFound('Domain');
  return d;
}

function rowFor(domain: string, input: RequirementInput) {
  if (input.purpose === 'SPF_INCLUDE') return { purpose: 'SPF_INCLUDE' as const, recordType: 'TXT' as const, hostname: domain, matchKey: input.mechanism, selector: null, expectedValue: input.mechanism };
  const selector = selectorFrom(input.selector, domain);
  const profile = authProfile(input.provider);
  if (profile && !profile.dkimRecordTypes.includes(input.recordType)) throw new AppError('VALIDATION_FAILED', `${profile.label} publishes DKIM as ${profile.dkimRecordTypes.join(' or ')}.`, 400);
  let expectedValue = input.expectedValue?.trim() || null;
  if (expectedValue && input.recordType === 'CNAME') {
    expectedValue = normalizeHost(expectedValue);
    if (!/^[a-z0-9._-]+\.[a-z]{2,}$/.test(expectedValue)) throw new AppError('VALIDATION_FAILED', 'The CNAME target must be a host name.', 400);
  }
  if (expectedValue && input.recordType === 'TXT') {
    const record = /(^|;)\s*p\s*=/i.test(expectedValue) ? expectedValue : `v=DKIM1; k=rsa; p=${expectedValue}`;
    const key = validateDkimRecord(record.replace(/^"|"$/g, ''));
    if (!key.ok) throw new AppError('VALIDATION_FAILED', `The expected DKIM value is not usable: ${key.reason}`, 400);
    expectedValue = key.publicKey; // only the public key is stored; it is public DNS data
  }
  return { purpose: 'DKIM' as const, recordType: input.recordType, hostname: `${selector}._domainkey.${domain}`, matchKey: selector, selector, expectedValue };
}

async function saveRequirement(workspaceId: string, domain: { id: string; name: string }, input: RequirementInput, source: SaveSource, sourceVersion: string | null) {
  const row = rowFor(domain.name, input);
  const key = { domainId_provider_purpose_matchKey: { domainId: domain.id, provider: input.provider, purpose: row.purpose, matchKey: row.matchKey } };
  const existing = await db().domainDnsRequirement.findUnique({ where: key });
  if (existing && existing.workspaceId !== workspaceId) throw NotFound('Domain');
  const definitionChanged = !existing || existing.recordType !== row.recordType || existing.expectedValue !== row.expectedValue || existing.hostname !== row.hostname;
  return db().domainDnsRequirement.upsert({
    where: key,
    create: { workspaceId, domainId: domain.id, provider: input.provider, ...row, required: input.required, source, sourceVersion },
    update: { ...row, required: input.required, source, sourceVersion,
      // A changed definition is a new configuration: earlier verification evidence no longer applies.
      ...(definitionChanged ? { configuredAt: new Date(), status: 'PENDING', observedValue: null, lastError: null, verifiedAt: null } : {}) },
  });
}

export async function upsertRequirement(workspaceId: string, domainId: string, input: RequirementInput, actor: Actor) {
  const domain = await domainOr404(workspaceId, domainId);
  const saved = await saveRequirement(workspaceId, domain, input, 'ADMIN', null);
  await audit(workspaceId, actor, 'domain.dns_requirement_saved', { type: 'domain', id: domainId },
    { requirementId: saved.id, provider: saved.provider, purpose: saved.purpose, recordType: saved.recordType, hostname: saved.hostname, required: saved.required });
  await enqueue(QUEUES.domain, 'domain.check', { workspaceId, domainId }, { jobId: `domain-check-${domainId}-${Date.now()}` });
  return saved;
}

export async function removeRequirement(workspaceId: string, domainId: string, requirementId: string, actor: Actor) {
  await domainOr404(workspaceId, domainId);
  const removed = await db().domainDnsRequirement.deleteMany({ where: { id: requirementId, workspaceId, domainId } });
  if (!removed.count) throw NotFound('DNS requirement');
  await audit(workspaceId, actor, 'domain.dns_requirement_removed', { type: 'domain', id: domainId }, { requirementId });
  await enqueue(QUEUES.domain, 'domain.check', { workspaceId, domainId }, { jobId: `domain-check-${domainId}-${Date.now()}` });
}

/** Adds the records a provider publishes for every customer. Providers with per-domain selectors have none. */
export async function applyProviderDefaults(workspaceId: string, domainId: string, providerId: string, actor: Actor) {
  const domain = await domainOr404(workspaceId, domainId);
  const profile = authProfile(providerId);
  if (!profile) throw new AppError('VALIDATION_FAILED', 'Unknown email provider.', 400);
  if (!profile.dkimDefaults.length) throw new AppError('PROVIDER_CONFIGURATION_REQUIRED', `${profile.label} has no default DKIM selector. ${profile.configurationHelp}`, 422);
  const saved = [];
  for (const d of profile.dkimDefaults) saved.push(await saveRequirement(workspaceId, domain, { purpose: 'DKIM', provider: providerId, selector: d.selector, recordType: d.recordType, required: d.required, expectedValue: null }, 'PROVIDER_DEFAULT', 'registry'));
  for (const m of profile.spfDefaults) saved.push(await saveRequirement(workspaceId, domain, { purpose: 'SPF_INCLUDE', provider: providerId, mechanism: m, required: true }, 'PROVIDER_DEFAULT', 'registry'));
  await audit(workspaceId, actor, 'domain.dns_requirements_defaulted', { type: 'domain', id: domainId }, { provider: providerId, count: saved.length });
  await enqueue(QUEUES.domain, 'domain.check', { workspaceId, domainId }, { jobId: `domain-check-${domainId}-${Date.now()}` });
  return saved;
}

/** Reads a domain's expected records from the provider's API when an adapter for that provider exists. Never deletes. */
export async function discoverRequirements(workspaceId: string, domainId: string, providerId: string, actor: Actor) {
  const domain = await domainOr404(workspaceId, domainId);
  const profile = authProfile(providerId);
  if (!profile) throw new AppError('VALIDATION_FAILED', 'Unknown email provider.', 400);
  const adapter = adapters().dnsRequirementDiscovery[providerId];
  if (!adapter) throw new AppError('PROVIDER_DISCOVERY_UNAVAILABLE', `${profile.label} DNS discovery is not available in this installation. ${profile.configurationHelp}`, 422);
  let discovered: Awaited<ReturnType<typeof adapter.discover>>;
  try {
    discovered = await adapter.discover(domain.name, { workspaceId });
  } catch (e) {
    const status = e instanceof ProviderError ? e.status : undefined;
    logger.warn({ workspaceId, domainId, provider: providerId, status }, 'provider DNS discovery failed');
    throw new AppError('PROVIDER_API_FAILED', `${profile.label} did not return DNS records${status ? ` (HTTP ${status})` : ''}. Existing requirements were kept.`, 502);
  }
  const saved = [];
  for (const record of discovered.records) {
    const input = RequirementInputSchema.safeParse(record.purpose === 'DKIM'
      ? { purpose: 'DKIM', provider: providerId, selector: record.selector, recordType: record.recordType ?? 'TXT', expectedValue: record.expectedValue ?? null, required: true }
      : { purpose: 'SPF_INCLUDE', provider: providerId, mechanism: record.mechanism, required: true });
    if (!input.success) { logger.warn({ workspaceId, domainId, provider: providerId }, 'provider returned an unusable DNS record; skipped'); continue; }
    try {
      saved.push(await saveRequirement(workspaceId, domain, input.data, 'PROVIDER_API', discovered.version));
    } catch (e) {
      // A record the provider reports for another domain, or with an unusable key, is skipped rather than coerced.
      if (!(e instanceof AppError) || e.code !== 'VALIDATION_FAILED') throw e;
      logger.warn({ workspaceId, domainId, provider: providerId }, 'provider returned an unusable DNS record; skipped');
    }
  }
  await audit(workspaceId, actor, 'domain.dns_requirements_discovered', { type: 'domain', id: domainId }, { provider: providerId, count: saved.length, version: discovered.version });
  await enqueue(QUEUES.domain, 'domain.check', { workspaceId, domainId }, { jobId: `domain-check-${domainId}-${Date.now()}` });
  return saved;
}

/** Read model for the Domains page: configuration, expected and observed records, results and the verdict. */
export async function domainAuthentication(workspaceId: string, domainId: string) {
  const d = await db().domain.findFirst({ where: { id: domainId, workspaceId }, include: { dnsRequirements: { orderBy: [{ purpose: 'asc' }, { provider: 'asc' }, { hostname: 'asc' }] } } });
  if (!d) throw NotFound('Domain');
  const mailboxes = await domainMailboxes(workspaceId, d);
  const connections = [...new Set(mailboxes.map(m => m.provider))];
  const providerManaged = mailboxes.length > 0 && mailboxes.every(m => googleManagesMailboxAuthentication(m));
  const summary = d.authSummary as { version?: number; spf?: { record?: string | null }; domainWide?: { ok: boolean; reason: string | null }; providers?: Record<string, ProviderVerdict> } | null;
  const spf = summary?.spf;
  const configured = d.dnsRequirements.filter(r => r.purpose === 'SPF_INCLUDE' && r.required).map(r => r.expectedValue!).filter(Boolean);
  // Without configured SPF requirements, only providers with documented, customer-independent SPF values are suggested.
  const documented = [...new Set(connections.flatMap(c => DOMAIN_AUTH_PROFILES.filter(p => p.mailboxConnections.includes(c)).flatMap(p => p.spfDefaults)))];
  const required = configured.length ? configured : documented;
  return {
    domain: d.name, dnsProvider: d.dnsProvider, connections, providerManaged, summary: d.authSummary, sendingHoldReason: providerManaged ? null : d.sendingHoldReason, lastCheckedAt: d.lastCheckedAt,
    mailboxes: mailboxes.map(({ connectionConfig, ...m }) => {
      const account = { ...m, connectionConfig };
      return { ...m, providerId: mailboxProviderId(account), providerManaged: googleManagesMailboxAuthentication(account),
        googleTransport: m.provider === 'GMAIL' || (m.provider === 'SMTP_IMAP' && usesGoogleSmtp(connectionConfig)), authentication: mailboxAuthenticationReason(d, account) };
    }),
    requirements: d.dnsRequirements.map(r => ({ ...r, providerLabel: providerLabel(r.provider), legacy: r.provider === LEGACY_DKIM_PROVIDER })),
    spfSuggestion: spfSuggestion(spf?.record ?? null, required),
    providers: DOMAIN_AUTH_PROFILES.map(p => ({ id: p.providerId, label: p.label, hasDefaults: p.dkimDefaults.length > 0, recordTypes: p.dkimRecordTypes, help: p.configurationHelp,
      discovery: !!adapters().dnsRequirementDiscovery[p.providerId] })),
  };
}

/** A single merged SPF record that keeps every existing mechanism and adds the missing provider ones. Never applied automatically. */
export function spfSuggestion(existing: string | null, mechanisms: string[]) {
  if (existing?.includes(' | ')) return { record: null, missing: mechanisms, note: 'Several SPF records are published. Merge them into one before adding providers.' };
  const terms = existing ? existing.trim().split(/\s+/).slice(1) : [];
  const all = terms.find(t => /^[-~+?]?all$/i.test(t)) ?? '~all';
  const kept = terms.filter(t => !/^[-~+?]?all$/i.test(t));
  const missing = mechanisms.filter(m => !kept.map(k => k.toLowerCase().replace(/^\+/, '')).includes(m));
  if (!missing.length) return { record: existing, missing, note: existing ? 'The SPF record already authorises every configured provider.' : null };
  return { record: ['v=spf1', ...kept, ...missing, all].join(' '), missing, note: existing ? 'Replace the existing SPF record with this merged value; do not add a second SPF record.' : 'Publish this as the domain\'s only SPF record.' };
}

/**
 * When a mailbox connects through a provider with documented default selectors (Google, Microsoft) and the domain has
 * no explicit DKIM configuration for that provider yet, record those defaults. They are labelled PROVIDER_DEFAULT and
 * can be edited (for example a custom Google selector prefix). Providers with per-domain selectors get nothing here.
 */
export async function ensureProviderDefaults(workspaceId: string, domain: { id: string; name: string }, connection: MailboxConnection) {
  if (connection === 'GMAIL' && isGoogleConsumerDomain(domain.name.toLowerCase())) return [];
  const covering = DOMAIN_AUTH_PROFILES.filter(p => p.mailboxConnections.includes(connection)).map(p => p.providerId);
  const profile = DOMAIN_AUTH_PROFILES.find(p => p.dkimDefaults.length && p.mailboxConnections.includes(connection));
  if (!profile) return [];
  const configured = await db().domainDnsRequirement.count({ where: { workspaceId, domainId: domain.id, purpose: 'DKIM', provider: { in: covering }, source: { not: 'LEGACY_SELECTOR' } } });
  if (configured) return [];
  const saved = [];
  for (const d of profile.dkimDefaults) saved.push(await saveRequirement(workspaceId, domain, { purpose: 'DKIM', provider: profile.providerId, selector: d.selector, recordType: d.recordType, required: d.required, expectedValue: null }, 'PROVIDER_DEFAULT', 'registry'));
  for (const m of profile.spfDefaults) saved.push(await saveRequirement(workspaceId, domain, { purpose: 'SPF_INCLUDE', provider: profile.providerId, mechanism: m, required: true }, 'PROVIDER_DEFAULT', 'registry'));
  await audit(workspaceId, WORKER_ACTOR, 'domain.dns_requirements_defaulted', { type: 'domain', id: domain.id }, { provider: profile.providerId, count: saved.length, trigger: 'mailbox_connected' });
  return saved;
}

export const SendingProviderSchema = z.object({ provider: z.enum(DOMAIN_AUTH_PROFILES.filter(p => p.mailboxConnections.includes('SMTP_IMAP')).map(p => p.providerId) as [string, ...string[]]) });

/** Records which provider an SMTP/IMAP mailbox sends through, so only that provider's DNS records can authenticate it. */
export async function setMailboxSendingProvider(workspaceId: string, accountId: string, provider: string, actor: Actor) {
  const account = await db().emailAccount.findFirst({ where: { id: accountId, workspaceId }, select: { id: true, provider: true, emailAddress: true, domainId: true, sendingProvider: true } });
  if (!account) throw NotFound('Email account');
  if (account.provider !== 'SMTP_IMAP') throw new AppError('VALIDATION_FAILED', 'Google and Microsoft mailboxes are identified by their connection.', 400);
  await db().emailAccount.updateMany({ where: { id: accountId, workspaceId }, data: { sendingProvider: provider } });
  await audit(workspaceId, actor, 'email_account.sending_provider_set', { type: 'email_account', id: accountId }, { from: account.sendingProvider, to: provider });
  const domain = account.domainId
    ? await db().domain.findFirst({ where: { id: account.domainId, workspaceId }, select: { id: true } })
    : await db().domain.findFirst({ where: { workspaceId, name: account.emailAddress.split('@').at(-1)?.toLowerCase() ?? '' }, select: { id: true } });
  if (domain) await enqueue(QUEUES.domain, 'domain.check', { workspaceId, domainId: domain.id }, { jobId: `domain-check-${domain.id}-${Date.now()}` });
  return { id: accountId, sendingProvider: provider };
}
