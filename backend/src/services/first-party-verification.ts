import { calculateEmailRisk, inspectEmail, validateEmailSyntax } from '../../../integrations/src/email-verification.js';
import { db, Prisma } from '../core/db.js';
import { config } from '../core/config.js';
import { acquireLock, redis } from '../core/redis.js';
import { rateLimit } from '../core/redis.js';
import { classifyMailboxEvidence, diagnoseSmtpConnectivity, probeRecipientSmtp, type SmtpResult } from '../../../integrations/src/email-verification-smtp.js';
import { randomUUID } from 'node:crypto';
import { isSuppressed } from './compliance.js';
import { verificationDictionaries } from './email-verification-datasets.js';
import { readSettings } from './workspace.js';

export async function createVerification(workspaceId: string, email: string, opts: { batchId?: string; leadId?: string; force?: boolean } = {}) {
  const input = email.trim().normalize('NFC');
  const syntax = validateEmailSyntax(input);
  const normalized = (syntax.valid ? syntax.normalizedEmail : input).toLowerCase();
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
      if (existing) return { id: existing.id, status: existing.result, cached: existing.rawResult !== 'queued', details: existing.details };
    } else {
      const pending = await tx.emailVerification.findFirst({ where: { workspaceId, email: normalized, provider: 'first-party-dns', rawResult: 'queued', ...(opts.leadId ? { leadId: opts.leadId } : { leadId: null }) }, orderBy: { createdAt: 'desc' } });
      if (pending) return { id: pending.id, status: pending.result, cached: false, details: pending.details };
    }
    const cached = await tx.emailVerification.findFirst({
      where: { workspaceId, email: normalized, provider: 'first-party-dns', expiresAt: { gt: new Date() }, ...(opts.leadId ? { leadId: opts.leadId } : { leadId: null }) },
      orderBy: { createdAt: 'desc' },
    });
    const currentCached = cached && (cached.details as { datasetVersion?: string } | null)?.datasetVersion === dictionaries.datasetVersion ? cached : null;
    if (currentCached && !opts.batchId && !opts.force) return { id: currentCached.id, status: currentCached.result, cached: true, details: currentCached.details };
    // A forced re-check ("Retry verification") must run a fresh probe, so it never copies a cached result into the batch.
    if (currentCached && opts.batchId && !opts.force) {
      const copy = await tx.emailVerification.create({ data: { workspaceId, batchId: opts.batchId, email: normalized, provider: 'first-party-dns', result: currentCached.result, rawResult: currentCached.rawResult, details: currentCached.details as Prisma.InputJsonValue, expiresAt: currentCached.expiresAt, ...(opts.leadId ? { leadId: opts.leadId } : {}) } });
      return { id: copy.id, status: copy.result, cached: true, details: copy.details };
    }
    const row = await tx.emailVerification.create({ data: {
      workspaceId, email: normalized, provider: 'first-party-dns', result: 'UNKNOWN',
      rawResult: 'queued', details: { state: 'QUEUED' },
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
  return { ...(d.originalRow !== undefined ? { originalRow: d.originalRow } : {}), ...(d.sourceRow !== undefined ? { sourceRow: d.sourceRow } : {}) };
}

export const SERVER_PORT_25_BLOCKED = 'This server cannot connect to mail servers on port 25 (many hosting providers block it), so mailbox checks cannot run. Ask your host to open outbound port 25, or switch Email verification to an external provider.';
const EGRESS_KEY = 'email-verify-egress';

/**
 * Whether this server can open SMTP connections at all, tested against the verification sender's own mail server
 * and remembered for 10 minutes. A failed connection to a prospect's server is only worth retrying when the
 * server's own outbound port 25 works; otherwise every retry fails the same way for hours.
 */
export async function smtpEgressAvailable(mailFrom: string, timeoutMs: number) {
  const known = await redis().get(EGRESS_KEY).catch(() => null);
  if (known !== null) return known === '1';
  const check = await diagnoseSmtpConnectivity(mailFrom, { enabled: true, timeoutMs });
  // DNS or configuration problems say nothing about the network: keep the normal retries in that case.
  const available = check.status !== 'UNAVAILABLE';
  await redis().set(EGRESS_KEY, available ? '1' : '0', 'EX', 600).catch(() => undefined);
  return available;
}

export async function processFirstPartyVerification(workspaceId: string, verificationId: string, attempt = 1) {
  const row = await db().emailVerification.findFirst({ where: { id: verificationId, workspaceId, provider: 'first-party-dns' } });
  if (!row) return { skipped: 'verification record not found' };
  const workspace = await db().workspace.findUnique({ where: { id: workspaceId }, select: { settings: true } });
  const workspaceSettings = readSettings(workspace?.settings);
  const cacheMs = workspaceSettings.verificationFreshnessDays * 86_400_000;
  // BullMQ can redeliver a job after a worker disappears while the row is processing.
  if (row.rawResult !== 'queued' && !(row.rawResult === 'processing' && attempt > 1)) return { skipped: 'already processed' };
  if (row.batchId) {
    const batch = await db().emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId }, select: { status: true } });
    if (batch?.status === 'PAUSED' || batch?.status === 'CANCELLED') {
      if (row.rawResult === 'processing') await releaseFirstPartyVerification(workspaceId, row.id);
      return { skipped: `batch ${batch.status.toLowerCase()}` };
    }
  }
  const claim = await db().emailVerification.updateMany({
    where: { id: row.id, workspaceId, provider: 'first-party-dns', rawResult: row.rawResult },
    data: { rawResult: 'processing', step: attempt, details: { ...(row.details as Record<string, unknown>), state: 'PROCESSING', attempt, processingAt: new Date().toISOString() } },
  });
  if (!claim.count) return { skipped: 'another worker claimed this verification' };
  const result = await inspectEmail(row.email, undefined, 2500, await verificationDictionaries(workspaceId, workspaceSettings.verificationSmtpProbeEnabled, workspaceSettings.verificationSmtpMailFrom));
  const env = config();
  const mailFrom = workspaceSettings.verificationSmtpMailFrom || env.EMAIL_VERIFY_MAIL_FROM;
  let controlResult: SmtpResult | undefined;
  if (result.syntax.valid && result.dns.mx.length && workspaceSettings.verificationSmtpProbeEnabled && env.EMAIL_VERIFY_SMTP_ENABLED && mailFrom) {
    const release = await acquireLock(`email-verify-domain:${result.domain}`, 300_000);
    if (!release) throw new Error('SMTP domain cooldown is active; retry later');
    try {
      const mx = result.dns.mx.flatMap((m) => m.addresses.slice(0, 2).map((address) => ({ exchange: m.exchange, priority: m.priority, addresses: [address] }))).slice(0, 4);
      const claimSmtpProbe = async () => {
        const [domainLimit, globalLimit] = await Promise.all([rateLimit(`email-verify-smtp-domain:${result.domain}`, env.EMAIL_VERIFY_PER_DOMAIN_PER_MINUTE, 60), rateLimit('email-verify-smtp-global', env.EMAIL_VERIFY_GLOBAL_PER_MINUTE, 60)]);
        return domainLimit.allowed && globalLimit.allowed;
      };
      if (!await claimSmtpProbe()) throw new Error('SMTP verification rate limit reached; retry scheduled');
      // Catch-all check: a random address at the same domain, asked in the SAME SMTP session right after the target.
      const controlAddress = env.EMAIL_VERIFY_CATCH_ALL_ENABLED ? `emn-control-${randomUUID().replace(/-/g, '').slice(0, 20)}@${result.domain}` : undefined;
      const probed = await probeRecipientSmtp({ email: result.normalizedEmail, domain: result.domain, mx }, { enabled: true, mailFrom, timeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS, controlEmail: controlAddress });
      const { control, ...target } = probed;
      result.smtp = target.classification === 'POLICY_REJECTION' && isSenderIpBlocked(target.response)
        ? { ...target, reason: SENDER_IP_BLOCKED_REASON }
        : target;
      if (['CONNECTION_TIMEOUT', 'CONNECTION_REFUSED', 'CONNECTION_RESET', 'SMTP_UNAVAILABLE'].includes(target.classification)
        && !await smtpEgressAvailable(mailFrom, env.EMAIL_VERIFY_SMTP_TIMEOUT_MS)) {
        // Finish now with UNKNOWN and the reason instead of retrying for hours: the next attempts cannot succeed.
        result.smtp = { ...target, classification: 'SMTP_UNAVAILABLE', reason: SERVER_PORT_25_BLOCKED };
      }
      if (controlAddress && target.classification === 'ACCEPTED_BUT_UNCONFIRMED') {
        controlResult = control ?? { classification: 'INCONCLUSIVE', durationMs: 0, reason: 'The server ended the session before the control recipient was checked' };
        const c = controlResult.classification;
        result.catchAll = {
          status: c === 'ACCEPTED_BUT_UNCONFIRMED' ? 'SUSPECTED' : c === 'USER_UNKNOWN' ? 'NOT_CATCH_ALL' : 'UNKNOWN',
          reason: c === 'ACCEPTED_BUT_UNCONFIRMED' ? 'A random address at this domain was also accepted, so the server accepts every address (catch-all)'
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
      if ((transient.includes(result.smtp.classification) || (controlResult && [...transient, 'SMTP_UNAVAILABLE', 'INCONCLUSIVE'].includes(controlResult.classification))) && attempt < 4) {
        const delay = env.EMAIL_VERIFY_RETRY_DELAYS_MS[Math.min(attempt, env.EMAIL_VERIFY_RETRY_DELAYS_MS.length) - 1];
        const retryReason = controlResult && result.smtp.classification === 'ACCEPTED_BUT_UNCONFIRMED'
          ? `The mail server answered for this address but not for the catch-all check (${controlResult.classification})`
          : `The mail server did not give a final answer (${result.smtp.classification})`;
        await db().emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: 'processing' }, data: { rawResult: 'queued', step: attempt, details: {
          ...result, ...sourceColumns(row.details), state: 'RETRYING', attempt, maxAttempts: 4, retryReason, nextRetryAt: new Date(Date.now() + delay).toISOString(),
        } } });
        throw new Error(`Temporary SMTP result ${controlResult && result.smtp.classification === 'ACCEPTED_BUT_UNCONFIRMED' ? `for the catch-all check (${controlResult.classification})` : result.smtp.classification}; scheduled retry ${attempt + 1}`);
      }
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
  const [suppression, lead] = await Promise.all([
    isSuppressed(workspaceId, row.email),
    db().lead.findFirst({ where: { workspaceId, emailNormalized: row.email }, select: { status: true } }),
  ]);
  const internalSignals = [
    ...(suppression.suppressed ? [`Suppressed in this workspace (${suppression.reason ?? 'suppressed'})`] : []),
    ...(lead?.status === 'BOUNCED' ? ['This workspace has a prior bounce for the address'] : []),
  ];
  result.risk = calculateEmailRisk(result, internalSignals);
  const stored = { ...result, ...sourceColumns(row.details), state: 'COMPLETE', checkedAt: new Date().toISOString() };
  await db().$transaction(async (tx) => {
    const updated = await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: 'processing' }, data: {
      result: result.primaryStatus, rawResult: JSON.stringify(stored), details: stored, expiresAt: new Date(Date.now() + cacheMs),
    } });
    if (!updated.count) return;
    const linkedLeadId = row.leadId ?? (await tx.lead.findUnique({ where: { workspaceId_emailNormalized: { workspaceId, emailNormalized: row.email } }, select: { id: true } }))?.id;
    if (linkedLeadId) {
      await tx.lead.updateMany({ where: { id: linkedLeadId, workspaceId }, data: { emailVerificationStatus: result.primaryStatus, emailVerifiedAt: new Date() } });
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
  return { id: row.id, result: result.primaryStatus, details: stored };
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
  await db().$transaction(async (tx) => {
    const row = await tx.emailVerification.findFirst({ where: { id: verificationId, workspaceId, provider: 'first-party-dns', rawResult: { in: ['queued', 'processing'] } }, select: { id: true, batchId: true, details: true } });
    if (!row) return;
    await tx.emailVerification.updateMany({ where: { id: row.id, workspaceId, rawResult: { in: ['queued', 'processing'] } }, data: { rawResult: 'failed', details: { ...sourceColumns(row.details), state: 'FAILED', error: safe } as Prisma.InputJsonValue } });
    if (row.batchId) {
      const batch = await tx.emailVerificationBatch.findFirst({ where: { id: row.batchId, workspaceId } });
      if (!batch || batch.status === 'CANCELLED') return;
      await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { processed: { increment: 1 } } });
      const current = await tx.emailVerificationBatch.findUnique({ where: { id: batch.id }, select: { processed: true, total: true } });
      if (current && batch.status !== 'INGESTING' && batch.status !== 'FAILED_IMPORT' && current.processed >= current.total) await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'COMPLETED_WITH_ERRORS', completedAt: new Date() } });
    }
  });
}
