import { LeadQuerySchema, leadWhere } from '../services/leads.js';
import { Resolver } from 'node:dns/promises';
import { hasRole, type Role } from '../../../shared/src/permissions.js';
import { z } from 'zod';
import { route } from '../http/router.js';
import * as domains from '../services/domains.js';
import * as domainAuth from '../services/domain-auth.js';
import * as enrichment from '../services/enrichment.js';
import { enqueue, QUEUES } from '../core/queues.js';
import { db } from '../core/db.js';
import { AppError, NotFound } from '../core/errors.js';
import * as firstParty from '../services/first-party-verification.js';
import { config, reacherClientConfig } from '../core/config.js';
import { redis } from '../core/redis.js';
import { queue } from '../core/queues.js';
import { validateEmailSyntax } from '../../../integrations/src/email-verification.js';
import { scoreVerificationBenchmark, verificationDeliverabilityReport } from '../services/verification-readiness.js';
import * as verificationDatasets from '../services/email-verification-datasets.js';
import * as verificationCsv from '../services/verification-csv.js';
import multer from 'multer';
import { putTracked, deleteTracked } from '../services/storage-accounting.js';
import { audit } from '../core/audit.js';
import { readSettings } from '../services/workspace.js';
import { getSecret } from '../services/integrations.js';
import { reacherStatus } from '../../../integrations/src/email-verification-reacher.js';

function verificationView<T extends { details: unknown; rawResult?: string | null }>(row: T, role: Role) {
  if (hasRole(role, 'ADMIN') || !row.details || typeof row.details !== 'object') return row;
  const details = structuredClone(row.details) as Record<string, unknown>;
  for (const [key, fields] of [['smtp', ['response']], ['catchAll', ['controlResponse']]] as const) {
    const group = details[key];
    if (group && typeof group === 'object') {
      for (const field of fields) delete (group as Record<string, unknown>)[field];
    }
  }
  if (typeof details.catchAll === 'object' && details.catchAll && (details.catchAll as { status?: string }).status === 'UNKNOWN') {
    (details.catchAll as { reason?: string }).reason = 'The control recipient result was inconclusive';
  }
  const rawResult = row.rawResult?.startsWith('{') ? null : row.rawResult;
  return { ...row, details, ...(row.rawResult === undefined ? {} : { rawResult }) };
}

const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 }, fileFilter: (_req, file, cb) => cb(null, file.originalname.toLowerCase().endsWith('.csv')) }).single('file');
const parseCsvUpload = (ctx: Pick<import('../http/router.js').Ctx, 'req' | 'res'>) => new Promise<void>((resolve, reject) => csvUpload(ctx.req, ctx.res, (e) => e ? reject(e) : resolve()));

route({ method: 'get', path: '/w/:workspaceId/provider-registry', tag: 'Deliverability', summary: 'Registrar / DNS / mailbox-provider capability registry (what is automated vs manual)', auth: 'workspace', role: 'VIEWER', handler: async () => domains.providerRegistry() });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/verification', tag: 'Deliverability', summary: 'Start ownership verification (returns the TXT record to add)', auth: 'workspace', role: 'ADMIN', status: 200, handler: (c) => domains.startVerification(c.workspaceId, c.params.id, c.actor) });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/verification/check', tag: 'Deliverability', summary: 'Check the ownership TXT record', auth: 'workspace', role: 'ADMIN', status: 200, rateLimit: { limit: 30, windowSec: 600, key: 'workspace' }, handler: (c) => domains.checkOwnership(c.workspaceId, c.params.id, c.actor) });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/propagation', tag: 'Deliverability', summary: 'Compare SPF/DMARC/verification across Cloudflare, Google and Quad9 resolvers', auth: 'workspace', role: 'MEMBER', status: 200, rateLimit: { limit: 30, windowSec: 600, key: 'workspace' }, handler: (c) => domains.checkPropagation(c.workspaceId, c.params.id) });
route({ method: 'get', path: '/w/:workspaceId/domains/:id/authentication', tag: 'Deliverability', summary: 'Provider configuration, expected and observed DNS records, per-record results and the domain authentication verdict', auth: 'workspace', role: 'VIEWER', handler: (c) => domainAuth.domainAuthentication(c.workspaceId, c.params.id) });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/dns-requirements', tag: 'Deliverability', summary: 'Add or update one provider DNS requirement (DKIM selector or SPF mechanism) and re-check the domain', auth: 'workspace', role: 'ADMIN', status: 200, body: domainAuth.RequirementInputSchema, handler: (c) => domainAuth.upsertRequirement(c.workspaceId, c.params.id, c.body, c.actor) });
route({ method: 'delete', path: '/w/:workspaceId/domains/:id/dns-requirements/:requirementId', tag: 'Deliverability', summary: 'Remove one provider DNS requirement and re-check the domain', auth: 'workspace', role: 'ADMIN', handler: async (c) => { await domainAuth.removeRequirement(c.workspaceId, c.params.id, c.params.requirementId, c.actor); return { ok: true }; } });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/dns-requirements/defaults', tag: 'Deliverability', summary: 'Record the documented default DNS requirements of a provider (Google Workspace, Microsoft 365)', auth: 'workspace', role: 'ADMIN', status: 200, body: z.object({ provider: z.string().min(1).max(64) }), handler: (c) => domainAuth.applyProviderDefaults(c.workspaceId, c.params.id, c.body.provider, c.actor) });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/dns-requirements/discover', tag: 'Deliverability', summary: 'Read the domain\'s expected DNS records from the provider API, when an adapter for that provider exists', auth: 'workspace', role: 'ADMIN', status: 200, rateLimit: { limit: 20, windowSec: 600, key: 'workspace' }, body: z.object({ provider: z.string().min(1).max(64) }), handler: (c) => domainAuth.discoverRequirements(c.workspaceId, c.params.id, c.body.provider, c.actor) });
route({ method: 'put', path: '/w/:workspaceId/email-accounts/:id/sending-provider', tag: 'Mailboxes', summary: 'Select the sending provider of an SMTP/IMAP mailbox (only that provider\'s DNS records can authenticate it)', auth: 'workspace', role: 'ADMIN', body: domainAuth.SendingProviderSchema, handler: (c) => domainAuth.setMailboxSendingProvider(c.workspaceId, c.params.id, c.body.provider, c.actor) });
route({ method: 'get', path: '/w/:workspaceId/domains/:id/recommended-records', tag: 'Deliverability', summary: 'DNS guidance for the mailbox providers on this domain', auth: 'workspace', role: 'VIEWER', handler: (c) => domains.recommendedRecords(c.workspaceId, c.params.id) });
route({ method: 'post', path: '/w/:workspaceId/domains/:id/dns-records', tag: 'Deliverability', summary: 'Create one DNS record via the connected DNS provider (Cloudflare) — explicit action only', auth: 'workspace', role: 'ADMIN', body: domains.ApplyRecordSchema, handler: (c) => domains.applyRecord(c.workspaceId, c.params.id, c.body, c.actor) });
route({ method: 'get', path: '/w/:workspaceId/domains/:id/zone-records', tag: 'Deliverability', summary: 'Live DNS records of the domain from the connected DNS provider', auth: 'workspace', role: 'ADMIN', handler: (c) => domains.listZoneRecords(c.workspaceId, c.params.id) });
route({ method: 'put', path: '/w/:workspaceId/domains/:id/zone-records/:recordId', tag: 'Deliverability', summary: 'Change one record’s value (refused if it changed since you loaded it; NS/SOA protected); audited', auth: 'workspace', role: 'ADMIN', rateLimit: { limit: 30, windowSec: 600, key: 'workspace' },
  body: domains.EditRecordSchema, handler: (c) => domains.editZoneRecord(c.workspaceId, c.params.id, c.params.recordId, c.body, c.actor) });
route({ method: 'delete', path: '/w/:workspaceId/domains/:id/zone-records/:recordId', tag: 'Deliverability', summary: 'Delete one record after typing its name (NS/SOA protected); audited', auth: 'workspace', role: 'ADMIN', status: 200, rateLimit: { limit: 30, windowSec: 600, key: 'workspace' },
  body: domains.DeleteRecordSchema, handler: (c) => domains.deleteZoneRecord(c.workspaceId, c.params.id, c.params.recordId, c.body, c.actor) });
route({ method: 'patch', path: '/w/:workspaceId/domains/:id/renewal', tag: 'Deliverability', summary: 'Registrar, expiry date and auto-renew (for renewal reminders)', auth: 'workspace', role: 'ADMIN', body: domains.RenewalSchema, handler: (c) => domains.updateRenewal(c.workspaceId, c.params.id, c.body, c.actor) });
route({ method: 'get', path: '/w/:workspaceId/mailbox-health', tag: 'Mailboxes', summary: 'Connection, auth, sync, send/receive, errors, bounces, complaints and DNS per mailbox', auth: 'workspace', role: 'VIEWER', handler: (c) => domains.mailboxHealth(c.workspaceId) });

route({ method: 'post', path: '/w/:workspaceId/leads/:id/verify-waterfall', tag: 'Enrichment', summary: 'Verify one lead using the workspace-selected custom or external mode', auth: 'workspace', role: 'MEMBER', status: 200, rateLimit: { limit: 300, windowSec: 3600, key: 'workspace' }, body: z.object({ force: z.boolean().default(false) }), handler: (c) => enrichment.verifyConfigured(c.workspaceId, c.params.id, { force: c.body.force }) });
route({ method: 'post', path: '/w/:workspaceId/enrichment/verify-bulk', tag: 'Enrichment', summary: 'Queue lead verification for selected IDs or all matching leads', auth: 'workspace', role: 'MEMBER', status: 202,
  body: z.union([
    z.strictObject({ leadIds: z.array(z.string().uuid()).min(1).max(5000), force: z.boolean().default(false) }),
    z.strictObject({ filters: LeadQuerySchema.omit({ page: true, pageSize: true, sort: true, selectedIds: true }).strict(), force: z.boolean().default(false) }),
  ]),
  handler: async (c) => {
    const ids = 'leadIds' in c.body ? c.body.leadIds : undefined;
    const where = 'filters' in c.body ? leadWhere(c.workspaceId, c.body.filters) : { workspaceId: c.workspaceId, id: { in: ids } };
    const [leads, ws] = await Promise.all([
      db().lead.findMany({ where, select: { id: true, emailNormalized: true }, take: 5001, orderBy: { id: 'asc' } }),
      db().workspace.findUniqueOrThrow({ where: { id: c.workspaceId }, select: { settings: true } }),
    ]);
    if (ids && leads.length !== new Set(ids).size) throw NotFound('Lead');
    if (!leads.length) throw new AppError('VALIDATION_FAILED', 'No leads match this selection', 400);
    if (leads.length > 5000) throw new AppError('VALIDATION_FAILED', 'Select up to 5,000 leads per verification batch. Narrow your filters and try again.', 400);
    const settings = readSettings(ws.settings);
    if (settings.emailVerificationMode === 'external') {
      const providers = [...new Set([...settings.verifierOrder, ...(settings.verifierProvider === 'none' ? [] : [settings.verifierProvider])])];
      let configured = false;
      for (const provider of providers) if (await getSecret(c.workspaceId, provider)) { configured = true; break; }
      if (!configured) throw new AppError('PROVIDER_NOT_CONFIGURED', 'External mode is selected, but no verifier API key is configured. Add one under Settings → Integrations, or switch to Custom Verification.', 400);
      for (const l of leads) await enqueue(QUEUES.verify, 'verify.lead', { workspaceId: c.workspaceId, leadId: l.id, force: c.body.force, freshDays: settings.verificationFreshnessDays }, { jobId: `verify-${l.id}-${c.body.force ? 'retry' : 'normal'}-${Math.floor(Date.now() / 600_000)}`, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } });
      return { queued: leads.length, mode: 'external' as const };
    }
    // Custom mode: group the selection into a batch so the user can follow progress on the batch page.
    const batch = await db().emailVerificationBatch.create({ data: { workspaceId: c.workspaceId, createdBy: c.userId, total: leads.length, status: 'PROCESSING', fileName: `Leads selection (${leads.length})` } });
    const rows: Awaited<ReturnType<typeof firstParty.createVerification>>[] = [];
    for (let i = 0; i < leads.length; i += 20) {
      rows.push(...await Promise.all(leads.slice(i, i + 20).map((l) => firstParty.createVerification(c.workspaceId, l.emailNormalized, { batchId: batch.id, leadId: l.id, force: c.body.force }))));
    }
    const cached = rows.filter((v) => v.cached).length;
    const queued = rows.length - cached;
    const done = cached >= leads.length;
    await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { processed: cached, status: done ? 'COMPLETED' : 'PROCESSING', ...(done ? { completedAt: new Date() } : {}) } });
    for (const v of rows) if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId: c.workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
    await audit(c.workspaceId, c.actor, 'email_verification.batch_queued', { type: 'verification_batch', id: batch.id }, { source: 'leads', total: leads.length, queued, cached });
    return { queued, cached, total: leads.length, batchId: batch.id, mode: 'custom' as const };
  } });
route({ method: 'post', path: '/w/:workspaceId/enrichment/find-email', tag: 'Enrichment', summary: 'Email discovery waterfall (name + company domain)', auth: 'workspace', role: 'MEMBER', status: 200, rateLimit: { limit: 300, windowSec: 3600, key: 'workspace' }, body: enrichment.FindSchema, handler: (c) => enrichment.findEmail(c.workspaceId, c.body, c.actor) });
route({ method: 'get', path: '/w/:workspaceId/enrichment/stats', tag: 'Enrichment', summary: 'Provider comparison: checks, definitive rate, credits', auth: 'workspace', role: 'VIEWER', query: z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }), handler: (c) => enrichment.enrichmentStats(c.workspaceId, c.query.days) });
route({ method: 'get', path: '/w/:workspaceId/leads/:id/verifications', tag: 'Enrichment', summary: 'Verification / enrichment history for a lead', auth: 'workspace', role: 'VIEWER', handler: async (c) => (await enrichment.verificationHistory(c.workspaceId, c.params.id)).map((row) => verificationView(row, c.role)) });

route({ method: 'post', path: '/w/:workspaceId/email-verification/verify', tag: 'Enrichment', summary: 'Queue first-party syntax, disposable, role, free-provider and DNS checks; optional SMTP RCPT probing when enabled (never sends email)', auth: 'workspace', role: 'MEMBER', status: 202, rateLimit: { limit: 60, windowSec: 3600, key: 'workspace' }, body: z.object({ email: z.string().trim().min(3).max(254), leadId: z.string().uuid().optional(), force: z.boolean().default(false) }), handler: async (c) => {
  if (c.body.leadId && !await db().lead.findFirst({ where: { id: c.body.leadId, workspaceId: c.workspaceId }, select: { id: true } })) throw NotFound('Lead');
  const v = await firstParty.createVerification(c.workspaceId, c.body.email, { leadId: c.body.leadId, force: c.body.force });
  if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId: c.workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
  if (!v.cached) await audit(c.workspaceId, c.actor, 'email_verification.queued', { type: 'verification', id: v.id }, { source: 'individual', linkedLead: !!c.body.leadId });
  return verificationView(v, c.role);
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/bulk', tag: 'Enrichment', summary: 'Queue deduplicated first-party verification for an email list; optional SMTP RCPT probing when enabled (never sends email)', auth: 'workspace', role: 'MEMBER', status: 202, rateLimit: { limit: 10, windowSec: 3600, key: 'workspace' }, body: z.object({ emails: z.array(z.string().trim().min(3).max(254)).min(1).max(1000) }), handler: async (c) => {
  const byAddress = new Map<string, string>();
  for (const email of c.body.emails) {
    const key = firstParty.verificationEmailKey(email);
    if (!byAddress.has(key)) byAddress.set(key, email);
  }
  const emails = [...byAddress.values()];
  const batch = await db().emailVerificationBatch.create({ data: { workspaceId: c.workspaceId, createdBy: c.userId, total: emails.length } });
  const rows: Awaited<ReturnType<typeof firstParty.createVerification>>[] = [];
  // Bound concurrent Prisma work for large (up to 1,000 row) JSON batches.
  for (let i = 0; i < emails.length; i += 20) {
    rows.push(...await Promise.all(emails.slice(i, i + 20).map((email) => firstParty.createVerification(c.workspaceId, email, { batchId: batch.id }))));
  }
  const cachedCount = rows.filter((v) => v.cached).length;
  await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { processed: cachedCount, status: cachedCount === emails.length ? 'COMPLETED' : 'PROCESSING', ...(cachedCount === emails.length ? { completedAt: new Date() } : {}) } });
  for (const v of rows) if (!v.cached) await enqueue(QUEUES.verify, 'verify.address', { workspaceId: c.workspaceId, verificationId: v.id }, { jobId: `fpv-${v.id}`, attempts: 4, backoff: { type: 'emnVerify' } });
  await audit(c.workspaceId, c.actor, 'email_verification.batch_queued', { type: 'verification_batch', id: batch.id }, { total: emails.length, queued: emails.length - cachedCount, cached: cachedCount });
  return { batchId: batch.id, total: emails.length, queued: emails.length - cachedCount, cached: cachedCount };
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/bulk.csv', tag: 'Enrichment', summary: 'Upload a bounded CSV for streaming background verification; maximum 10 MB', auth: 'workspace', role: 'MANAGER', status: 202, rateLimit: { limit: 5, windowSec: 3600, key: 'workspace' }, body: z.object({ emailColumn: z.string().trim().max(100).optional(), hasHeader: z.enum(['true','false']).default('true') }), prepare: parseCsvUpload, handler: async (c) => {
  const file = c.req.file;
  if (!file || !file.originalname.toLowerCase().endsWith('.csv')) throw new AppError('VALIDATION_FAILED', 'Upload one .csv file', 400);
  const fields = c.body;
  const safeName = file.originalname.replace(/[\\/\r\n\t]/g, '_').slice(0, 120) || 'verification.csv';
  const batch = await db().emailVerificationBatch.create({ data: { workspaceId: c.workspaceId, createdBy: c.userId, status: 'INGESTING', fileName: safeName, fileSizeBytes: BigInt(file.size), emailColumn: fields.emailColumn ?? null, hasHeader: fields.hasHeader === 'true' } });
  let storageKey: string | undefined;
  try {
    storageKey = await putTracked(c.workspaceId, 'email-verification', file.buffer, 'csv', { enforce: true });
    await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { storageKey } });
    const job = await enqueue(QUEUES.verify, 'verify.csv-import', { workspaceId: c.workspaceId, batchId: batch.id }, { jobId: `fpv-import-${batch.id}`, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } });
    await audit(c.workspaceId, c.actor, 'email_verification.csv_uploaded', { type: 'verification_batch', id: batch.id }, { bytes: file.size, hasHeader: fields.hasHeader === 'true' });
    return { batchId: batch.id, fileName: safeName, bytes: file.size, status: 'INGESTING', jobId: job.id };
  } catch (e) {
    if (storageKey) await deleteTracked(storageKey).catch(() => undefined);
    await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'FAILED_IMPORT', error: (e as Error).message.slice(0, 200), completedAt: new Date() } });
    throw e;
  }
} });

route({ method: 'get', path: '/w/:workspaceId/email-verification/batches', tag: 'Enrichment', summary: 'List first-party verification batches', auth: 'workspace', role: 'VIEWER', query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), handler: async (c) => {
  const [data, total] = await Promise.all([db().emailVerificationBatch.findMany({ where: { workspaceId: c.workspaceId }, orderBy: { createdAt: 'desc' }, skip: (c.query.page - 1) * c.query.pageSize, take: c.query.pageSize }), db().emailVerificationBatch.count({ where: { workspaceId: c.workspaceId } })]);
  return { data: data.map(({ storageKey: _storageKey, fileSizeBytes, ...row }) => ({ ...row, fileSizeBytes: fileSizeBytes == null ? null : Number(fileSizeBytes) })), total, page: c.query.page, pageSize: c.query.pageSize };
} });

const batchResultFilter = z.enum(['VALID', 'INVALID', 'CATCH_ALL', 'RISKY', 'UNKNOWN', 'TEMPORARY_FAILURE']).optional();

route({ method: 'get', path: '/w/:workspaceId/email-verification/batches/:id', tag: 'Enrichment', summary: 'Get tenant-scoped paginated verification batch results', auth: 'workspace', role: 'VIEWER', query: z.object({ result: batchResultFilter, page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(500).default(100) }), handler: async (c) => {
  const batch = await db().emailVerificationBatch.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId }, select: { id: true, workspaceId: true, createdBy: true, status: true, total: true, processed: true, createdAt: true, completedAt: true, fileName: true, fileSizeBytes: true, emailColumn: true, hasHeader: true, csvHeaders: true, error: true } });
  if (!batch) throw NotFound('Verification batch');
  const scope = { batchId: batch.id, workspaceId: c.workspaceId };
  const PENDING = ['queued', 'processing', 'failed', 'cancelled'];
  const filteredScope = { ...scope, ...(c.query.result ? { result: c.query.result, rawResult: { notIn: PENDING } } : {}) };
  const [verifications, total, byState, byResult, senderBlocked] = await Promise.all([
    db().emailVerification.findMany({ where: filteredScope, orderBy: { email: 'asc' }, skip: (c.query.page - 1) * c.query.pageSize, take: c.query.pageSize }),
    db().emailVerification.count({ where: filteredScope }),
    db().emailVerification.groupBy({ by: ['rawResult'], where: { ...scope, rawResult: { in: PENDING } }, _count: { _all: true } }),
    db().emailVerification.groupBy({ by: ['result'], where: { ...scope, rawResult: { notIn: PENDING } }, _count: { _all: true } }),
    db().emailVerification.count({ where: { ...scope, details: { path: ['smtp', 'reason'], equals: firstParty.SENDER_IP_BLOCKED_REASON } } }),
  ]);
  const state = Object.fromEntries(byState.map((r) => [r.rawResult, r._count._all])) as Record<string, number>;
  const summary = {
    queued: state.queued ?? 0, processing: state.processing ?? 0, failed: state.failed ?? 0, cancelled: state.cancelled ?? 0,
    results: Object.fromEntries(byResult.map((r) => [r.result, r._count._all])) as Record<string, number>,
    senderBlocked,
  };
  return { ...batch, fileSizeBytes: batch.fileSizeBytes == null ? null : Number(batch.fileSizeBytes), verifications: verifications.map((row) => verificationView(row, c.role)), resultCount: total, summary, page: c.query.page, pageSize: c.query.pageSize };
} });

route({ method: 'get', path: '/w/:workspaceId/email-verification/batches/:id/export.csv', tag: 'Enrichment', summary: 'Stream a tenant-scoped CSV export with verification columns and spreadsheet formula protection', auth: 'workspace', role: 'VIEWER', raw: true, query: z.object({ result: batchResultFilter }), handler: async (c) => verificationCsv.streamVerificationBatchCsv(c.workspaceId, c.params.id, c.res, c.query.result) });

route({ method: 'post', path: '/w/:workspaceId/email-verification/batches/:id/pause', tag: 'Enrichment', summary: 'Pause a processing batch; active checks may finish', auth: 'workspace', role: 'MANAGER', handler: async (c) => {
  const batch = await db().emailVerificationBatch.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId } });
  if (!batch) throw NotFound('Verification batch');
  if (batch.status !== 'PROCESSING') throw new AppError('CAMPAIGN_STATE', `Cannot pause batch from ${batch.status}`, 409);
  await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'PAUSED' } });
  await audit(c.workspaceId, c.actor, 'email_verification.batch_paused', { type: 'verification_batch', id: batch.id }, {});
  return { status: 'PAUSED' };
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/batches/:id/resume', tag: 'Enrichment', summary: 'Resume queued rows of a paused verification batch', auth: 'workspace', role: 'MANAGER', status: 202, handler: async (c) => {
  const batch = await db().emailVerificationBatch.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId } });
  if (!batch) throw NotFound('Verification batch');
  if (batch.status !== 'PAUSED') throw new AppError('CAMPAIGN_STATE', `Cannot resume batch from ${batch.status}`, 409);
  const actionId = String(Date.now());
  await db().emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'PROCESSING', completedAt: null } });
  await enqueue(QUEUES.verify, 'verify.batch-resume', { workspaceId: c.workspaceId, batchId: batch.id, actionId }, { jobId: `fpv-resume-${batch.id}-${actionId}`, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } });
  await audit(c.workspaceId, c.actor, 'email_verification.batch_resumed', { type: 'verification_batch', id: batch.id }, {});
  return { status: 'PROCESSING', batchId: batch.id };
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/batches/:id/retry', tag: 'Enrichment', summary: 'Retry failed rows in a verification batch', auth: 'workspace', role: 'MANAGER', status: 202, handler: async (c) => {
  const batch = await db().emailVerificationBatch.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId } });
  if (!batch) throw NotFound('Verification batch');
  const failed = await db().$transaction(async (tx) => {
    // Clear the stale cache entry while preserving the original CSV columns.
    const count = await tx.$executeRaw`UPDATE "EmailVerification" SET "rawResult" = 'queued', "result" = 'PENDING', "step" = 1, "expiresAt" = NULL,
      "details" = jsonb_build_object('state', 'QUEUED', 'manualRetry', true) || jsonb_strip_nulls(jsonb_build_object('originalEmail', "details"->'originalEmail', 'originalRow', "details"->'originalRow', 'sourceRow', "details"->'sourceRow'))
      WHERE "batchId" = ${batch.id}::uuid AND "workspaceId" = ${c.workspaceId}::uuid AND "provider" = 'first-party-dns'
        AND "rawResult" NOT IN ('queued', 'processing', 'cancelled')
        AND ("rawResult" = 'failed' OR "result" = 'TEMPORARY_FAILURE')`;
    if (count) await tx.$executeRaw`UPDATE "EmailVerificationBatch"
      SET "processed" = GREATEST(0, "processed" - ${count}), "status" = 'PROCESSING', "completedAt" = NULL, "error" = NULL
      WHERE "id" = ${batch.id}::uuid AND "workspaceId" = ${c.workspaceId}::uuid`;
    return count;
  });
  if (!failed) return { batchId: batch.id, retried: 0 };
  const actionId = String(Date.now());
  await enqueue(QUEUES.verify, 'verify.batch-resume', { workspaceId: c.workspaceId, batchId: batch.id, actionId }, { jobId: `fpv-retry-${batch.id}-${actionId}`, attempts: 3, backoff: { type: 'exponential', delay: 10_000 } });
  await audit(c.workspaceId, c.actor, 'email_verification.batch_retried', { type: 'verification_batch', id: batch.id }, { retried: failed });
  return { batchId: batch.id, retried: failed };
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/batches/:id/cancel', tag: 'Enrichment', summary: 'Cancel pending rows in a verification batch', auth: 'workspace', role: 'MANAGER', handler: async (c) => {
  const batch = await db().emailVerificationBatch.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId } });
  if (!batch) throw NotFound('Verification batch');
  if (['COMPLETED','COMPLETED_WITH_ERRORS','CANCELLED'].includes(batch.status)) throw new AppError('CAMPAIGN_STATE', `Cannot cancel batch from ${batch.status}`, 409);
  await db().$transaction(async (tx) => {
    await tx.emailVerification.updateMany({ where: { batchId: batch.id, workspaceId: c.workspaceId, rawResult: { in: ['queued','failed'] } }, data: { rawResult: 'cancelled' } });
    await tx.emailVerificationBatch.update({ where: { id: batch.id }, data: { status: 'CANCELLED', processed: batch.total, completedAt: new Date() } });
  });
  await audit(c.workspaceId, c.actor, 'email_verification.batch_cancelled', { type: 'verification_batch', id: batch.id }, {});
  return { status: 'CANCELLED', note: 'Active SMTP checks may finish before worker shutdown.' };
} });

route({ method: 'get', path: '/w/:workspaceId/email-verification/datasets', tag: 'Enrichment', summary: 'List shared disposable dataset metadata and workspace overrides', auth: 'workspace', role: 'VIEWER', handler: (c) => verificationDatasets.listVerificationDatasets(c.workspaceId) });
route({ method: 'post', path: '/w/:workspaceId/email-verification/datasets/refresh', tag: 'Enrichment', summary: 'Queue refresh from the pinned public disposable-domain source', auth: 'workspace', role: 'ADMIN', status: 202, rateLimit: { limit: 1, windowSec: 3600, key: 'workspace' }, handler: async (c) => { const j = await enqueue(QUEUES.maintenance, 'emailVerification.datasets.refresh', { workspaceId: c.workspaceId }, { jobId: `verification-dataset-refresh-${Math.floor(Date.now() / 3600_000)}`, attempts: 3, backoff: { type: 'exponential', delay: 60_000 } }); return { queued: true, jobId: j.id }; } });
route({ method: 'post', path: '/w/:workspaceId/email-verification/domain-overrides', tag: 'Enrichment', summary: 'Add or exclude a domain from this workspace disposable-domain classification', auth: 'workspace', role: 'ADMIN', body: z.object({ domain: z.string().min(1).max(253), disposable: z.boolean() }), handler: (c) => verificationDatasets.setDomainOverride(c.workspaceId, c.body, c.actor) });
route({ method: 'delete', path: '/w/:workspaceId/email-verification/domain-overrides/:id', tag: 'Enrichment', summary: 'Remove a workspace disposable-domain override', auth: 'workspace', role: 'ADMIN', handler: (c) => verificationDatasets.removeDomainOverride(c.workspaceId, c.params.id, c.actor) });
route({ method: 'post', path: '/w/:workspaceId/email-verification/role-patterns', tag: 'Enrichment', summary: 'Add or disable a workspace role-based local-part pattern', auth: 'workspace', role: 'ADMIN', body: z.object({ localPart: z.string().min(1).max(64), enabled: z.boolean().default(true) }), handler: (c) => verificationDatasets.setRolePattern(c.workspaceId, c.body, c.actor) });

route({ method: 'get', path: '/w/:workspaceId/email-verification/history', tag: 'Enrichment', summary: 'Search tenant-scoped first-party verification history', auth: 'workspace', role: 'VIEWER', query: z.object({ email: z.string().max(254).optional(), status: z.enum(['UNVERIFIED','VALID','INVALID','RISKY','CATCH_ALL','UNKNOWN','PENDING','TEMPORARY_FAILURE']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), handler: async (c) => {
  const where = { workspaceId: c.workspaceId, provider: 'first-party-dns', ...(c.query.email ? { email: { contains: c.query.email.trim().toLowerCase() } } : {}), ...(c.query.status ? { result: c.query.status } : {}) };
  const [data,total] = await Promise.all([db().emailVerification.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (c.query.page-1)*c.query.pageSize, take: c.query.pageSize }), db().emailVerification.count({ where })]);
  return { data: data.map((row) => verificationView(row, c.role)), total, page: c.query.page, pageSize: c.query.pageSize };
} });

route({
  method: 'get', path: '/w/:workspaceId/email-verification/domain-intelligence', tag: 'Enrichment',
  summary: 'Summarize this workspace’s recorded verification and bounce evidence for a domain', auth: 'workspace', role: 'ADMIN',
  query: z.object({ domain: z.string().trim().max(253) }),
  handler: async (c) => {
    const parsed = validateEmailSyntax(`verify@${c.query.domain}`);
    if (!parsed.valid) throw new AppError('VALIDATION_FAILED', 'Enter a valid mail domain', 400);
    const suffix = `@${parsed.domain}`;
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [checks, events] = await Promise.all([
      db().emailVerificationAttempt.findMany({
        where: { createdAt: { gte: since }, verification: { workspaceId: c.workspaceId, email: { endsWith: suffix } } },
        orderBy: { createdAt: 'desc' }, take: 200, select: { evidence: true, createdAt: true },
      }),
      db().emailEvent.groupBy({
        by: ['type'], where: {
          workspaceId: c.workspaceId, occurredAt: { gte: since }, type: { in: ['BOUNCED_HARD', 'BOUNCED_SOFT', 'COMPLAINED', 'UNSUBSCRIBED'] },
          OR: [{ outboundEmail: { toAddress: { endsWith: suffix } } }, { metadata: { path: ['recipient'], string_ends_with: suffix } }],
        },
        _count: { _all: true },
      }),
    ]);
    type DomainEvidence = { dns?: { status: string; mx: { exchange: string; priority: number }[] }; smtp?: { classification: string }; catchAll?: { status: string } };
    const smtp: Record<string, number> = {};
    const snapshots = new Map<string, { observedAt: Date; status: string; mx: { exchange: string; priority: number }[] }>();
    let catchAll: { status: string; observedAt: Date } | null = null;
    for (const row of checks) {
      const evidence = row.evidence as DomainEvidence;
      if (evidence.smtp) smtp[evidence.smtp.classification] = (smtp[evidence.smtp.classification] ?? 0) + 1;
      if (!catchAll && evidence.catchAll) catchAll = { status: evidence.catchAll.status, observedAt: row.createdAt };
      if (!evidence.dns) continue;
      const mx = evidence.dns.mx.map(({ exchange, priority }) => ({ exchange, priority }));
      const key = JSON.stringify([evidence.dns.status, mx]);
      if (!snapshots.has(key)) snapshots.set(key, { observedAt: row.createdAt, status: evidence.dns.status, mx });
    }
    return {
      domain: parsed.domain, domainAge: null, since, attemptsSampled: checks.length,
      dnsObservations: [...snapshots.values()], smtp, catchAll,
      deliveryEvents: Object.fromEntries(events.map((row) => [row.type, row._count._all])),
    };
  },
});

route({ method: 'get', path: '/w/:workspaceId/email-verification/report', tag: 'Enrichment', summary: 'Compare verification classifications and delivery events', auth: 'workspace', role: 'VIEWER',
  query: z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }),
  handler: (c) => verificationDeliverabilityReport(c.workspaceId, c.query.days),
});

route({ method: 'post', path: '/w/:workspaceId/email-verification/benchmark', tag: 'Enrichment', summary: 'Score controlled verification results against known test addresses', auth: 'workspace', role: 'ADMIN', status: 200,
  body: z.object({ cases: z.array(z.object({ verificationId: z.string().uuid(), expected: z.enum(['EXISTS', 'ABSENT']) })).min(1).max(200) }),
  handler: (c) => scoreVerificationBenchmark(c.workspaceId, c.body.cases),
});

route({ method: 'get', path: '/w/:workspaceId/email-verification/diagnostics/:jobId', tag: 'Enrichment', summary: 'Read the workspace worker connectivity check', auth: 'workspace', role: 'ADMIN',
  handler: async (c) => {
    const job = await queue(QUEUES.verify).getJob(c.params.jobId);
    if (!job || job.name !== 'verify.connectivity' || job.data.workspaceId !== c.workspaceId) throw NotFound('Worker diagnostic');
    const state = await job.getState();
    return { state, result: state === 'completed' ? job.returnvalue : null };
  },
});

route({ method: 'get', path: '/w/:workspaceId/email-verification/infrastructure', tag: 'Enrichment', summary: 'Read verifier worker infrastructure health history', auth: 'workspace', role: 'ADMIN',
  handler: async (c) => {
    const where = { workspaceId: c.workspaceId };
    const [history, latestFull, lastSuccessful, lastFailed, workers] = await Promise.all([
      db().verifierHealthRun.findMany({ where, orderBy: { createdAt: 'desc' }, take: 30 }),
      db().verifierHealthRun.findFirst({ where: { ...where, kind: 'full' }, orderBy: { createdAt: 'desc' } }),
      db().verifierHealthRun.findFirst({ where: { ...where, status: 'HEALTHY' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      db().verifierHealthRun.findFirst({ where: { ...where, status: 'UNHEALTHY' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
      queue(QUEUES.verify).getWorkersCount().catch(() => null),
    ]);
    return { history, latestFull, lastSuccessful, lastFailed, workers };
  },
});

route({ method: 'post', path: '/w/:workspaceId/email-verification/infrastructure', tag: 'Enrichment', summary: 'Queue an infrastructure audit on the verification worker', auth: 'workspace', role: 'ADMIN', status: 202, rateLimit: { limit: 5, windowSec: 3600, key: 'workspace' },
  body: z.object({ kind: z.enum(['full', 'connectivity']).default('full') }).default({ kind: 'full' }),
  handler: async (c) => {
    const slot = Math.floor(Date.now() / 30_000);
    const jobId = `infra-manual-${c.workspaceId}-${c.body.kind}-${slot}`;
    await enqueue(QUEUES.verify, 'verify.infrastructure', { workspaceId: c.workspaceId, kind: c.body.kind }, { jobId });
    await audit(c.workspaceId, c.actor, 'verification.infrastructure_queued', { type: 'verifier_health_job', id: jobId }, { kind: c.body.kind });
    return { jobId };
  },
});

route({ method: 'get', path: '/w/:workspaceId/email-verification/infrastructure/:jobId', tag: 'Enrichment', summary: 'Read a workspace infrastructure job status', auth: 'workspace', role: 'ADMIN',
  handler: async (c) => {
    const job = await queue(QUEUES.verify).getJob(c.params.jobId);
    if (!job || job.name !== 'verify.infrastructure' || job.data.workspaceId !== c.workspaceId) throw NotFound('Infrastructure audit');
    return { state: await job.getState() };
  },
});

// Registered before '/email-verification/:id' so 'reacher' is not read as a result id.
route({ method: 'get', path: '/w/:workspaceId/email-verification/reacher', tag: 'Enrichment', summary: 'Check whether the self-hosted Reacher verifier is configured and answering', auth: 'workspace', role: 'MEMBER', rateLimit: { limit: 20, windowSec: 60, key: 'workspace' }, handler: async (c) => {
  const reacher = reacherClientConfig();
  const workspace = await db().workspace.findFirst({ where: { id: c.workspaceId }, select: { settings: true } });
  const selected = readSettings(workspace?.settings).verificationEngine === 'reacher';
  if (!reacher) return { configured: false, selected, reachable: false, error: 'REACHER_URL is not set in the server environment' };
  const status = await reacherStatus(reacher);
  return { configured: true, selected, secretConfigured: !!reacher.secret, ...status };
} });

route({ method: 'get', path: '/w/:workspaceId/email-verification/:id', tag: 'Enrichment', summary: 'Get tenant-scoped first-party verification result', auth: 'workspace', role: 'VIEWER', handler: async (c) => {
  const result = await db().emailVerification.findFirst({ where: { id: c.params.id, workspaceId: c.workspaceId, provider: 'first-party-dns' } });
  if (!result) throw NotFound('Verification');
  return { ...verificationView(result, c.role), canViewAttempts: hasRole(c.role, 'ADMIN') };
} });

route({ method: 'get', path: '/w/:workspaceId/email-verification/:id/attempts', tag: 'Enrichment', summary: 'List verification attempt evidence', auth: 'workspace', role: 'ADMIN', query: z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), handler: async (c) => {
  const verification = await db().emailVerification.findFirst({ where: { workspaceId: c.workspaceId, id: c.params.id }, select: { id: true } });
  if (!verification) throw NotFound('Verification');
  return db().emailVerificationAttempt.findMany({
    where: { verificationId: verification.id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: (c.query.page - 1) * c.query.pageSize, take: c.query.pageSize,
  });
} });

route({ method: 'post', path: '/w/:workspaceId/email-verification/diagnostics', tag: 'Enrichment', summary: 'Queue a worker-side port 25 and STARTTLS check without sending email', auth: 'workspace', role: 'ADMIN', status: 200, rateLimit: { limit: 1, windowSec: 3600, key: 'workspace' }, handler: async (c) => {
  const env = config();
  const workspace = await db().workspace.findFirst({ where: { id: c.workspaceId }, select: { settings: true } });
  const settings = readSettings(workspace?.settings);
  const mailFrom = settings.verificationSmtpMailFrom || env.EMAIL_VERIFY_MAIL_FROM;
  const today = new Date(Date.now() - 86_400_000);
  const completed = { workspaceId: c.workspaceId, provider: 'first-party-dns', expiresAt: { not: null }, rawResult: { notIn: ['queued', 'processing', 'cancelled', 'failed'] } } satisfies import('../core/db.js').Prisma.EmailVerificationWhereInput;
  const summaryFields = { result: true, createdAt: true, id: true } as const;
  const resolver = new Resolver({ timeout: env.EMAIL_VERIFY_DNS_TIMEOUT_MS, tries: 1 });
  const [workerProbe, redisStatus, verificationQueue, workerCount, heartbeat, dns, results, bounceEvents, lastCompleted, lastFailed] = await Promise.all([
    enqueue(QUEUES.verify, 'verify.connectivity', { workspaceId: c.workspaceId }, { attempts: 1 }),
    redis().ping().then(() => 'CONNECTED').catch(() => 'UNAVAILABLE'),
    queue(QUEUES.verify).getJobCounts('waiting','active','delayed','failed','completed').catch(() => null),
    queue(QUEUES.verify).getWorkersCount().catch(() => null),
    redis().get(firstParty.verificationWorkerHealthKey()).then((value) => value ? JSON.parse(value) : null).catch(() => null),
    resolver.resolveNs('.').then(() => 'CONNECTED').catch(() => 'UNAVAILABLE'),
    db().emailVerification.groupBy({ by: ['result'], where: { ...completed, createdAt: { gte: today } }, _count: { _all: true } }),
    db().emailEvent.groupBy({ by: ['type'], where: { workspaceId: c.workspaceId, occurredAt: { gte: today }, type: { in: ['SENT', 'BOUNCED_HARD', 'BOUNCED_SOFT'] } }, _count: { _all: true } }),
    db().emailVerification.findFirst({ where: { ...completed, result: { not: 'TEMPORARY_FAILURE' } }, orderBy: { createdAt: 'desc' }, select: summaryFields }),
    db().emailVerification.findFirst({ where: { workspaceId: c.workspaceId, provider: 'first-party-dns', OR: [{ rawResult: 'failed' }, { result: 'TEMPORARY_FAILURE' }] }, orderBy: { createdAt: 'desc' }, select: summaryFields }),
  ]);
  const total = results.reduce((count, row) => count + row._count._all, 0);
  const api = firstParty.verificationRuntimeSettings();
  const workerConfigMatches = heartbeat ? Object.entries(api).every(([key, value]) => heartbeat[key] === value) : null;
  return {
    smtpEnabled: api.smtpEnabled, catchAllProbeEnabled: api.catchAllProbeEnabled, mailFromConfigured: !!mailFrom,
    workspaceProbeEnabled: settings.verificationSmtpProbeEnabled, workerProbeId: workerProbe.id, redis: redisStatus, dns, verificationQueue,
    api, worker: heartbeat, workerConfigMatches, workerCount, lastCompleted, lastFailed,
    last24Hours: {
      total,
      verificationResults: Object.fromEntries(results.map((row) => [row.result, row._count._all])),
      verificationPercentages: Object.fromEntries(results.map((row) => [row.result, Math.round(1000 * row._count._all / total) / 10])),
      deliveryEvents: Object.fromEntries(bounceEvents.map((row) => [row.type, row._count._all])),
    },
  };
} });

route({
  method: 'put', path: '/platform/email-suppression', tag: 'Platform',
  summary: 'Add or remove an audited platform-wide email suppression', auth: 'platform', platformPermission: 'data:write',
  body: z.object({ email: z.string().trim().max(254), suppressed: z.boolean(), reason: z.string().trim().min(10).max(500) }),
  handler: async (c) => {
    const syntax = validateEmailSyntax(c.body.email);
    if (!syntax.valid) throw new AppError('VALIDATION_FAILED', 'Enter a valid email address', 400);
    const email = syntax.normalizedEmail.toLowerCase();
    const { suppressed, reason } = c.body;
    await db().$transaction(async (tx) => {
      if (suppressed) {
        await tx.globalEmailSuppression.upsert({ where: { email }, update: { reason }, create: { email, reason } });
      } else {
        await tx.globalEmailSuppression.deleteMany({ where: { email } });
      }
      await tx.platformAuditEvent.create({ data: {
        actorUserId: c.userId, action: suppressed ? 'email_suppression.added' : 'email_suppression.removed',
        targetType: 'global_email_suppression', targetId: email, reason, ip: c.req.ip,
      } });
    });
    return { suppressed };
  },
});
