/**
 * Filterable analytics: one report for a date range, campaigns, mailboxes and a sequence step, with the
 * previous period for comparison. Everything comes from recorded rows:
 *   - EmailEvent: sends, replies, bounces, unsubscribes, complaints, failures, opens, clicks;
 *   - EmailMessage / Conversation: reply categories;
 *   - LeadStatusChange: meetings; LeadPersonalization: AI draft outcomes.
 * A reply without a recorded outbound email is attributed to the latest preceding send in its enrollment,
 * so step, variant and send-time breakdowns include it.
 */
import { z } from 'zod';
import { db, Prisma } from '../core/db.js';
import { AppError } from '../core/errors.js';

const uuidList = z.string().max(4000).optional().transform((value, ctx) => {
  const ids = (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  if (ids.some((id) => !z.uuid().safeParse(id).success)) { ctx.addIssue({ code: 'custom', message: 'Invalid id in list' }); return z.NEVER; }
  return [...new Set(ids)].slice(0, 100);
});

export const ReportQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  days: z.coerce.number().int().min(1).max(730).optional(),
  campaignIds: uuidList,
  mailboxIds: uuidList,
  step: z.coerce.number().int().min(1).max(50).optional(),
  granularity: z.enum(['day', 'week', 'month']).optional(),
  tz: z.string().max(64).optional(),
});
export type ReportQuery = z.infer<typeof ReportQuerySchema>;

export const SentListQuerySchema = ReportQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  outcome: z.enum(['any', 'replied', 'no_reply', 'bounced', 'opened']).default('any'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const DAY = 86_400_000;
const POSITIVE = ['INTERESTED', 'WANTS_PRICING', 'WANTS_MEETING', 'NEEDS_INFO'];

// Older IANA names some browsers still report (Chrome in India says "Asia/Calcutta"). Postgres builds without the
// "backward" links reject them, so map them to the current name before the zone reaches SQL.
const ZONE_ALIASES: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Dacca': 'Asia/Dhaka', 'Asia/Thimbu': 'Asia/Thimphu', 'Asia/Ulan_Bator': 'Asia/Ulaanbaatar', 'Europe/Kiev': 'Europe/Kyiv',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires', 'Atlantic/Faeroe': 'Atlantic/Faroe', 'Pacific/Truk': 'Pacific/Chuuk',
  'Pacific/Ponape': 'Pacific/Pohnpei', 'Australia/Canberra': 'Australia/Sydney', 'US/Eastern': 'America/New_York', 'US/Central': 'America/Chicago',
  'US/Mountain': 'America/Denver', 'US/Pacific': 'America/Los_Angeles', 'GMT': 'UTC', 'Etc/UTC': 'UTC', 'Etc/GMT': 'UTC',
};
const knownZones = new Map<string, boolean>();

/** A time zone Postgres accepts: the given one, its current name, or UTC when the database knows neither. */
export async function validTimeZone(tz?: string) {
  if (!tz) return 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new AppError('VALIDATION_FAILED', `Unknown time zone ${tz}`, 400); }
  for (const name of [tz, ZONE_ALIASES[tz], ...Object.keys(ZONE_ALIASES).filter((name) => ZONE_ALIASES[name] === tz)].filter((n): n is string => !!n)) {
    if (!knownZones.has(name)) {
      const rows = await db().$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok FROM pg_timezone_names WHERE name = ${name} LIMIT 1`;
      knownZones.set(name, rows.length > 0);
    }
    if (knownZones.get(name)) return name;
  }
  return 'UTC';
}

export function resolveRange(q: Pick<ReportQuery, 'from' | 'to' | 'days' | 'granularity'>, now = new Date()) {
  const to = q.to ?? now;
  const from = q.from ?? new Date(to.getTime() - (q.days ?? 30) * DAY);
  if (!(from < to)) throw new AppError('VALIDATION_FAILED', 'The start date must be before the end date.', 400);
  if (to.getTime() - from.getTime() > 731 * DAY) throw new AppError('VALIDATION_FAILED', 'Choose a range of two years or less.', 400);
  const span = to.getTime() - from.getTime();
  const granularity = q.granularity ?? (span <= 62 * DAY ? 'day' : span <= 366 * DAY ? 'week' : 'month');
  return { from, to, previousFrom: new Date(from.getTime() - span), previousTo: from, granularity } as const;
}

/** Events in range with filters applied, each attributed to an outbound email where possible. */
function eventsCte(workspaceId: string, from: Date, to: Date, q: ReportQuery) {
  const campaign = q.campaignIds?.length ? Prisma.sql`AND e."campaignId" IN (${Prisma.join(q.campaignIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty;
  const mailbox = q.mailboxIds?.length ? Prisma.sql`AND e."emailAccountId" IN (${Prisma.join(q.mailboxIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty;
  const step = q.step ? Prisma.sql`WHERE s."order" = ${q.step}` : Prisma.empty;
  return Prisma.sql`
    WITH raw AS (
      SELECT e.id, e.type::text AS type, e."occurredAt", e."campaignId", e."emailAccountId", e."enrollmentId", e.metadata,
        COALESCE(e."outboundEmailId", CASE WHEN e."enrollmentId" IS NOT NULL THEN (
          SELECT o.id FROM "OutboundEmail" o
          WHERE o."enrollmentId" = e."enrollmentId" AND o.status = 'SENT' AND o."sentAt" <= e."occurredAt"
          ORDER BY o."sentAt" DESC, o.id DESC LIMIT 1) END) AS "outboundId"
      FROM "EmailEvent" e
      WHERE e."workspaceId" = ${workspaceId}::uuid AND e."occurredAt" >= ${from} AND e."occurredAt" < ${to}
        AND e.type IN ('SENT','REPLIED','AUTO_REPLIED','BOUNCED_HARD','BOUNCED_SOFT','DSN_REPORTED','UNSUBSCRIBED','COMPLAINED','FAILED','OPENED','CLICKED')
        ${campaign} ${mailbox}
    ), ev AS (
      SELECT raw.*, o."toAddress", o."sentAt" AS "sendAt", s."order" AS "stepOrder", v.label AS variant
      FROM raw
      LEFT JOIN "OutboundEmail" o ON o.id = raw."outboundId"
      LEFT JOIN "SequenceStep" s ON s.id = o."stepId"
      LEFT JOIN "SequenceStepVariant" v ON v.id = o."variantId"
      ${step}
    )`;
}

const METRICS = Prisma.sql`
  count(*) FILTER (WHERE type = 'SENT')::int AS sent,
  count(DISTINCT COALESCE("enrollmentId"::text, id::text)) FILTER (WHERE type = 'REPLIED')::int AS replies,
  count(*) FILTER (WHERE type = 'AUTO_REPLIED')::int AS "autoReplies",
  count(*) FILTER (WHERE type = 'BOUNCED_HARD' AND ("outboundId" IS NULL OR "sendAt" IS NOT NULL))::int AS bounces,
  count(*) FILTER (WHERE type = 'BOUNCED_SOFT')::int AS "softBounces",
  count(*) FILTER (WHERE type = 'UNSUBSCRIBED')::int AS unsubscribes,
  count(*) FILTER (WHERE type = 'COMPLAINED')::int AS complaints,
  count(*) FILTER (WHERE type = 'FAILED')::int AS failures,
  count(DISTINCT COALESCE("outboundId"::text, id::text)) FILTER (WHERE type = 'OPENED')::int AS opens,
  count(DISTINCT COALESCE("outboundId"::text, id::text)) FILTER (WHERE type = 'CLICKED')::int AS clicks`;

type Metrics = { sent: number; replies: number; autoReplies: number; bounces: number; softBounces: number; unsubscribes: number; complaints: number; failures: number; opens: number; clicks: number };
const EMPTY: Metrics = { sent: 0, replies: 0, autoReplies: 0, bounces: 0, softBounces: 0, unsubscribes: 0, complaints: 0, failures: 0, opens: 0, clicks: 0 };
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);
const withRates = <T extends Metrics>(m: T) => ({ ...m,
  replyRatePct: pct(m.replies, m.sent), bounceRatePct: pct(m.bounces, m.sent), softBounceRatePct: pct(m.softBounces, m.sent), complaintRatePct: pct(m.complaints, m.sent), unsubscribeRatePct: pct(m.unsubscribes, m.sent),
  openRatePct: pct(m.opens, m.sent), clickRatePct: pct(m.clicks, m.sent) });

async function summary(workspaceId: string, from: Date, to: Date, q: ReportQuery) {
  const [metrics] = await db().$queryRaw<Metrics[]>`${eventsCte(workspaceId, from, to, q)} SELECT ${METRICS} FROM ev`;
  const replyFilter = replyMessagesWhere(workspaceId, from, to, q);
  const positive = await db().$queryRaw<Array<{ n: number }>>`
    SELECT count(DISTINCT m."conversationId")::int AS n FROM "EmailMessage" m JOIN "Conversation" c ON c.id = m."conversationId"
    WHERE ${replyFilter} AND m.category::text IN (${Prisma.join(POSITIVE)})`;
  const enrolled = q.campaignIds?.length ? Prisma.sql`AND l."leadId" IN (SELECT "leadId" FROM "SequenceEnrollment" WHERE "workspaceId" = ${workspaceId}::uuid AND "campaignId" IN (${Prisma.join(q.campaignIds.map((id) => Prisma.sql`${id}::uuid`))}))` : Prisma.empty;
  const meetings = await db().$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM "LeadStatusChange" l WHERE l."workspaceId" = ${workspaceId}::uuid AND l."toStatus" = 'MEETING_BOOKED' AND l."createdAt" >= ${from} AND l."createdAt" < ${to} ${enrolled}`;
  const m = { ...EMPTY, ...(metrics ?? {}) };
  const positiveReplies = positive[0]?.n ?? 0;
  const meetingsBooked = meetings[0]?.n ?? 0;
  return { ...withRates(m), positiveReplies, positiveReplyRatePct: pct(positiveReplies, m.sent), meetingsBooked, meetingRatePct: pct(meetingsBooked, m.sent) };
}

function replyMessagesWhere(workspaceId: string, from: Date, to: Date, q: ReportQuery) {
  return Prisma.sql`m."workspaceId" = ${workspaceId}::uuid AND m.direction = 'INBOUND' AND m."sentAt" >= ${from} AND m."sentAt" < ${to}
    ${q.campaignIds?.length ? Prisma.sql`AND c."campaignId" IN (${Prisma.join(q.campaignIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty}
    ${q.mailboxIds?.length ? Prisma.sql`AND c."emailAccountId" IN (${Prisma.join(q.mailboxIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty}`;
}

function bucketKeys(from: Date, to: Date, granularity: 'day' | 'week' | 'month', tz: string) {
  // Bucket labels in the report time zone, generated by the database so they match the grouped rows exactly.
  return db().$queryRaw<Array<{ bucket: string }>>`
    SELECT to_char(g, 'YYYY-MM-DD') AS bucket FROM generate_series(
      date_trunc(${granularity}, ${from.toISOString()}::timestamptz AT TIME ZONE ${tz}),
      date_trunc(${granularity}, ${new Date(to.getTime() - 1).toISOString()}::timestamptz AT TIME ZONE ${tz}),
      ('1 ' || ${granularity})::interval) g`;
}

export async function report(workspaceId: string, input: ReportQuery) {
  const tz = await validTimeZone(input.tz);
  const range = resolveRange(input);
  const { from, to, granularity } = range;
  const cte = eventsCte(workspaceId, from, to, input);
  const [current, previous, buckets, series, byCampaign, byMailbox, byStep, sendTimes, categories, drafts, holds, campaigns, mailboxes, deliveryFailures] = await Promise.all([
    summary(workspaceId, from, to, input),
    summary(workspaceId, range.previousFrom, range.previousTo, input),
    bucketKeys(from, to, granularity, tz),
    db().$queryRaw<Array<Metrics & { bucket: string }>>`${cte}
      SELECT to_char(date_trunc(${granularity}, "occurredAt" AT TIME ZONE ${tz}), 'YYYY-MM-DD') AS bucket, ${METRICS} FROM ev GROUP BY 1 ORDER BY 1`,
    db().$queryRaw<Array<Metrics & { id: string | null }>>`${cte} SELECT "campaignId" AS id, ${METRICS} FROM ev GROUP BY 1`,
    db().$queryRaw<Array<Metrics & { id: string | null }>>`${cte} SELECT "emailAccountId" AS id, ${METRICS} FROM ev GROUP BY 1`,
    db().$queryRaw<Array<Metrics & { campaignId: string | null; stepOrder: number | null; variant: string | null }>>`${cte}
      SELECT "campaignId", "stepOrder", variant, ${METRICS} FROM ev WHERE "stepOrder" IS NOT NULL GROUP BY 1, 2, 3 ORDER BY 2, 3`,
    db().$queryRaw<Array<{ dow: number; hour: number; sent: number; replies: number }>>`${cte}
      SELECT extract(isodow FROM "sendAt" AT TIME ZONE ${tz})::int AS dow, extract(hour FROM "sendAt" AT TIME ZONE ${tz})::int AS hour,
        count(*) FILTER (WHERE type = 'SENT')::int AS sent,
        count(DISTINCT COALESCE("enrollmentId"::text, id::text)) FILTER (WHERE type = 'REPLIED')::int AS replies
      FROM ev WHERE "sendAt" IS NOT NULL GROUP BY 1, 2`,
    db().$queryRaw<Array<{ category: string | null; n: number }>>`
      SELECT m.category::text AS category, count(*)::int AS n FROM "EmailMessage" m JOIN "Conversation" c ON c.id = m."conversationId"
      WHERE ${replyMessagesWhere(workspaceId, from, to, input)} GROUP BY 1 ORDER BY 2 DESC`,
    db().leadPersonalization.groupBy({ by: ['status'], where: draftWhere(workspaceId, from, to, input), _count: { _all: true } }),
    db().leadPersonalization.findMany({ where: { ...draftWhere(workspaceId, from, to, input), status: { in: ['BLOCKED', 'NEEDS_RESEARCH', 'SKIPPED', 'FAILED'] }, error: { not: null } }, select: { error: true }, take: 5000 }),
    db().campaign.findMany({ where: { workspaceId }, select: { id: true, name: true, status: true }, orderBy: { createdAt: 'desc' } }),
    db().emailAccount.findMany({ where: { workspaceId }, select: { id: true, emailAddress: true, status: true }, orderBy: { emailAddress: 'asc' } }),
    db().$queryRaw<Array<{ campaignId: string | null; mailboxId: string | null; sendingDomain: string | null; provider: string | null; recipientDomain: string | null; category: string; type: string; count: number }>>`${cte}
      SELECT ev."campaignId", ev."emailAccountId" AS "mailboxId",
        reverse(split_part(reverse(m."emailAddress"), '@', 1)) AS "sendingDomain",
        COALESCE(m."sendingProvider", m.provider::text) AS provider,
        NULLIF(reverse(split_part(reverse(COALESCE(ev."toAddress", ev.metadata->>'recipient')), '@', 1)), '') AS "recipientDomain",
        COALESCE(ev.metadata->>'failureClass', 'UNCLASSIFIED') AS category, ev.type,
        count(DISTINCT COALESCE(ev."outboundId"::text, ev.id::text))::int AS count
      FROM ev LEFT JOIN "EmailAccount" m ON m.id = ev."emailAccountId" AND m."workspaceId" = ${workspaceId}::uuid
      WHERE ev.type IN ('BOUNCED_HARD', 'BOUNCED_SOFT', 'DSN_REPORTED', 'COMPLAINED')
        OR (ev.type = 'FAILED' AND ev.metadata ? 'smtpCode')
      GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY count DESC, 1, 2, 5, 6, 7 LIMIT 250`,

  ]);
  const campaignName = new Map(campaigns.map((c) => [c.id, c.name]));
  const mailboxName = new Map(mailboxes.map((m) => [m.id, m.emailAddress]));
  const seriesByBucket = new Map(series.map((row) => [row.bucket, row]));
  const delta = (a: number | null, b: number | null) => (a === null || b === null ? null : Math.round((a - b) * 10) / 10);
  const change = (key: 'sent' | 'replies' | 'positiveReplies' | 'meetingsBooked' | 'bounces' | 'unsubscribes' | 'opens' | 'clicks') =>
    ({ current: current[key], previous: previous[key], changePct: previous[key] ? Math.round(((current[key] - previous[key]) / previous[key]) * 1000) / 10 : null });
  const draftCount = (s: string) => drafts.find((d) => d.status === s)?._count._all ?? 0;
  const holdReasons = new Map<string, number>();
  for (const h of holds) {
    const code = /^([A-Z_]{4,})[:\s]/.exec(h.error ?? '')?.[1] ?? 'OTHER';
    holdReasons.set(code, (holdReasons.get(code) ?? 0) + 1);
  }
  return {
    filters: { from: from.toISOString(), to: to.toISOString(), previousFrom: range.previousFrom.toISOString(), previousTo: range.previousTo.toISOString(), granularity, tz,
      campaignIds: input.campaignIds ?? [], mailboxIds: input.mailboxIds ?? [], step: input.step ?? null },
    options: { campaigns, mailboxes },
    summary: current,
    previous,
    comparison: {
      sent: change('sent'), replies: change('replies'), positiveReplies: change('positiveReplies'), meetingsBooked: change('meetingsBooked'),
      bounces: change('bounces'), unsubscribes: change('unsubscribes'), opens: change('opens'), clicks: change('clicks'),
      replyRatePts: delta(current.replyRatePct, previous.replyRatePct), bounceRatePts: delta(current.bounceRatePct, previous.bounceRatePct),
    },
    series: buckets.map(({ bucket }) => withRates({ ...EMPTY, ...(seriesByBucket.get(bucket) ?? {}), bucket } as Metrics & { bucket: string })),
    byCampaign: byCampaign.map((row) => withRates({ ...row, name: row.id ? campaignName.get(row.id) ?? 'Deleted campaign' : 'No campaign' })).sort((a, b) => b.sent - a.sent),
    byMailbox: byMailbox.map((row) => withRates({ ...row, name: row.id ? mailboxName.get(row.id) ?? 'Removed mailbox' : 'Unknown mailbox' })).sort((a, b) => b.sent - a.sent),
    byStep: byStep.map((row) => withRates({ ...row, campaign: row.campaignId ? campaignName.get(row.campaignId) ?? 'Deleted campaign' : '—' })),
    sendTimes: sendTimes.map((row) => ({ ...row, replyRatePct: pct(row.replies, row.sent) })),
    deliveryFailures,
    replyCategories: categories.map((row) => ({ category: row.category ?? 'UNCLASSIFIED', count: row.n })),
    aiDrafts: {
      generated: draftCount('GENERATED'), approved: draftCount('APPROVED'), held: draftCount('BLOCKED'), needsResearch: draftCount('NEEDS_RESEARCH'),
      skipped: draftCount('SKIPPED'), failed: draftCount('FAILED'),
      holdReasons: [...holdReasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    },
    notes: {
      attribution: 'A reply is attributed to the latest preceding send in its sequence, so step, variant and send-time figures include it.',
      opens: 'Opens and clicks are counted once per email and only when tracking is enabled; privacy proxies can inflate opens.',
      filters: 'Reply categories and meetings follow the campaign and mailbox filters but not the step filter. AI draft outcomes follow the campaign filter. Bounce rates use recorded sends as the denominator and exclude attributable SMTP rejections before acceptance.',
    },
  };
}

function draftWhere(workspaceId: string, from: Date, to: Date, q: ReportQuery): Prisma.LeadPersonalizationWhereInput {
  return { workspaceId, updatedAt: { gte: from, lt: to }, ...(q.campaignIds?.length ? { campaignId: { in: q.campaignIds } } : {}) };
}

/** Every email actually sent in the range, newest first, with what happened after it. */
export async function sentEmails(workspaceId: string, input: z.infer<typeof SentListQuerySchema>) {
  const range = resolveRange(input);
  const filters = Prisma.sql`o."workspaceId" = ${workspaceId}::uuid AND o.status = 'SENT' AND o."sentAt" >= ${range.from} AND o."sentAt" < ${range.to}
    ${input.campaignIds?.length ? Prisma.sql`AND o."campaignId" IN (${Prisma.join(input.campaignIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty}
    ${input.mailboxIds?.length ? Prisma.sql`AND o."emailAccountId" IN (${Prisma.join(input.mailboxIds.map((id) => Prisma.sql`${id}::uuid`))})` : Prisma.empty}
    ${input.step ? Prisma.sql`AND s."order" = ${input.step}` : Prisma.empty}
    ${input.q ? Prisma.sql`AND (o."toAddress" ILIKE ${`%${input.q}%`} OR o.subject ILIKE ${`%${input.q}%`})` : Prisma.empty}`;
  const outcome = input.outcome === 'replied' ? Prisma.sql`WHERE replied` : input.outcome === 'no_reply' ? Prisma.sql`WHERE NOT replied`
    : input.outcome === 'bounced' ? Prisma.sql`WHERE bounced` : input.outcome === 'opened' ? Prisma.sql`WHERE opened` : Prisma.empty;
  const base = Prisma.sql`
    WITH sent AS (
      SELECT o.id, o."toAddress", o.subject, o."sentAt", o."campaignId", o."emailAccountId", s."order" AS step, v.label AS variant, cp.name AS campaign, a."emailAddress" AS mailbox,
        EXISTS (SELECT 1 FROM "EmailEvent" r WHERE r."enrollmentId" = o."enrollmentId" AND r.type = 'REPLIED' AND r."occurredAt" >= o."sentAt"
          AND NOT EXISTS (SELECT 1 FROM "OutboundEmail" later WHERE later."enrollmentId" = o."enrollmentId" AND later.status = 'SENT' AND later."sentAt" > o."sentAt" AND later."sentAt" <= r."occurredAt")) AS replied,
        EXISTS (SELECT 1 FROM "EmailEvent" b WHERE b."outboundEmailId" = o.id AND b.type IN ('BOUNCED_HARD','BOUNCED_SOFT')) AS bounced,
        EXISTS (SELECT 1 FROM "EmailEvent" p WHERE p."outboundEmailId" = o.id AND p.type = 'OPENED') AS opened
      FROM "OutboundEmail" o
      JOIN "SequenceStep" s ON s.id = o."stepId" JOIN "SequenceStepVariant" v ON v.id = o."variantId"
      JOIN "Campaign" cp ON cp.id = o."campaignId" JOIN "EmailAccount" a ON a.id = o."emailAccountId"
      WHERE ${filters}
    )`;
  const [rows, total] = await Promise.all([
    db().$queryRaw<Array<{ id: string; toAddress: string; subject: string | null; sentAt: Date; campaign: string; mailbox: string; step: number; variant: string; replied: boolean; bounced: boolean; opened: boolean }>>`${base}
      SELECT * FROM sent ${outcome} ORDER BY "sentAt" DESC, id DESC LIMIT ${input.pageSize} OFFSET ${(input.page - 1) * input.pageSize}`,
    db().$queryRaw<Array<{ n: number }>>`${base} SELECT count(*)::int AS n FROM sent ${outcome}`,
  ]);
  const count = total[0]?.n ?? 0;
  return { data: rows, total: count, page: input.page, pageSize: input.pageSize, totalPages: Math.max(1, Math.ceil(count / input.pageSize)) };
}

export async function sentEmailsCsv(workspaceId: string, input: z.infer<typeof SentListQuerySchema>) {
  const rows: string[] = ['Sent at,To,Subject,Campaign,Step,Variant,Mailbox,Replied,Bounced,Opened'];
  const cell = (v: unknown) => { const s = String(v ?? ''); const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  for (let page = 1; page <= 100; page++) {
    const r = await sentEmails(workspaceId, { ...input, page, pageSize: 200 });
    for (const e of r.data) rows.push([e.sentAt.toISOString(), e.toAddress, e.subject, e.campaign, e.step, e.variant, e.mailbox, e.replied ? 'yes' : 'no', e.bounced ? 'yes' : 'no', e.opened ? 'yes' : 'no'].map(cell).join(','));
    if (page >= r.totalPages) break;
  }
  return rows.join('\n') + '\n';
}
