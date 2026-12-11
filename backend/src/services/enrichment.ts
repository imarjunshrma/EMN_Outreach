import { BACKUP_EMAIL_RESULTS, findBackupCandidate, promoteVerifiedBackup } from './lead-email-fallback.js';
import { z } from 'zod';
import { inspectEmail } from '../../../integrations/src/email-verification.js';
import { acquireLock } from '../core/redis.js';
import { config } from '../core/config.js';
import { db } from '../core/db.js';
import { adapters } from '../core/container.js';
import { AppError, NotFound } from '../core/errors.js';
import { audit, publish, type Actor } from '../core/audit.js';
import { DISPOSABLE_DOMAINS } from '../../../integrations/src/providers/extra.js';
import { readSettings } from './workspace.js';
import { getSecret, recordUsage, type IntegrationType } from './integrations.js';
import * as firstPartyVerification from './first-party-verification.js';
import { isSuppressed } from './compliance.js';
import { enqueue, QUEUES } from '../core/queues.js';

// Verification / enrichment waterfall.
// Verify: try verifiers in the workspace's order until one gives a definitive answer (VALID, INVALID or
// CATCH_ALL); UNKNOWN/RISKY or provider errors fall through to the next configured provider.
// Already-verified leads (VALID/INVALID within `freshDays`) are skipped unless forced — no wasted credits.
// Disposable domains are rejected offline. A verification result is NEVER permission to contact.

const DEFINITIVE = new Set(['VALID', 'INVALID', 'CATCH_ALL']);
export function externalVerifierOrder(settings: ReturnType<typeof readSettings>): IntegrationType[] {
  if (settings.verifierProvider === 'mailsso') return ['mailsso'];
  return [...new Set([...settings.verifierOrder, ...(settings.verifierProvider === 'none' ? [] : [settings.verifierProvider])])];
}

async function cachedMailsResult(workspaceId: string, email: string, freshDays: number) {
  const recent = await db().emailVerification.findFirst({
    where: { workspaceId, email, provider: 'mailsso', kind: 'VERIFY' },
    orderBy: { createdAt: 'desc' },
    select: { result: true, createdAt: true },
  });
  if (!recent) return null;
  const ttl = (DEFINITIVE.has(recent.result) ? freshDays * 24 : 24) * 3_600_000;
  return recent.createdAt.getTime() + ttl > Date.now() ? recent : null;
}

type VerificationStep = { provider: string; result?: string; error?: string };

export async function verifyWaterfall(workspaceId: string, leadId: string, opts: { force?: boolean; freshDays?: number; backup?: { email: string; checkedAt: Date; primary: string } } = {}): Promise<{ result: string | null; steps: VerificationStep[]; skipped?: string; note?: string }> {
  const startedAt = new Date();
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId } });
  if (!lead) throw NotFound('Lead');
  const address = opts.backup?.email ?? lead.emailNormalized;
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(workspace.settings);
  const fresh = Math.min(opts.freshDays ?? settings.verificationFreshnessDays, settings.verificationFreshnessDays);
  const newerMailsEvidence = settings.verifierProvider === 'mailsso' && !opts.backup
    ? await cachedMailsResult(workspaceId, address, fresh)
    : null;
  if (!opts.force && !opts.backup && (!newerMailsEvidence || (lead.emailVerifiedAt && newerMailsEvidence.createdAt <= lead.emailVerifiedAt))
    && (lead.emailVerificationStatus === 'VALID' || (lead.emailVerificationStatus === 'INVALID' && !lead.secondaryEmail)) && lead.emailVerifiedAt && lead.emailVerifiedAt > new Date(Date.now() - fresh * 86400_000)) {
    return { result: lead.emailVerificationStatus, skipped: 'recently verified', steps: [] };
  }
  const steps: VerificationStep[] = [];
  const { ws: ent } = await import('./entitlements.js');
  const { meter } = await import('./usage.js');
  const save = async (provider: string, result: string, raw: string, step: number, cost: number | null) => {
    const v = await db().emailVerification.create({ data: { workspaceId, leadId, email: address, provider, result: result as never, rawResult: raw.slice(0, 500), kind: 'VERIFY', step, costCredits: cost,
      createdAt: startedAt, expiresAt: new Date(startedAt.getTime() + fresh * 86_400_000),
      details: { checkedAt: new Date().toISOString() } } });
    if (cost) meter({ workspaceId, metric: 'enrichments', quantity: 1, key: `verify:${v.id}` });
  };
  const domain = address.split('@')[1] ?? '';
  let final: string | null = null;
  let evidenceAt: Date | undefined;
  if (DISPOSABLE_DOMAINS.has(domain)) {
    // Recorded with the disposable attribute and an expiry, because the send-time check (compliance.canContact)
    // only trusts unexpired first-party/offline results. Without these, a workspace that allows UNKNOWN
    // addresses would send to disposable domains even when its disposable policy is "block".
    const freshnessDays = settings.verificationFreshnessDays;
    await db().emailVerification.create({ data: { workspaceId, leadId, email: address, provider: 'offline-disposable-list', result: 'UNKNOWN', rawResult: 'disposable domain attribute; mailbox validity not checked', kind: 'VERIFY', step: 0, costCredits: 0, details: { attributes: { disposable: true } }, expiresAt: new Date(Date.now() + freshnessDays * 86_400_000) } });
    steps.push({ provider: 'offline-disposable-list', result: 'UNKNOWN' });
    final = 'UNKNOWN';
  } else {
    const order = externalVerifierOrder(settings);
    const bill = await import('./billing.js');
    const waterfall = (await bill.billingState(workspaceId)).entitlements.features.waterfall;
    let step = 0;
    let lastNonDefinitive: string | null = null;
    for (const provider of order) {
      const sec = await getSecret(workspaceId, provider);
      if (!sec) { steps.push({ provider, error: 'not configured' }); continue; }
      if (!waterfall && step) break;
      if (provider === 'mailsso' && (['BOUNCED', 'UNSUBSCRIBED'].includes(lead.status) || (await isSuppressed(workspaceId, address)).suppressed)) {
        return { result: lead.emailVerificationStatus, steps, skipped: 'Address is suppressed or the lead cannot be contacted' };
      }
      step++;
      const release = provider === 'mailsso' ? await acquireLock(`mailsso:${workspaceId}:${address}`, 120_000, { renewEveryMs: 30_000 }) : undefined;
      if (release === null) return { result: lead.emailVerificationStatus, steps, skipped: 'This address is already being checked' };
      try {
        if (provider === 'mailsso') {
          const cached = await cachedMailsResult(workspaceId, address, fresh);
          if (cached) {
            final = cached.result;
            evidenceAt = cached.createdAt;
            steps.push({ provider, result: final });
            break;
          }
          const env = config();
          const local = await inspectEmail(address, undefined, env.EMAIL_VERIFY_DNS_TIMEOUT_MS, {}, env.EMAIL_VERIFY_DNS_CACHE_TTL_SECONDS);
          if (local.primaryStatus === 'INVALID') {
            const source = local.syntax.valid ? 'offline-dns' : 'offline-syntax';
            await save(source, 'INVALID', local.syntax.reason ?? local.dns.status, 0, 0);
            steps.push({ provider: source, result: 'INVALID' });
            final = 'INVALID';
            break;
          }
        }
        await ent.metered(workspaceId, 'enrichments');
        const r = await adapters().verifiers[provider].verify(sec.secret, address);
        await save(provider, r.result, r.raw, step, 1);
        await recordUsage(workspaceId, provider, 'verify', 1, { leadId, waterfallStep: step });
        steps.push({ provider, result: r.result });
        if (DEFINITIVE.has(r.result)) { final = r.result; break; }
        lastNonDefinitive = r.result;
      } catch (e) {
        if (e instanceof AppError) throw e;
        steps.push({ provider, error: (e as Error).message.slice(0, 200) });
      } finally {
        await release?.().catch(() => undefined);
      }
    }
    if (!steps.some((x) => x.result)) {
      if (!order.length || steps.every((x) => x.error === 'not configured')) throw new AppError('PROVIDER_NOT_CONFIGURED', 'No email verifier is configured. Add mails.so, MillionVerifier, ZeroBounce or NeverBounce under Integrations.', 400);
      return { result: lead.emailVerificationStatus, steps, note: 'All configured verifiers failed; nothing changed' };
    }
    final ??= lastNonDefinitive;
  }
  const checkedAt = evidenceAt ?? startedAt;
  if (opts.backup) {
    const promoted = final === 'VALID' && await promoteVerifiedBackup(workspaceId, leadId, opts.backup.primary, address, opts.backup.checkedAt, checkedAt);
    return { result: promoted ? 'VALID' : lead.emailVerificationStatus, steps };
  }
  const updated = await db().lead.updateMany({
    where: { id: leadId, workspaceId, emailNormalized: address, status: { notIn: ['BOUNCED', 'UNSUBSCRIBED'] },
      OR: [{ emailVerifiedAt: null }, { emailVerifiedAt: { lt: checkedAt } }] },
    data: { emailVerificationStatus: final as never, emailVerifiedAt: checkedAt },
  });
  if (!updated.count) {
    const current = await db().lead.findFirst({ where: { id: leadId, workspaceId }, select: { emailVerificationStatus: true } });
    return { result: current?.emailVerificationStatus ?? null, steps, skipped: 'The lead changed or has newer verification evidence' };
  }
  if (BACKUP_EMAIL_RESULTS.some(status => status === final)) {
    const candidate = await findBackupCandidate(workspaceId, leadId, address);
    if (candidate?.checkedAt.getTime() === checkedAt.getTime()) {
      try {
        const backupResult = await verifyWaterfall(workspaceId, leadId, { backup: { email: candidate.backup, checkedAt, primary: address } });
        final = backupResult.result;
        steps.push(...backupResult.steps);
      } catch {
        steps.push({ provider: 'backup', error: 'Backup verification could not complete' });
      }
    }
  }
  await publish(workspaceId, 'lead.updated', { leadId });
  const { emitEvent } = await import('./automation.js');
  await emitEvent(workspaceId, 'lead.enriched', `${leadId}:${Date.now()}`, { leadId, verification: final });
  return { result: final, steps };
}

/** Explicit single-lead check that respects the workspace's selected verification mode. */
export async function verifyConfigured(workspaceId: string, leadId: string, opts: { force?: boolean } = {}) {
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId } });
  if (!lead) throw NotFound('Lead');
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(ws.settings);
  if (settings.emailVerificationMode === 'external') return verifyWaterfall(workspaceId, leadId, { force: opts.force, freshDays: settings.verificationFreshnessDays });
  const v = await firstPartyVerification.createVerification(workspaceId, lead.emailNormalized, { leadId, force: opts.force });
  if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
  return { result: v.status, provider: 'first-party-dns', verificationId: v.id, queued: !v.cached, cached: v.cached };
}

/** Worker entry point for auto-verification producers; disabled mode never starts checks. */
export async function verifyQueued(workspaceId: string, leadId: string, opts: { force?: boolean; freshDays?: number } = {}) {
  const lead = await db().lead.findFirst({ where: { id: leadId, workspaceId } });
  if (!lead) return { skipped: 'lead not found' };
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(ws.settings);
  if (settings.emailVerificationMode === 'disabled') return { skipped: 'automatic verification is disabled in workspace settings' };
  if (settings.emailVerificationMode === 'external') return verifyWaterfall(workspaceId, leadId, { force: opts.force, freshDays: opts.freshDays ?? settings.verificationFreshnessDays });
  const v = await firstPartyVerification.createVerification(workspaceId, lead.emailNormalized, { leadId, force: opts.force });
  if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
  return { result: v.status, provider: 'first-party-dns', verificationId: v.id, queued: !v.cached, cached: v.cached };
}

export const FindSchema = z.object({ firstName: z.string().min(1).max(100), lastName: z.string().min(1).max(100), domain: z.string().min(3).max(253) });

/** Email discovery waterfall (finders in order), each candidate verified before it is returned as usable. */
export async function findEmail(workspaceId: string, q: z.infer<typeof FindSchema>, actor: Actor) {
  const ws = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const order = readSettings(ws.settings).finderOrder;
  const domain = q.domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  const attempts: Array<{ provider: string; email?: string | null; confidence?: number | null; error?: string }> = [];
  for (const provider of order) {
    const sec = await getSecret(workspaceId, provider as never);
    if (!sec) { attempts.push({ provider, error: 'not configured' }); continue; }
    const { ws: ent } = await import('./entitlements.js');
    await ent.metered(workspaceId, 'enrichments');
    try {
      const r = await adapters().finders[provider].find(sec.secret, { ...q, domain });
      await recordUsage(workspaceId, provider, 'find', 1, { domain });
      (await import('./usage.js')).meter({ workspaceId, metric: 'enrichments', quantity: 1, key: `find:${provider}:${domain}:${q.firstName}:${q.lastName}:${Date.now()}` });
      attempts.push({ provider, email: r.email, confidence: r.confidence });
      if (r.email) {
        await audit(workspaceId, actor, 'enrichment.email_found', undefined, { provider, domain });
        return { email: r.email.toLowerCase(), confidence: r.confidence, source: provider, attempts, note: 'Discovered address — verify it (and confirm you have a lawful basis) before contacting.' };
      }
    } catch (e) { attempts.push({ provider, error: (e as Error).message.slice(0, 200) }); }
  }
  if (!order.length) throw new AppError('PROVIDER_NOT_CONFIGURED', 'No email finder configured (add Hunter under Integrations and enable it in the waterfall order).', 400);
  return { email: null, confidence: null, source: null, attempts };
}

/** Provider comparison: checks, definitive rate and credits used (from the stored history). */
export async function enrichmentStats(workspaceId: string, days = 90) {
  const since = new Date(Date.now() - days * 86400_000);
  const rows = await db().emailVerification.groupBy({ by: ['provider', 'result'], where: { workspaceId, createdAt: { gte: since } }, _count: { _all: true }, _sum: { costCredits: true } });
  const byProvider = new Map<string, { provider: string; checks: number; definitive: number; credits: number; results: Record<string, number> }>();
  for (const r of rows) {
    const p = byProvider.get(r.provider) ?? { provider: r.provider, checks: 0, definitive: 0, credits: 0, results: {} };
    p.checks += r._count._all; p.credits += Number(r._sum.costCredits ?? 0); p.results[r.result] = r._count._all;
    if (DEFINITIVE.has(r.result)) p.definitive += r._count._all;
    byProvider.set(r.provider, p);
  }
  return [...byProvider.values()].map((p) => ({ ...p, definitiveRatePct: p.checks ? +(100 * p.definitive / p.checks).toFixed(1) : 0 }));
}

export async function verificationHistory(workspaceId: string, leadId: string) {
  return db().emailVerification.findMany({ where: { workspaceId, leadId }, orderBy: { createdAt: 'desc' }, take: 50 });
}
