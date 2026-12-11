import { calculateEmailRisk, inspectEmail, validateEmailSyntax, type EmailCheck } from '../../../integrations/src/email-verification.js';
import { db, Prisma } from '../core/db.js';
import { config, reacherClientConfig } from '../core/config.js';
import { acquireLock, redis } from '../core/redis.js';
import { rateLimit } from '../core/redis.js';
import { classifyMailboxEvidence, diagnoseSmtpConnectivity, probeRecipientSmtp, type SmtpResult } from '../../../integrations/src/email-verification-smtp.js';
import { randomUUID } from 'node:crypto';
import { checkWithReacher, ReacherServiceError } from '../../../integrations/src/email-verification-reacher.js';
import { JobThrottledError, throttleDelayMs } from '../core/job-throttle.js';
import { BACKUP_EMAIL_RESULTS, findBackupCandidate, promoteVerifiedBackup } from './lead-email-fallback.js';
import { enqueue, QUEUES } from '../core/queues.js';
import { isSuppressed } from './compliance.js';
import { verificationDictionaries } from './email-verification-datasets.js';
import { readSettings } from './workspace.js';

export const verificationWorkerHealthKey = () => `${process.env.QUEUE_PREFIX ?? 'emn'}:verification:worker-health`;

export function verificationRuntimeSettings() {
  const env = config();
  return {
    smtpEnabled: env.EMAIL_VERIFY_SMTP_ENABLED,
    reacherConfigured: !!env.REACHER_URL,
    catchAllProbeEnabled: env.EMAIL_VERIFY_CATCH_ALL_ENABLED,
    mailFromConfigured: !!env.EMAIL_VERIFY_MAIL_FROM,
    dnsTimeoutMs: env.EMAIL_VERIFY_DNS_TIMEOUT_MS,
    dnsCacheTtlSeconds: env.EMAIL_VERIFY_DNS_CACHE_TTL_SECONDS,
    smtpTimeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS,
    concurrency: env.EMAIL_VERIFY_WORKER_CONCURRENCY,
    perDomainPerMinute: env.EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE,
    globalPerMinute: env.EMAIL_VERIFY_GLOBAL_PER_MINUTE,
  };
}

export function verificationEmailKey(email: string) {
  const syntax = validateEmailSyntax(email);
  return syntax.normalizedEmail.toLowerCase();
}

type BackupContext = { previousEmail: string; previousCheckedAt: string };

export async function createVerification(workspaceId: string, email: string, opts: { batchId?: string; leadId?: string; force?: boolean; backup?: BackupContext } = {}) {
  const normalized = verificationEmailKey(email);
  const ws = await db().workspace.findUnique({ where: { id: workspaceId }, select: { settings: true } });
  const workspaceSettings = readSettings(ws?.settings);
  const dictionaries = await verificationDictionaries(workspaceId, workspaceSettings.verificationSmtpProbeEnabled, workspaceSettings.verificationSmtpMailFrom);
  // Serialize identical requests so retries and concurrent clients reuse the same queued row.
  // PostgreSQL transaction-scoped advisory locks do not add schema constraints or alter history.
  const lockKey = opts.batchId
    ? `email-verification:batch:${workspaceId}:${opts.batchId}:${normalized}`
    : `email-verification:request:${workspaceId}:${opts.leadId ?? ''}:${normalized}`;
  return db().$transaction(async (tx) => {
    // Prisma raw-query APIs must return a decodable value; PostgreSQL advisory locks
    // return void, so force the lock in a materialized CTE and select an integer.
    await tx.$queryRaw`WITH verification_lock AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))) SELECT 1 FROM verification_lock`;
    if (opts.batchId) {
      const existing = await tx.emailVerification.findFirst({ where: { workspaceId, batchId: opts.batchId, email: normalized, provider: 'first-party-dns' } });
      if (existing) return { id: existing.id, status: existing.result, cached: !['queued', 'processing'].includes(existing.rawResult ?? ''), details: existing.details };
    } else {
      const pending = await tx.emailVerification.findFirst({ where: { workspaceId, email: normalized, provider: 'first-party-dns', rawResult: { in: ['queued', 'processing'] }, ...(opts.backup ? { details: { path: ['backup'], equals: opts.backup } } : {}), ...(opts.leadId ? { leadId: opts.leadId } : { leadId: null }) }, orderBy: { createdAt: 'desc' } });
      if (pending) return { id: pending.id, status: pending.result, cached: false, details: pending.details };
    }
    const cached = await tx.emailVerification.findFirst({
      where: { workspaceId, email: normalized, provider: 'first-party-dns', expiresAt: { gt: new Date() }, ...(opts.leadId ? { leadId: opts.leadId } : { leadId: null }) },
      orderBy: { createdAt: 'desc' },
    });
    const shouldRecheckPrimary = cached && opts.leadId && BACKUP_EMAIL_RESULTS.some(status => status === cached.result)
      && await tx.lead.count({ where: { id: opts.leadId, workspaceId, emailNormalized: normalized, secondaryEmail: { not: null } } });
    const currentCached = !shouldRecheckPrimary && cached && (cached.details as { datasetVersion?: string } | null)?.datasetVersion === dictionaries.datasetVersion ? cached : null;
    if (currentCached && !opts.batchId && !opts.force) {
      const details = currentCached.details as { evidenceAt?: string; checkedAt?: string } | null;
      const evidenceAt = new Date(details?.evidenceAt ?? details?.checkedAt ?? currentCached.createdAt);
      if (opts.leadId && !opts.backup && Number.isFinite(evidenceAt.getTime())) {
        await tx.lead.updateMany({
          where: { id: opts.leadId, workspaceId, emailNormalized: normalized, status: { notIn: ['BOUNCED', 'UNSUBSCRIBED'] },
            OR: [{ emailVerifiedAt: null }, { emailVerifiedAt: { lt: evidenceAt } }] },
          data: { emailVerificationStatus: currentCached.result, emailVerifiedAt: evidenceAt },
        });
      }
      return { id: currentCached.id, status: currentCached.result, cached: true, details: currentCached.details };
    }
    // A forced re-check ("Retry verification") must run a fresh probe, so it never copies a cached result into the batch.
    if (currentCached && opts.batchId && !opts.force) {
      const copy = await tx.emailVerification.create({ data: { workspaceId, batchId: opts.batchId, email: normalized, provider: 'first-party-dns', result: currentCached.result, rawResult: currentCached.rawResult, details: currentCached.details as Prisma.InputJsonValue, expiresAt: currentCached.expiresAt, ...(opts.leadId ? { leadId: opts.leadId } : {}) } });
      return { id: copy.id, status: copy.result, cached: true, details: copy.details };
    }
    const row = await tx.emailVerification.create({ data: {
      workspaceId, email: normalized, provider: 'first-party-dns', result: 'PENDING',
      rawResult: 'queued', details: { state: 'QUEUED', originalEmail: email, ...(opts.backup ? { backup: opts.backup } : {}), ...(opts.force ? { manualRetry: true } : {}) },
      ...(opts.batchId ? { batchId: opts.batchId } : {}), ...(opts.leadId ? { leadId: opts.leadId } : {}),
    } });
    return { id: row.id, status: row.result, cached: false, details: row.details };
  });
}

export const SENDER_IP_BLOCKED_REASON = 'The recipient server refused the verification server itself because its IP address is on a blocklist (for example Spamhaus PBL, which lists home and dynamic IPs). This says nothing about the mailbox. Run the worker from a server with a clean static IP, reverse DNS and outbound port 25.';

/** True when a 5xx SMTP reply rejects the probing server's IP (blocklist/reputation), not the recipient address. */
export function isSenderIpBlocked(response?: string): boolean {
  return !!response && /spamhaus|blocked using|block ?list|black ?list|dynamic reputation|listed by pbl|client host .* (?:blocked|rejected)|poor reputation|sender ip|ip .*(?:blocked|listed)/i.test(response);
}

/** The uploaded CSV row kept with each result, so exports can return the customer's own columns. Never dropped. */
export function sourceColumns(details: unknown): Record<string, unknown> {
  const d = (details ?? {}) as Record<string, unknown>;
  return { ...(d.originalEmail !== undefined ? { originalEmail: d.originalEmail } : {}), ...(d.originalRow !== undefined ? { originalRow: d.originalRow } : {}), ...(d.sourceRow !== undefined ? { sourceRow: d.sourceRow } : {}), ...(d.backup !== undefined ? { backup: d.backup } : {}) };
}

export const SERVER_PORT_25_BLOCKED = 'The worker could not reach either the recipient MX or the configured sender-domain MX on port 25. Check outbound port 25 and mail-server reachability from the worker host.';
const EGRESS_KEY = 'email-verify-egress';

/**
 * Whether this server can open SMTP connections at all, tested against the verification sender's own mail server
 * and remembered for 10 minutes. A failed connection to a prospect's server is only worth retrying when the
 * server's own outbound port 25 works; otherwise every retry fails the same way for hours.
 */
export async function smtpEgressAvailable(mailFrom: string, timeoutMs: number) {
  const key = `${EGRESS_KEY}:${mailFrom.slice(mailFrom.lastIndexOf('@') + 1).toLowerCase()}`;
  const known = await redis().get(key).catch(() => null);
  if (known !== null) return known === '1';
  const check = await diagnoseSmtpConnectivity(mailFrom, { enabled: true, timeoutMs });
  // DNS or configuration problems say nothing about the network: keep the normal retries in that case.
  const available = check.status !== 'UNAVAILABLE';
  await redis().set(key, available ? '1' : '0', 'EX', 600).catch(() => undefined);
  return available;
}

export function classifyVerification(check: EmailCheck, transientFailure: boolean, hardBounce: boolean) {
  if (hardBounce || check.primaryStatus === 'INVALID') return 'INVALID';
  if (check.primaryStatus === 'CATCH_ALL') return 'CATCH_ALL';
  if (transientFailure) return 'TEMPORARY_FAILURE';
  if (check.attributes.disposable || check.attributes.roleBased) return 'RISKY';
  return check.primaryStatus;
}

export async function processFirstPartyVerification(workspaceId: string, verificationId: string, attempt = 1) {
  const row = await db().emailVerification.findFirst({ where: { id: verificationId, workspaceId, provider: 'first-party-dns' } });
  if (!row) return { skipped: 'verification record not found' };
  const workspace = await db().workspace.findUnique({ where: { id: workspaceId }, select: { settings: true } });
  const workspaceSettings = readSettings(workspace?.settings);

  // BullMQ can redeliver a job after a worker disappears while the row is processing.
  if (row.rawResult !== 'queued' && !(row.rawResult === 'processing' && attempt > row.step)) return { skipped: 'already processed' };
  if (row.batchId) {
    const batch = await db().emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId }, select: { status: true } });
    if (batch?.status === 'PAUSED' || batch?.status === 'CANCELLED') {
      if (row.rawResult === 'processing') await releaseFirstPartyVerification(workspaceId, row.id);
      return { skipped: `batch ${batch.status.toLowerCase()}` };
    }
  }
  const claim = await db().emailVerification.updateMany({
    where: { id: row.id, workspaceId, provider: 'first-party-dns', rawResult: row.rawResult, step: row.step },
    data: { rawResult: 'processing', result: 'PENDING', step: attempt, details: { ...(row.details as Record<string, unknown>), state: 'PROCESSING', attempt, processingAt: new Date().toISOString() } },
  });
  if (!claim.count) return { skipped: 'another worker claimed this verification' };
  const startedAt = Date.now();
  const env = config();
  const dictionaries = await verificationDictionaries(workspaceId, workspaceSettings.verificationSmtpProbeEnabled, workspaceSettings.verificationSmtpMailFrom);
  const { manualRetry, originalEmail } = (row.details ?? {}) as { manualRetry?: boolean; originalEmail?: string };
  const address = originalEmail && verificationEmailKey(originalEmail) === row.email ? originalEmail : row.email;
  const result = await inspectEmail(address, undefined, env.EMAIL_VERIFY_DNS_TIMEOUT_MS, dictionaries, manualRetry ? 0 : env.EMAIL_VERIFY_DNS_CACHE_TTL_SECONDS);
  const mailFrom = workspaceSettings.verificationSmtpMailFrom || env.EMAIL_VERIFY_MAIL_FROM;
  let controlResult: SmtpResult | undefined;
  let transientFailure = result.dns.status === 'DNS_ERROR';
  const useReacher = workspaceSettings.verificationEngine === 'reacher';
  const reacher = useReacher ? reacherClientConfig() : null;
  if (reacher && result.syntax.valid && result.dns.mx.length) {
    // Reacher asks the mail server itself (including its own catch-all check), so the built-in probe is skipped.
    result.engine = 'reacher';
    // Pace to Reacher's own limit, and stay polite to each recipient domain. Waiting does not use up an attempt.
    const [domainLimit, globalLimit] = await Promise.all([rateLimit(`email-verify-smtp-domain:${result.domain}`, env.EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE, 60), rateLimit('email-verify-reacher-global', reacher.perMinute, 60)]);
    if (!domainLimit.allowed || !globalLimit.allowed) throw new JobThrottledError('Verification speed limit reached; waiting for the next minute', throttleDelayMs(Math.max(domainLimit.allowed ? 0 : domainLimit.resetSec, globalLimit.allowed ? 0 : globalLimit.resetSec)));
    try {
      const verdict = await checkWithReacher(result.normalizedEmail, reacher,
        { fromEmail: mailFrom, helloName: env.REACHER_HELLO_NAME });
      result.smtp = verdict.smtp;
      if (verdict.catchAll) result.catchAll = verdict.catchAll;
      result.primaryStatus = verdict.status;
      result.reacher = verdict.evidence;
      transientFailure ||= verdict.transient;
    } catch (e) {
      if (!(e instanceof ReacherServiceError)) throw e;
      if (e.status === 429) throw new JobThrottledError(`Reacher speed limit reached; waiting ${e.retryAfterSeconds ?? 30}s`, throttleDelayMs(e.retryAfterSeconds ?? 30, 5_000));
      // The service failed, not the mailbox: keep the address waiting and retry on the normal schedule.
      result.smtp = { classification: 'SMTP_UNAVAILABLE', durationMs: 0, reason: `Reacher: ${e.message}` };
      result.primaryStatus = 'UNKNOWN';
      transientFailure = true;
    }
    result.limitations = [
      'Checked by the self-hosted Reacher service; VALID means the mail server accepted this mailbox and rejected a random address at the same domain',
      'SMTP status does not prove deliverability or inbox placement',
      'No DATA command or email delivery was performed',
    ];
  } else if (useReacher && result.syntax.valid && result.dns.mx.length) {
    result.engine = 'reacher';
    result.smtp = { classification: 'DISABLED', reason: 'Reacher is selected in workspace settings, but REACHER_URL is not set on the server' };
  } else if (result.syntax.valid && result.dns.mx.length && workspaceSettings.verificationSmtpProbeEnabled && env.EMAIL_VERIFY_SMTP_ENABLED && mailFrom) {
    result.engine = 'builtin';
    const release = await acquireLock(`email-verify-domain:${result.domain}`, 300_000, { renewEveryMs: 30_000 });
    if (!release) throw new Error('SMTP domain cooldown is active; retry later');
    try {
      const mx = result.dns.mx.flatMap((m) => m.addresses.slice(0, 2).map((address) => ({ exchange: m.exchange, priority: m.priority, addresses: [address] }))).slice(0, 4);
      const claimSmtpProbe = async () => {
        const [domainLimit, globalLimit] = await Promise.all([rateLimit(`email-verify-smtp-domain:${result.domain}`, env.EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE, 60), rateLimit('email-verify-smtp-global', env.EMAIL_VERIFY_GLOBAL_PER_MINUTE, 60)]);
        return { allowed: domainLimit.allowed && globalLimit.allowed, resetSec: Math.max(domainLimit.resetSec, globalLimit.resetSec) };
      };
      const claim = await claimSmtpProbe();
      if (!claim.allowed) throw new JobThrottledError('Verification speed limit reached; waiting for the next minute', throttleDelayMs(claim.resetSec));
      // Catch-all check: a random address at the same domain, asked in the SAME SMTP session right after the target.
      const controlAddress = env.EMAIL_VERIFY_CATCH_ALL_ENABLED ? `emn-control-${randomUUID().replace(/-/g, '').slice(0, 20)}@${result.domain}` : undefined;
      const catchAllKey = `email-verify:catch-all:${dictionaries.datasetVersion}:${result.domain}`;
      const cachedMx = controlAddress && !manualRetry ? await redis().get(catchAllKey) : null;
      const probed = await probeRecipientSmtp({ email: result.normalizedEmail, domain: result.domain, mx }, {
        enabled: true, mailFrom, timeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS, controlEmail: controlAddress, cachedCatchAllMx: cachedMx ?? undefined,
      });
      const { control, ...target } = probed;
      result.smtp = (target.code ?? 0) >= 500 && isSenderIpBlocked(target.response)
        ? { ...target, classification: 'POLICY_REJECTION', reason: SENDER_IP_BLOCKED_REASON }
        : target;
      if (['CONNECTION_TIMEOUT', 'CONNECTION_REFUSED', 'CONNECTION_RESET', 'SMTP_UNAVAILABLE'].includes(target.classification)
        && !await smtpEgressAvailable(mailFrom, env.EMAIL_VERIFY_SMTP_TIMEOUT_MS)) {
        // Finish now with UNKNOWN and the reason instead of retrying for hours: the next attempts cannot succeed.
        result.smtp = { ...target, classification: 'SMTP_UNAVAILABLE', reason: SERVER_PORT_25_BLOCKED };
      }
      if (controlAddress && target.classification === 'ACCEPTED_BUT_UNCONFIRMED') {
        controlResult = control ?? { classification: 'INCONCLUSIVE', durationMs: 0, reason: 'The server ended the session before the control recipient was checked' };
        const c = controlResult.classification;
        if (target.mx && c === 'ACCEPTED_BUT_UNCONFIRMED' && !controlResult.cached) {
          await redis().set(catchAllKey, target.mx, 'EX', env.EMAIL_VERIFY_CATCH_ALL_TTL_DAYS * 86_400).catch(() => undefined);
        } else if (target.mx === cachedMx && c === 'USER_UNKNOWN') {
          await redis().del(catchAllKey).catch(() => undefined);
        }
        result.catchAll = {
          status: c === 'ACCEPTED_BUT_UNCONFIRMED' ? 'SUSPECTED' : c === 'USER_UNKNOWN' ? 'NOT_CATCH_ALL' : 'UNKNOWN',
          reason: c === 'ACCEPTED_BUT_UNCONFIRMED' ? (controlResult.cached ? 'This MX previously accepted a randomized address (cached catch-all evidence)' : 'This MX accepted a randomized address (suspected catch-all)')
            : c === 'USER_UNKNOWN' ? 'A random address at this domain was rejected, so the server checks recipients'
            : `Control result was ${c}${controlResult.response ? ` (${controlResult.response.slice(0, 160)})` : controlResult.reason ? ` (${controlResult.reason})` : ''}`,
          controlClassification: c,
          ...(controlResult.response ? { controlResponse: controlResult.response.slice(0, 300) } : {}),
          ...(controlResult.reason ? { controlReason: controlResult.reason } : {}),
        };
      }
      result.primaryStatus = classifyMailboxEvidence(result.smtp, controlResult);
      result.limitations = [
        'SMTP acceptance alone does not prove mailbox existence; VALID requires an accepted recipient plus rejection of a randomized control address',
        ...(result.primaryStatus === 'CATCH_ALL' ? ['A randomized control address was also accepted; CATCH_ALL is suspected from one probe'] : []),
        'SMTP status does not prove deliverability or inbox placement',
        'No DATA command or email delivery was performed',
      ];
      const transient = ['TEMPORARY_FAILURE','GREYLISTED','CONNECTION_TIMEOUT','CONNECTION_RESET'];
      // Retry later both when the target got a temporary answer and when the target was accepted but the catch-all
      // control could not be answered (temporary/greylisted/dropped): otherwise the address is stuck at UNKNOWN.
      transientFailure ||= transient.includes(result.smtp.classification)
        || !!(controlResult && [...transient, 'SMTP_UNAVAILABLE', 'INCONCLUSIVE'].includes(controlResult.classification));
    } finally { await release(); }
  } else {
    const reason = !workspaceSettings.verificationSmtpProbeEnabled
      ? 'Enable SMTP probing in this workspace verification settings'
      : !env.EMAIL_VERIFY_SMTP_ENABLED
        ? 'SMTP probing is disabled by the server configuration'
        : !mailFrom
          ? 'Set a verification sender address in this workspace settings or EMAIL_VERIFY_MAIL_FROM on the server'
          : 'SMTP recipient probing requires a valid MX record';
    result.smtp = { classification: 'DISABLED', reason };
  }
  const method = result.smtp?.classification === 'DISABLED' ? 'DNS' : 'SMTP';
  if (transientFailure && attempt < 4) {
    const delay = env.EMAIL_VERIFY_RETRY_DELAYS_MS[attempt - 1];
    const classification = controlResult?.classification ?? result.smtp?.classification;
    const responseReason = controlResult?.reason ?? result.smtp?.reason;
    const retryReason = result.dns.error ?? `Temporary mail server result (${classification})${responseReason ? `: ${responseReason}` : ''}`;
    await db().$transaction(async (tx) => {
      const updated = await tx.emailVerification.updateMany({
        where: { id: row.id, workspaceId, rawResult: 'processing', step: attempt },
        data: { rawResult: 'queued', details: {
          ...result, ...sourceColumns(row.details), state: 'RETRYING', attempt, maxAttempts: 4,
          retryReason, nextRetryAt: new Date(Date.now() + delay).toISOString(),
        } },
      });
      if (updated.count) await tx.emailVerificationAttempt.create({ data: {
        verificationId: row.id, attempt, method, evidence: result, durationMs: Date.now() - startedAt,
      } });
    });
    throw new Error(`${retryReason}; scheduled retry ${attempt + 1}`);
  }
  const [suppression, lead] = await Promise.all([
    isSuppressed(workspaceId, row.email),
    db().lead.findFirst({ where: { workspaceId, emailNormalized: row.email }, select: { status: true } }),
  ]);
  const internalSignals = [
    ...(suppression.suppressed ? [`Suppressed in this workspace (${suppression.reason ?? 'suppressed'})`] : []),
    ...(lead?.status === 'BOUNCED' ? ['This workspace has a prior bounce for the address'] : []),
  ];
  result.risk = calculateEmailRisk(result, internalSignals);
  const classification = classifyVerification(result, transientFailure, lead?.status === 'BOUNCED' || suppression.reason === 'HARD_BOUNCE');
  const ttlDays = classification === 'VALID' ? env.EMAIL_VERIFY_VALID_TTL_DAYS
    : classification === 'CATCH_ALL' ? env.EMAIL_VERIFY_CATCH_ALL_TTL_DAYS
      : classification === 'INVALID' ? workspaceSettings.verificationFreshnessDays : env.EMAIL_VERIFY_UNCERTAIN_TTL_DAYS;
  const cacheMs = Math.min(ttlDays, workspaceSettings.verificationFreshnessDays) * 86_400_000;
  const checkedAt = new Date();
  const evidenceStrength = classification === 'VALID' || classification === 'INVALID' ? 'STRONG'
    : classification === 'CATCH_ALL' || classification === 'RISKY' ? 'LIMITED' : 'INCONCLUSIVE';
  const infrastructure = method === 'SMTP' ? await db().verifierHealthRun.findFirst({
    where: { workspaceId, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
    orderBy: { createdAt: 'desc' }, select: { id: true, status: true, createdAt: true },
  }) : null;
  const stored = {
    ...result, primaryStatus: classification, evidenceStrength, verificationMethod: method,
    ...sourceColumns(row.details), state: 'COMPLETE', checkedAt: checkedAt.toISOString(), evidenceAt: new Date(startedAt).toISOString(),
  };
  await db().$transaction(async (tx) => {
    const updated = await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: 'processing', step: attempt }, data: {
      result: classification, rawResult: JSON.stringify(stored), details: stored, expiresAt: new Date(Date.now() + cacheMs),
    } });
    if (!updated.count) return;
    await tx.emailVerificationAttempt.create({ data: {
      verificationId: row.id, attempt, method,
      evidence: { ...result, ...(infrastructure ? { infrastructure: { ...infrastructure, createdAt: infrastructure.createdAt.toISOString() } } : {}) }, durationMs: Date.now() - startedAt,
    } });
    const linkedLeadId = row.leadId ?? (await tx.lead.findUnique({ where: { workspaceId_emailNormalized: { workspaceId, emailNormalized: row.email } }, select: { id: true } }))?.id;
    if (linkedLeadId) {
      await tx.lead.updateMany({ where: { id: linkedLeadId, workspaceId, emailNormalized: row.email, status: { notIn: ['BOUNCED', 'UNSUBSCRIBED'] }, OR: [{ emailVerifiedAt: null }, { emailVerifiedAt: { lt: new Date(startedAt) } }] }, data: { emailVerificationStatus: classification, emailVerifiedAt: new Date(startedAt) } });
      if (!row.leadId) await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, leadId: null }, data: { leadId: linkedLeadId } });
    }
    if (row.batchId) {
      const batch = await tx.emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId } });
      if (batch && batch.status !== 'CANCELLED') {
        await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { processed: { increment: 1 }, ...(['INGESTING','PAUSED','CANCELLED','FAILED_IMPORT'].includes(batch.status) ? {} : { status: 'PROCESSING' }) } });
        const current = await tx.emailVerificationBatch.findUnique({ where: { id: batch.id }, select: { processed: true, total: true, status: true } });
        if (current && !['INGESTING','PAUSED','CANCELLED','FAILED_IMPORT'].includes(current.status) && current.processed >= current.total) await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
      }
    }
  });
  return { id: row.id, result: classification, details: stored };
}

export async function checkFirstPartyBackup(workspaceId: string, verificationId: string) {
  const row = await db().emailVerification.findFirst({
    where: { id: verificationId, workspaceId, provider: 'first-party-dns' },
    select: { id: true, email: true, leadId: true, result: true, details: true },
  });
  if (!row?.leadId) return;
  const details = row.details as { state?: string; checkedAt?: string; evidenceAt?: string; backup?: BackupContext } | null;
  const evidenceAt = details?.evidenceAt ?? details?.checkedAt;
  if (details?.state !== 'COMPLETE' || !evidenceAt) return;
  if (details.backup) {
    if (row.result === 'VALID') {
      await promoteVerifiedBackup(workspaceId, row.leadId, details.backup.previousEmail, row.email, new Date(details.backup.previousCheckedAt), new Date(evidenceAt));
    }
    return;
  }
  if (!BACKUP_EMAIL_RESULTS.some(status => status === row.result)) return;
  const candidate = await findBackupCandidate(workspaceId, row.leadId, row.email);
  if (!candidate || candidate.checkedAt.toISOString() !== evidenceAt) return;
  const check = await createVerification(workspaceId, candidate.backup, {
    leadId: row.leadId, backup: { previousEmail: row.email, previousCheckedAt: evidenceAt },
  });
  if (check.cached) {
    const evidence = check.details as { state?: string; checkedAt?: string; evidenceAt?: string } | null;
    const backupEvidenceAt = evidence?.evidenceAt ?? evidence?.checkedAt;
    if (check.status === 'VALID' && evidence?.state === 'COMPLETE' && backupEvidenceAt) {
      await promoteVerifiedBackup(workspaceId, row.leadId, row.email, candidate.backup, candidate.checkedAt, new Date(backupEvidenceAt));
    }
    return;
  }
  await enqueue(QUEUES.verify, 'verify.address', {
    workspaceId, verificationId: check.id,
  }, { jobId: `fpv-${check.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
}

export async function releaseFirstPartyVerification(workspaceId: string, verificationId: string) {
  await db().$transaction(async (tx) => {
    const row = await tx.emailVerification.findFirst({ where: { id: verificationId, workspaceId, provider: 'first-party-dns', rawResult: 'processing' }, select: { id: true, batchId: true, details: true } });
    if (!row) return;
    const batch = row.batchId ? await tx.emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId }, select: { status: true } }) : null;
    const cancelled = batch?.status === 'CANCELLED';
    await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: 'processing' }, data: {
      rawResult: cancelled ? 'cancelled' : 'queued',
      details: { ...(row.details as Record<string, unknown>), state: cancelled ? 'CANCELLED' : 'QUEUED', ...(cancelled ? {} : { recoveredAt: new Date().toISOString() }) },
    } });
  });
}

export async function failFirstPartyVerification(workspaceId: string, verificationId: string, error: string) {
  const safe = error.replace(/[\r\n\t]+/g, ' ').slice(0, 160) || 'Verification failed';
  const checkedAt = new Date();
  const expiresAt = new Date(checkedAt.getTime() + config().EMAIL_VERIFY_UNCERTAIN_TTL_DAYS * 86_400_000);
  await db().$transaction(async (tx) => {
    const row = await tx.emailVerification.findFirst({ where: { id: verificationId, workspaceId, provider: 'first-party-dns', rawResult: { in: ['queued', 'processing'] } }, select: { id: true, batchId: true, details: true, step: true, email: true, createdAt: true } });
    if (!row) return;
    const failed = await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: { in: ['queued', 'processing'] } }, data: { rawResult: 'failed', result: 'TEMPORARY_FAILURE', expiresAt, details: { ...sourceColumns(row.details), state: 'FAILED', error: safe, checkedAt: checkedAt.toISOString() } as Prisma.InputJsonValue } });
    if (!failed.count) return;
    await tx.emailVerificationAttempt.create({ data: {
      verificationId: row.id, attempt: row.step, method: 'WORKER', evidence: { error: safe }, durationMs: 0,
    } });
    await tx.lead.updateMany({
      where: { workspaceId, emailNormalized: row.email, status: { notIn: ['BOUNCED', 'UNSUBSCRIBED'] },
        OR: [{ emailVerifiedAt: null }, { emailVerifiedAt: { lt: row.createdAt } }],
      },
      data: { emailVerificationStatus: 'TEMPORARY_FAILURE', emailVerifiedAt: row.createdAt },
    });
    if (row.batchId) {
      const batch = await tx.emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId } });
      if (!batch || batch.status === 'CANCELLED') return;
      await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { processed: { increment: 1 } } });
      const current = await tx.emailVerificationBatch.findUnique({ where: { id: batch.id }, select: { processed: true, total: true } });
      if (current && batch.status !== 'INGESTING' && batch.status !== 'FAILED_IMPORT' && current.processed >= current.total) await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'COMPLETED_WITH_ERRORS', completedAt: new Date() } });
    }
  });
}
