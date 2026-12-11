import { z } from 'zod';
import { parse } from 'csv-parse/sync';
import { db } from '../core/db.js';
import { AppError, NotFound } from '../core/errors.js';
import { audit, publish, type Actor } from '../core/audit.js';
import { evaluateCompliance, type LawfulBasisValue } from '../../../shared/src/compliance.js';
import { verifyPayload } from '../core/crypto.js';
import type { WorkspaceSettings } from './workspace.js';
import { assessWorkspaceExclusions, isCurrentQualificationScore } from '../../../shared/src/personalization-gates.js';
import { getImportExclusions, prospectExclusionSubject, prospectQualificationScore } from './knowledge-import-apply.js';
import { MICROSOFT_HOLD_REASONS, resolveMailHost } from './mail-host.js';

// Suppression list, unsubscribe processing and country rules.
// Technical safeguards only — not legal advice.

export async function isSuppressed(workspaceId: string, email: string): Promise<{ suppressed: boolean; reason?: string }> {
  const e = email.trim().toLowerCase();
  const domain = e.includes('@') ? e.slice(e.lastIndexOf('@') + 1) : '';
  const [hit, global] = await Promise.all([
    db().suppressionEntry.findFirst({ where: { workspaceId, OR: [{ type: 'EMAIL', value: e }, { type: 'DOMAIN', value: domain }] } }),
    db().globalEmailSuppression.findUnique({ where: { email: e }, select: { email: true } }),
  ]);
  if (hit) return { suppressed: true, reason: hit.reason };
  return global ? { suppressed: true, reason: 'GLOBAL' } : { suppressed: false };
}

export async function addSuppression(
  workspaceId: string,
  input: { type: 'EMAIL' | 'DOMAIN'; value: string; reason: 'UNSUBSCRIBED' | 'HARD_BOUNCE' | 'COMPLAINT' | 'DO_NOT_CONTACT_REQUEST' | 'MANUAL' | 'LEGAL'; source?: string; note?: string },
  actor: Actor,
) {
  const value = input.value.trim().toLowerCase().replace(/^@/, '');
  const key = { workspaceId, type: input.type, value };
  const optOut = ['UNSUBSCRIBED', 'COMPLAINT', 'DO_NOT_CONTACT_REQUEST'] as const;
  const entry = await db().$transaction(async tx => {
    const data = { ...key, reason: input.reason, source: input.source, note: input.note };
    const created = await tx.suppressionEntry.createMany({ data: [data], skipDuplicates: true });
    const upgraded = !created.count && optOut.some(reason => reason === input.reason)
      ? await tx.suppressionEntry.updateMany({
        where: { ...key, reason: { notIn: [...optOut] } },
        data: { reason: input.reason, source: input.source, note: input.note },
      })
      : null;
    const row = await tx.suppressionEntry.findUniqueOrThrow({ where: { workspaceId_type_value: key } });
    if (created.count || upgraded?.count) await audit(workspaceId, actor, 'suppression.added', { type: 'suppression', id: row.id }, {
      type: input.type, reason: input.reason, source: input.source,
    }, tx);
    return row;
  });
  // Stop every active sequence for this address/domain.
  const leads = await db().lead.findMany({ where: { workspaceId, ...(input.type === 'EMAIL' ? { emailNormalized: value } : { emailNormalized: { endsWith: `@${value}` } }) }, select: { id: true } });
  const { stopEnrollmentsForLead } = await import('./engine.js');
  const status = input.reason === 'UNSUBSCRIBED' ? 'STOPPED_UNSUBSCRIBED' : input.reason === 'HARD_BOUNCE' ? 'STOPPED_BOUNCED' : input.reason === 'COMPLAINT' ? 'STOPPED_COMPLAINT' : 'STOPPED_SUPPRESSED';
  for (const l of leads) await stopEnrollmentsForLead(workspaceId, l.id, status, `suppressed: ${input.reason}`);
  return entry;
}

export async function removeSuppression(workspaceId: string, id: string, reason: string, actor: Actor) {
  const e = await db().suppressionEntry.findFirst({ where: { id, workspaceId } });
  if (!e) throw NotFound('Suppression entry');
  if (['UNSUBSCRIBED', 'COMPLAINT', 'DO_NOT_CONTACT_REQUEST'].includes(e.reason) && reason.trim().length < 10) {
    throw new AppError('VALIDATION_FAILED', 'Removing an opt-out requires a documented reason (min 10 characters), e.g. the person re-subscribed in writing.', 400);
  }
  await db().suppressionEntry.delete({ where: { id } });
  await audit(workspaceId, actor, 'suppression.removed', { type: 'suppression', id }, { value: e.value, previousReason: e.reason, reason });
}

/** Pure policy portion of campaign email verification; useful for unit checks and previews. */
export function emailVerificationPolicyReasons(input: {
  status: string; verifiedAt?: Date | null; disposable?: boolean; roleBased?: boolean;
  rawResult?: string | null;
}, settings: Pick<WorkspaceSettings, 'verificationFreshnessDays' | 'verificationDisposablePolicy' | 'verificationRolePolicy'> & { verificationCatchAllPolicy?: WorkspaceSettings['verificationCatchAllPolicy'] }, now = Date.now()) {
  const reasons: string[] = [];
  if (input.status === 'INVALID') reasons.push('email verified as invalid');
  if (settings.verificationDisposablePolicy === 'block' && (input.disposable || input.rawResult?.toLowerCase().includes('disposable domain'))) reasons.push('email uses a known disposable domain');
  const allowed = input.status === 'VALID'
    || (input.status === 'CATCH_ALL' && settings.verificationCatchAllPolicy === 'allow');
  if (!allowed && input.status === 'CATCH_ALL') reasons.push('catch-all domains are blocked in email verification settings');
  else if (!allowed && input.status !== 'INVALID') reasons.push(`email not eligible for sending (${input.status})`);
  if (input.roleBased && settings.verificationRolePolicy !== 'allow') reasons.push(`role-based address policy is ${settings.verificationRolePolicy}`);
  if (allowed && (!input.verifiedAt || input.verifiedAt.getTime() > now || now - input.verifiedAt.getTime() >= settings.verificationFreshnessDays * 86_400_000)) reasons.push('email verification is stale or has no verification timestamp');
  return reasons;
}

export async function listSuppressions(workspaceId: string, q: { page: number; pageSize: number; q?: string; reason?: string }) {
  const where = { workspaceId, ...(q.q ? { value: { contains: q.q.toLowerCase() } } : {}), ...(q.reason ? { reason: q.reason as never } : {}) };
  const [items, total] = await Promise.all([
    db().suppressionEntry.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    db().suppressionEntry.count({ where }),
  ]);
  return { items, total };
}

export async function importSuppressions(workspaceId: string, csv: Buffer, actor: Actor) {
  const rows = parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: true }) as string[][];
  let added = 0;
  for (const r of rows) {
    const v = (r[0] ?? '').trim().toLowerCase();
    if (!v || v === 'email' || v === 'value') continue;
    const type = v.includes('@') && !v.startsWith('@') ? 'EMAIL' : 'DOMAIN';
    await addSuppression(workspaceId, { type, value: v, reason: 'MANUAL', source: 'csv' }, actor);
    added++;
  }
  return { added };
}

/** Public unsubscribe (link click or RFC 8058 one-click POST). Idempotent. */
export async function processUnsubscribe(token: string, secret: string) {
  const p = verifyPayload<{ w: string; e: string; l: string | null; o?: string }>(secret, token);
  if (!p) throw new AppError('INVALID_TOKEN', 'This unsubscribe link is invalid', 400);
  const email = p.e.trim().toLowerCase();
  const ws = await db().workspace.findUnique({ where: { id: p.w } });
  if (!ws) throw new AppError('INVALID_TOKEN', 'This unsubscribe link is invalid', 400);
  await addSuppression(p.w, { type: 'EMAIL', value: email, reason: 'UNSUBSCRIBED', source: 'unsubscribe_link' }, { type: 'SYSTEM' });
  const lead = await db().lead.findUnique({ where: { workspaceId_emailNormalized: { workspaceId: p.w, emailNormalized: email } } });
  if (lead) {
    if (lead.status !== 'UNSUBSCRIBED') {
      await db().lead.update({ where: { id: lead.id }, data: { status: 'UNSUBSCRIBED', statusChanges: { create: { workspaceId: p.w, fromStatus: lead.status, toStatus: 'UNSUBSCRIBED', reason: 'unsubscribe link' } } } });
    }
    const outbound = p.o ? await db().outboundEmail.findFirst({
      where: { id: p.o, workspaceId: p.w, toAddress: email, enrollment: { leadId: lead.id } },
      select: { id: true, campaignId: true, enrollmentId: true, emailAccountId: true },
    }) : null;
    const attribution = outbound ? { outboundEmailId: outbound.id, campaignId: outbound.campaignId, enrollmentId: outbound.enrollmentId, emailAccountId: outbound.emailAccountId } : {};
    await db().emailEvent.upsert({ where: { dedupeKey: `UNSUBSCRIBED:${lead.id}` }, update: {}, create: {
      workspaceId: p.w, type: 'UNSUBSCRIBED', leadId: lead.id, ...attribution, dedupeKey: `UNSUBSCRIBED:${lead.id}`, metadata: { source: 'link' },
    } });
  }
  await publish(p.w, 'lead.unsubscribed', { email });
  return { workspaceName: ws.senderLegalName ?? ws.name };
}

// ---------------------------------------------------------------- country rules

export async function listRules(workspaceId: string) {
  return db().complianceRule.findMany({ where: { workspaceId }, orderBy: { countryCode: 'asc' } });
}

export const RuleSchema = z.object({
  countryCode: z.string().min(1).max(3).toUpperCase(),
  label: z.string().min(1).max(80),
  sendingAllowed: z.boolean(),
  allowedLawfulBases: z.array(z.enum(['UNKNOWN', 'CONSENT', 'LEGITIMATE_INTEREST', 'EXISTING_RELATIONSHIP', 'NOT_REQUIRED'])),
  requirePostalAddress: z.boolean(),
  requireUnsubscribeLink: z.boolean(),
  reviewedByOwner: z.boolean(),
  notes: z.string().max(2000).nullable().optional(),
});

export async function upsertRule(workspaceId: string, input: z.infer<typeof RuleSchema>, actor: Actor) {
  if (input.sendingAllowed && !input.reviewedByOwner && ['EU', 'CA', 'AU', '*'].includes(input.countryCode)) {
    throw new AppError('REVIEW_REQUIRED', 'This country is restricted by default. Confirm it has been reviewed (tick "reviewed") before enabling sending.', 400);
  }
  if (!input.requireUnsubscribeLink) throw new AppError('VALIDATION_FAILED', 'An unsubscribe mechanism is always required.', 400);
  const r = await db().complianceRule.upsert({ where: { workspaceId_countryCode: { workspaceId, countryCode: input.countryCode } }, update: { ...input, notes: input.notes ?? null }, create: { workspaceId, ...input, notes: input.notes ?? null } });
  await audit(workspaceId, actor, 'compliance.rule_updated', { type: 'compliance_rule', id: r.id }, input);
  return r;
}

export async function deleteRule(workspaceId: string, id: string, actor: Actor) {
  const r = await db().complianceRule.findFirst({ where: { id, workspaceId } });
  if (!r) throw NotFound('Rule');
  if (r.countryCode === '*') throw new AppError('VALIDATION_FAILED', 'The default rule cannot be deleted', 400);
  await db().complianceRule.delete({ where: { id } });
  await audit(workspaceId, actor, 'compliance.rule_deleted', { type: 'compliance_rule', id }, { countryCode: r.countryCode });
}

/** Full eligibility check used at enrollment AND again right before every send. */
export async function canContact(workspaceId: string, lead: { id?: string; emailNormalized: string; country: string | null; lawfulBasis: LawfulBasisValue; status: string; emailVerificationStatus: string; emailVerifiedAt?: Date | null; qualificationReview?: string | null; qualificationReviewScoreId?: string | null }, opts: { icpId?: string | null; skipMailHostCheck?: boolean }) {
  if (lead.emailNormalized.startsWith('research-only:')) return { allowed: false, reasons: ['No email address has been supplied for this prospect.'] };
  const reasons: string[] = [];
  if (lead.qualificationReview === 'DISQUALIFIED' || lead.qualificationReview === 'NEEDS_REVIEW') reasons.push('held by qualification review');
  const hasRules = lead.id && await db().businessKnowledgeRecord.count({ where: { workspaceId, kind: 'EXCLUSION' } });
  if (lead.id && (opts.icpId || hasRules)) {
    const prospect = hasRules ? await db().lead.findFirst({
      where: { workspaceId, id: lead.id },
      select: { title: true, country: true, company: { select: { industry: true, country: true, customFields: true } } },
    }) : null;
    const rules = prospect ? await getImportExclusions(workspaceId, prospectExclusionSubject(prospect)) : [];
    const assessment = await prospectQualificationScore(workspaceId, lead.id, opts.icpId);
    const current = isCurrentQualificationScore(assessment, rules);
    const reviewed = current && assessment?.qualified && lead.qualificationReview === 'QUALIFIED' && assessment.id === lead.qualificationReviewScoreId;
    const decision = assessWorkspaceExclusions(rules, assessment?.reasons, current);
    if (decision.excluded) reasons.push(`workspace exclusion applies (${decision.excluded.name})`);
    else if (decision.unknown) reasons.push(`qualification review required (${decision.unknown.name})`);
    if (!decision.excluded && decision.humanReview && !reviewed) reasons.push(`human qualification review required (${decision.humanReview.name})`);
    if (opts.icpId && !reviewed) reasons.push('current campaign ICP qualification requires human review');
  } else if (opts.icpId) {
    reasons.push('current campaign ICP qualification requires human review');
  }
  if (['UNSUBSCRIBED', 'BOUNCED', 'CUSTOMER', 'DISQUALIFIED', 'NOT_INTERESTED'].includes(lead.status)) reasons.push(`lead status ${lead.status}`);
  const ws = await db().workspace.findUnique({ where: { id: workspaceId }, select: { postalAddress: true, settings: true } });
  const { readSettings } = await import('./workspace.js');
  const settings = readSettings(ws?.settings);
  const recentCheck = await db().emailVerification.findFirst({ where: { workspaceId, email: lead.emailNormalized, provider: { in: ['first-party-dns', 'offline-disposable-list'] }, rawResult: { notIn: ['cancelled'] } }, orderBy: { createdAt: 'desc' }, select: { details: true, rawResult: true, result: true, expiresAt: true, createdAt: true } });
  const details = recentCheck?.details as { checkedAt?: string; evidenceAt?: string; attributes?: { disposable?: boolean; roleBased?: boolean } } | null;
  if (recentCheck && (!lead.emailVerifiedAt || recentCheck.createdAt > lead.emailVerifiedAt)) {
    if (['queued', 'processing'].includes(recentCheck.rawResult ?? '')) reasons.push('email verification is pending');
    if (recentCheck.result === 'TEMPORARY_FAILURE' || recentCheck.rawResult === 'failed') reasons.push('email verification temporarily failed');
  }
  if (recentCheck?.expiresAt && recentCheck.expiresAt <= new Date() && lead.emailVerifiedAt
    && (details?.evidenceAt ?? details?.checkedAt) === lead.emailVerifiedAt.toISOString()) {
    reasons.push('email verification is stale or has no verification timestamp');
  }
  reasons.push(...emailVerificationPolicyReasons({
    status: lead.emailVerificationStatus, verifiedAt: lead.emailVerifiedAt,
    disposable: details?.attributes?.disposable, roleBased: details?.attributes?.roleBased, rawResult: recentCheck?.rawResult,
  }, settings));
  const rules = await db().complianceRule.findMany({ where: { workspaceId } });
  const decision = evaluateCompliance(rules, { country: lead.country, lawfulBasis: lead.lawfulBasis, workspaceHasPostalAddress: !!ws?.postalAddress?.trim() });
  reasons.push(...decision.reasons);
  let retryAt: Date | undefined;
  // Checked last among eligibility rules so a DNS lookup only runs for otherwise-sendable recipients.
  if (!reasons.length && settings.verificationMicrosoftPolicy === 'block' && !opts.skipMailHostCheck) {
    const domain = lead.emailNormalized.slice(lead.emailNormalized.lastIndexOf('@') + 1);
    const host = await resolveMailHost(domain);
    if (host === 'microsoft365' || host === 'microsoft_consumer') reasons.push(MICROSOFT_HOLD_REASONS[host]);
    else if (host === 'unknown') {
      reasons.push(MICROSOFT_HOLD_REASONS.unknown);
      retryAt = new Date(Date.now() + 3_600_000);
    }
  }
  if (lead.id && !reasons.length) {
    const now = Date.now();
    const windowMs = 30 * 86_400_000;
    const softBounces = await db().emailEvent.findMany({
      where: { workspaceId, leadId: lead.id, type: 'BOUNCED_SOFT', occurredAt: { gt: new Date(now - windowMs) },
        OR: [{ metadata: { path: ['recipient'], equals: lead.emailNormalized } }, { outboundEmail: { toAddress: lead.emailNormalized } }],
      },
      select: { occurredAt: true }, orderBy: { occurredAt: 'desc' }, take: settings.verificationSoftBounceLimit,
    });
    if (softBounces.length >= settings.verificationSoftBounceLimit) {
      reasons.push('soft bounce limit reached in the last 30 days');
      retryAt = new Date(softBounces[softBounces.length - 1].occurredAt.getTime() + windowMs);
    } else if (softBounces[0]) {
      const until = softBounces[0].occurredAt.getTime() + settings.verificationSoftBounceCooldownMinutes * 60_000;
      if (until > now) {
        reasons.push('soft bounce cooldown is active');
        retryAt = new Date(until);
      }
    }
  }
  const sup = await isSuppressed(workspaceId, lead.emailNormalized);
  if (sup.suppressed) reasons.push(`suppressed (${sup.reason})`);
  return { allowed: reasons.length === 0, reasons, ...(retryAt && !sup.suppressed ? { retryAt } : {}) };
}
