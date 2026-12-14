import { z } from 'zod';
import { UNKNOWN_USER_TEXT } from '../../../integrations/src/email-verification-smtp.js';
import { DateTime } from 'luxon';
import { db, Prisma } from '../core/db.js';
import { AUTH_SUMMARY_VERSION, googleManagesMailboxAuthentication, mailboxProviderId, providerLabel, type MailboxAuthenticationIdentity } from '../../../shared/src/provider-registry.js';

export const CampaignSendingPolicy = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('MANUAL'), maximum: z.number().int().min(1).max(2000) }),
  z.object({
    mode: z.literal('GRADUAL'), starting: z.number().int().min(1).max(2000),
    maximum: z.number().int().min(1).max(2000), increase: z.number().int().min(1).max(2000),
    qualifyingDays: z.number().int().min(1).max(30), minimumDailySample: z.number().int().min(1).max(2000),
  }).refine(p => p.starting <= p.maximum, 'Starting target must not exceed the maximum.'),
]);
type Policy = z.infer<typeof CampaignSendingPolicy>;

export function policyTarget(policy: Policy, healthyDays: number, canIncrease: boolean) {
  if (policy.mode === 'MANUAL') return policy.maximum;
  return Math.min(policy.maximum, policy.starting + (canIncrease ? Math.floor(healthyDays / policy.qualifyingDays) * policy.increase : 0));
}

export const AUTH_FRESH_MS = 3 * 86_400_000;

type AuthDomain = { name?: string; spfStatus?: string | null; dkimStatus?: string | null; dmarcStatus?: string | null; lastCheckedAt?: Date | null; sendingHoldReason?: string | null; authSummary?: unknown } | null;
type ProviderVerdictView = { ok?: boolean; reason?: string | null; label?: string };
type SummaryView = { version?: number; ok?: boolean; reason?: string | null; domainWide?: { ok?: boolean; reason?: string | null }; providers?: Record<string, ProviderVerdictView> };

/** Checks shared by every mailbox on a domain: a current verdict from this checker version, fresh, with SPF and DMARC passing. */
/** DMARC results that allow sending: PASS, or WARN (a published p=none record, which providers accept). */
export const DMARC_SENDABLE: ReadonlySet<string> = new Set(['PASS', 'WARN']);

function sharedAuthenticationReason(domain: AuthDomain, now: Date): { reason: string | null; summary: SummaryView | null } {
  if (!domain) return { reason: 'Domain authentication has not been configured', summary: null };
  if (!domain.lastCheckedAt || +now - +domain.lastCheckedAt > AUTH_FRESH_MS) return { reason: 'Domain authentication checks are stale; refresh SPF, DKIM and DMARC', summary: null };
  const summary = (domain.authSummary ?? null) as SummaryView | null;
  // Results written before provider-aware verification (or by any other version) are never trusted.
  if (summary?.version !== AUTH_SUMMARY_VERSION) return { reason: `Domain authentication for ${domain.name ?? 'this domain'} has not been verified by the current checker. Run Check now.`, summary: null };
  const missing = (['SPF', 'DMARC'] as const).filter(k => !domain[`${k.toLowerCase()}Status` as 'spfStatus' | 'dmarcStatus']);
  if (missing.length) return { reason: `Missing domain authentication result: ${missing.join(', ')}`, summary };
  const failed = (['SPF', 'DMARC'] as const).filter(k => k === 'DMARC' ? !DMARC_SENDABLE.has(domain.dmarcStatus ?? '') : domain.spfStatus !== 'PASS');
  if (failed.length || summary.domainWide?.ok === false) {
    return { reason: summary.domainWide?.reason ? `Domain authentication failed: ${summary.domainWide.reason}` : `Domain authentication failed: ${failed.join(', ')}`, summary };
  }
  return { reason: null, summary };
}

/**
 * Domain-level verdict: every mailbox provider on the domain must pass. Used for domain-wide views and notifications;
 * sending decisions use mailboxAuthenticationReason so one provider's failure never blocks another provider's mailbox.
 */
export function domainAuthenticationReason(domain: AuthDomain, now = new Date()) {
  const shared = sharedAuthenticationReason(domain, now);
  if (shared.reason) return shared.reason;
  if (shared.summary?.ok === false || domain?.dkimStatus !== 'PASS') return domain?.sendingHoldReason ?? shared.summary?.reason ?? 'Domain authentication failed: DKIM';
  return null;
}

/**
 * The sending gate for one mailbox (campaign validation, enrollment, send time, warm-up, Mailbox Health): the domain's
 * shared records plus the DKIM and SPF records of the provider this mailbox actually sends through.
 */
export function mailboxAuthenticationReason(domain: AuthDomain, account: MailboxAuthenticationIdentity, now = new Date()) {
  if (googleManagesMailboxAuthentication(account)) return null;
  const shared = sharedAuthenticationReason(domain, now);
  if (shared.reason) return shared.reason;
  const providerId = mailboxProviderId(account);
  if (!providerId) return `${account.emailAddress ?? 'This SMTP mailbox'} has no sending provider selected. Choose its provider (for example Mailpool) under Domains → ${domain?.name ?? 'its domain'} → Provider DNS records.`;
  const verdict = shared.summary?.providers?.[providerId];
  if (!verdict) return `Domain authentication for ${domain?.name ?? 'this domain'} has not been verified for ${providerLabel(providerId)}. Run Check now.`;
  return verdict.ok ? null : `Domain authentication failed for ${domain?.name ?? 'this domain'}. ${verdict.reason ?? `${providerLabel(providerId)} is not verified.`}`;
}

export async function mailboxSendingPolicy(workspaceId: string, mailboxId: string, address: string, timezone: string, now: Date) {
  const name = address.split('@').at(-1)?.toLowerCase() ?? '';
  const [domain, account, allocations] = await Promise.all([
    db().domain.findUnique({ where: { workspaceId_name: { workspaceId, name } }, select: { name: true, spfStatus: true, dkimStatus: true, dmarcStatus: true, lastCheckedAt: true, sendingHoldReason: true, authSummary: true } }),
    db().emailAccount.findFirst({ where: { id: mailboxId, workspaceId }, select: { provider: true, sendingProvider: true, emailAddress: true, connectionConfig: true } }),
    db().campaignEmailAccount.findMany({ where: { workspaceId, emailAccountId: mailboxId, campaign: { workspaceId, status: 'RUNNING', sendingPolicy: { not: Prisma.DbNull } } },
      select: { campaign: { select: { sendingPolicy: true } } } }),
  ]);
  if (!account) return { target: null, blocked: true, reason: 'Mailbox not found in this workspace' };
  const authReason = mailboxAuthenticationReason(domain, account, now);
  if (authReason) return { target: null, blocked: true, reason: authReason };
  const parsed = allocations.map(a => CampaignSendingPolicy.safeParse(a.campaign.sendingPolicy));
  if (parsed.some(p => !p.success)) return { target: null, blocked: true, reason: 'Mailbox has an invalid campaign sending policy' };
  const policies = parsed.flatMap(p => p.success ? [p.data] : []);
  if (!policies.length) return { target: null, blocked: false, reason: null };
  const domainFresh = !authReason; // the mailbox gate above already requires a fresh, passing verdict
  const today = DateTime.fromJSDate(now).setZone(timezone).startOf('day');
  const from = today.minus({ days: 30 }).toJSDate();
  const history = domainFresh && policies.some(p => p.mode === 'GRADUAL') ? await db().$queryRaw<{ sent: number; adverse: number }[]>`
    SELECT count(DISTINCT COALESCE("outboundEmailId"::text, "dedupeKey")) FILTER (WHERE type = 'SENT' AND ("outboundEmailId" IS NOT NULL OR "dedupeKey" IS NOT NULL))::int AS sent,
      count(DISTINCT COALESCE("outboundEmailId"::text, "dedupeKey")) FILTER (WHERE type <> 'SENT' AND ("outboundEmailId" IS NOT NULL OR "dedupeKey" IS NOT NULL))::int AS adverse
    FROM "EmailEvent" WHERE "workspaceId" = ${workspaceId}::uuid AND "emailAccountId" = ${mailboxId}::uuid
      AND "occurredAt" >= ${from} AND "occurredAt" < ${today.toJSDate()}
      AND type IN ('SENT', 'BOUNCED_HARD', 'BOUNCED_SOFT', 'COMPLAINED', 'FAILED')
    GROUP BY date_trunc('day', "occurredAt" AT TIME ZONE ${timezone})
  ` : [];
  const recentErrors = domainFresh && policies.some(p => p.mode === 'GRADUAL') ? await db().emailEvent.count({
    where: { workspaceId, emailAccountId: mailboxId, occurredAt: { gte: today.toJSDate() },
      type: { in: ['BOUNCED_HARD', 'BOUNCED_SOFT', 'COMPLAINED', 'FAILED'] } },
  }) : 0;
  const canIncrease = domainFresh && !recentErrors && !history.some(day => day.adverse);
  const target = Math.min(...policies.map(policy => policyTarget(policy,
    policy.mode === 'GRADUAL' ? history.filter(day => day.sent >= policy.minimumDailySample).length : 0, canIncrease)));
  return { target, blocked: false, reason: canIncrease ? 'Shared mailbox sending policy' : 'Shared mailbox sending policy with progression held for health evidence' };
}

/** Classification describes the evidence without inferring delivery or non-submission. */
export function providerFailureClass(status?: number, code?: string) {
  if (code === 'RECIPIENT_NOT_FOUND') return 'INVALID_RECIPIENT';
  if (status === 401 || code === 'invalid_grant' || code === 'InvalidAuthenticationToken') return 'AUTHENTICATION';
  if (status === 429 || code === 'TooManyRequests') return 'THROTTLED';
  if (status === 403) return 'PROVIDER_POLICY_OR_PERMISSION';
  if (status === 408 || status === undefined) return 'CONNECTION_OR_UNKNOWN';
  if (status >= 500) return 'PROVIDER_TRANSIENT';
  return 'PROVIDER_REJECTION';
}

// Status codes that mean "this mailbox does not exist or can never receive mail": 5.1.1 bad mailbox, 5.1.3 bad address
// syntax, 5.1.10 Microsoft 365 recipient not found, 5.1.6 mailbox moved, 5.2.1 mailbox disabled.
const INVALID_RECIPIENT_STATUS = ['5.1.1', '5.1.3', '5.1.10', '5.1.6'];

/**
 * Classify a bounce from its enhanced status code and the server's diagnostic text. Servers often report a missing
 * mailbox with other codes (Microsoft 365 "550 5.4.1 Recipient address rejected: Access denied") or only in words
 * ("550 User unknown"), so the text is checked too. Security/policy blocks (5.7.x) are never treated as a bad address.
 */
export function bounceFailureClass(status: string | null | undefined, diagnostic?: string | null) {
  const text = diagnostic ?? '';
  if (status && INVALID_RECIPIENT_STATUS.includes(status)) return 'INVALID_RECIPIENT';
  if ((status && ['4.4.6', '5.4.6', '5.4.14'].includes(status)) || /hop count exceeded|(?:mail|routing) loop/i.test(text)) return 'ROUTING_LOOP';
  if (status === '5.7.26') return 'AUTHENTICATION_REJECTION';
  if (status === '5.2.1') return 'MAILBOX_UNAVAILABLE';
  if (/^[45]\.2\.2$/.test(status ?? '')) return 'MAILBOX_FULL';
  if (/^5\.7\./.test(status ?? '')) return 'POLICY_REJECTION';
  if (status?.startsWith('4.')) return 'TEMPORARY_RECIPIENT_FAILURE';
  if ((!status || status === '5.0.0' || status === '5.4.1') && UNKNOWN_USER_TEXT.test(text)) return 'INVALID_RECIPIENT';
  // Microsoft 365 Directory-Based Edge Blocking rejects recipients that do not exist in the tenant with this wording.
  if (status === '5.4.1' && /recipient address rejected:\s*access denied/i.test(text)
    && /EXOSmtpErrors|\.protection\.outlook\.com|\.prod\.outlook\.com/i.test(text)) return 'INVALID_RECIPIENT';
  return 'UNKNOWN_RECIPIENT_FAILURE';
}

/** Permanent failures that prove the address will not receive mail: suppress it and mark the address invalid. */
export const DEAD_ADDRESS_CLASSES: readonly string[] = ['INVALID_RECIPIENT', 'MAILBOX_UNAVAILABLE'];
/** Permanent failures caused by the sender's reputation, content or DNS rather than by the recipient address. */
const SENDER_SIDE_CLASSES: readonly string[] = ['POLICY_REJECTION', 'AUTHENTICATION_REJECTION'];

/**
 * What to do with a recipient after a hard bounce. 'invalidate': the address is dead (suppress, lead BOUNCED, verification
 * INVALID). 'suppress': any other recipient-side permanent failure such as a forwarding loop (5.4.14) or a full mailbox;
 * sending again would bounce again (suppress, lead BOUNCED, verification kept). 'stop': the rejection is about the
 * sender, so only that campaign's sequence stops.
 */
export function hardBounceAction(failureClass: string): 'invalidate' | 'suppress' | 'stop' {
  if (DEAD_ADDRESS_CLASSES.includes(failureClass)) return 'invalidate';
  if (SENDER_SIDE_CLASSES.includes(failureClass)) return 'stop';
  return 'suppress';
}
