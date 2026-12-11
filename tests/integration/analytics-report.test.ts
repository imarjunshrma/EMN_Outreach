import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../../backend/src/core/db.js';
import * as engine from '../../backend/src/services/engine.js';
import { report, ReportQuerySchema, validTimeZone, sentEmails, sentEmailsCsv, SentListQuerySchema } from '../../backend/src/services/analytics-report.js';
import { resetDb, installFakes, createUserSession, addMailbox, addLead, type Session } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });
const ACTOR = { type: 'SYSTEM' as const };
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };
const at = (iso: string) => new Date(iso);

async function campaign(s: Session, name: string) {
  const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name, sendingWindow: ALWAYS }), ACTOR);
  await engine.saveSequence(s.workspaceId, c.id, engine.SequenceSchema.parse({ steps: [
    { delayDays: 0, variants: [{ label: 'A', subject: 'Hi', body: 'Hello' }, { label: 'B', subject: 'Hey', body: 'Hello' }] },
    { delayDays: 3, variants: [{ label: 'A', subject: 'Again', body: 'Hello again' }] },
  ] }), ACTOR);
  const full = await engine.getCampaign(s.workspaceId, c.id);
  return { id: c.id, steps: full.sequence!.steps };
}

/** One sent email (and its SENT event) for a new lead, plus optional outcomes. */
async function send(s: Session, c: Awaited<ReturnType<typeof campaign>>, mailboxId: string, opts: { sentAt: string; step?: number; variant?: 'A' | 'B'; reply?: string; bounce?: boolean; opened?: boolean; to?: string; subject?: string; category?: string }) {
  const lead = await addLead(s.workspaceId, opts.to ?? `${randomUUID().slice(0, 8)}@prospect.example`);
  const step = c.steps.find((x) => x.order === (opts.step ?? 1))!;
  const variant = step.variants.find((v) => v.label === (opts.variant ?? 'A'))!;
  const enrollment = await db().sequenceEnrollment.create({ data: { workspaceId: s.workspaceId, campaignId: c.id, leadId: lead.id, emailAccountId: mailboxId, variantSeed: 1 } });
  const o = await db().outboundEmail.create({ data: { workspaceId: s.workspaceId, campaignId: c.id, enrollmentId: enrollment.id, stepId: step.id, variantId: variant.id, emailAccountId: mailboxId,
    idempotencyKey: randomUUID(), internetMessageId: `<${randomUUID()}@x>`, status: 'SENT', toAddress: lead.email, subject: opts.subject ?? 'Idea for you', bodyText: 'Hello there.', scheduledFor: at(opts.sentAt), sentAt: at(opts.sentAt) } });
  const base = { workspaceId: s.workspaceId, campaignId: c.id, enrollmentId: enrollment.id, emailAccountId: mailboxId, leadId: lead.id };
  await db().emailEvent.create({ data: { ...base, outboundEmailId: o.id, type: 'SENT', occurredAt: at(opts.sentAt) } });
  if (opts.bounce) await db().emailEvent.create({ data: { ...base, outboundEmailId: o.id, type: 'BOUNCED_HARD', occurredAt: at(opts.sentAt) } });
  if (opts.opened) for (let i = 0; i < 3; i++) await db().emailEvent.create({ data: { ...base, outboundEmailId: o.id, type: 'OPENED', occurredAt: at(opts.sentAt) } });
  if (opts.reply) {
    // Replies are recorded against the enrollment, not the outbound email; the report attributes them.
    await db().emailEvent.create({ data: { ...base, type: 'REPLIED', occurredAt: at(opts.reply) } });
    const conv = await db().conversation.create({ data: { workspaceId: s.workspaceId, emailAccountId: mailboxId, leadId: lead.id, campaignId: c.id, providerThreadId: randomUUID(), lastMessageAt: at(opts.reply) } });
    await db().emailMessage.create({ data: { workspaceId: s.workspaceId, conversationId: conv.id, emailAccountId: mailboxId, direction: 'INBOUND', providerMessageId: randomUUID(), fromAddress: lead.email, toAddresses: [], ccAddresses: [], references: [], sentAt: at(opts.reply), category: (opts.category ?? 'INTERESTED') as never } });
  }
  return o;
}

async function fixture() {
  const s = await createUserSession('analytics@fixture.example');
  const a = await campaign(s, 'Clinics US');
  const b = await campaign(s, 'Podcasters UK');
  const m1 = await addMailbox(s.workspaceId, 'one@agency.example');
  const m2 = await addMailbox(s.workspaceId, 'two@agency.example');
  // Current period: November 2026.
  await send(s, a, m1.id, { sentAt: '2026-11-02T09:15:00Z', reply: '2026-11-03T10:00:00Z', opened: true, to: 'asha@clinic.example', subject: 'Pediatric idea' });
  await send(s, a, m1.id, { sentAt: '2026-11-02T09:45:00Z', variant: 'B', bounce: true });
  await send(s, a, m2.id, { sentAt: '2026-11-10T14:00:00Z', step: 2, reply: '2026-11-11T08:00:00Z', category: 'NOT_INTERESTED' });
  await send(s, b, m2.id, { sentAt: '2026-11-20T14:30:00Z' });
  // Previous period (October): one send, no replies.
  await send(s, a, m1.id, { sentAt: '2026-10-15T09:00:00Z' });
  return { s, a, b, m1, m2 };
}

const q = (input: Record<string, unknown>) => ReportQuerySchema.parse(input);
const range = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };

describe('analytics report', () => {
  it('summarises a date range with rates and a previous-period comparison', async () => {
    const { s } = await fixture();
    const r = await report(s.workspaceId, q(range));
    expect(r.summary).toMatchObject({ sent: 4, replies: 2, bounces: 1, opens: 1, positiveReplies: 1, replyRatePct: 50, bounceRatePct: 25, openRatePct: 25 });
    expect(r.previous).toMatchObject({ sent: 1, replies: 0 });
    expect(r.comparison.sent).toEqual({ current: 4, previous: 1, changePct: 300 });
    expect(r.comparison.replyRatePts).toBe(50);
    expect(r.filters.granularity).toBe('day');
    expect(r.series).toHaveLength(30);
    expect(r.series.find((d) => d.bucket === '2026-11-02')).toMatchObject({ sent: 2, bounces: 1 });
    expect(r.replyCategories).toEqual(expect.arrayContaining([{ category: 'INTERESTED', count: 1 }, { category: 'NOT_INTERESTED', count: 1 }]));
  });

  it('filters by campaign, mailbox and step, and breaks down by campaign, mailbox, step and variant', async () => {
    const { s, a, b, m2 } = await fixture();
    expect((await report(s.workspaceId, q({ ...range, campaignIds: b.id }))).summary).toMatchObject({ sent: 1, replies: 0, positiveReplies: 0 });
    expect((await report(s.workspaceId, q({ ...range, mailboxIds: m2.id }))).summary).toMatchObject({ sent: 2, replies: 1 });
    // The step-2 reply has no outbound id; it is attributed to the step-2 send that preceded it.
    expect((await report(s.workspaceId, q({ ...range, step: 2 }))).summary).toMatchObject({ sent: 1, replies: 1 });
    const all = await report(s.workspaceId, q(range));
    expect(all.deliveryFailures).toEqual(expect.arrayContaining([expect.objectContaining({
      campaignId: a.id, sendingDomain: 'agency.example', recipientDomain: 'prospect.example',
      provider: 'GMAIL', type: 'BOUNCED_HARD', count: 1,
    })]));
    expect(all.byCampaign.find((c) => c.id === a.id)).toMatchObject({ name: 'Clinics US', sent: 3, replies: 2 });
    expect(all.byMailbox.find((m) => m.name === 'one@agency.example')).toMatchObject({ sent: 2, replies: 1, bounces: 1 });
    expect(all.byStep).toEqual(expect.arrayContaining([
      expect.objectContaining({ campaign: 'Clinics US', stepOrder: 1, variant: 'A', sent: 1, replies: 1 }),
      expect.objectContaining({ campaign: 'Clinics US', stepOrder: 1, variant: 'B', sent: 1, replies: 0, bounces: 1 }),
    ]));
  });

  it('reports send times in the chosen time zone and groups longer ranges by week or month', async () => {
    const { s } = await fixture();
    const r = await report(s.workspaceId, q({ ...range, tz: 'Asia/Kolkata' }));
    expect(r.filters.tz).toMatch(/^Asia\/(Kolkata|Calcutta)$/);
    // 09:15 and 09:45 UTC on Monday 2 Nov are 14:45 and 15:15 in India.
    expect(r.sendTimes).toEqual(expect.arrayContaining([expect.objectContaining({ dow: 1, hour: 14, sent: 1, replies: 1 }), expect.objectContaining({ dow: 1, hour: 15, sent: 1 })]));
    expect((await report(s.workspaceId, q({ from: '2026-06-01T00:00:00Z', to: '2026-12-01T00:00:00Z' }))).filters.granularity).toBe('week');
    const monthly = await report(s.workspaceId, q({ ...range, granularity: 'month' }));
    expect(monthly.series).toEqual([expect.objectContaining({ bucket: '2026-11-01', sent: 4 })]);
    await expect(report(s.workspaceId, q({ ...range, tz: 'Mars/Base' }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(report(s.workspaceId, q({ from: range.to, to: range.from }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('keeps workspaces apart', async () => {
    await fixture();
    const other = await createUserSession('other@fixture.example');
    expect((await report(other.workspaceId, q(range))).summary.sent).toBe(0);
  });
});

describe('sent emails list', () => {
  it('lists, searches and filters sent emails by outcome, and exports CSV', async () => {
    const { s, a } = await fixture();
    const list = (input: Record<string, unknown>) => sentEmails(s.workspaceId, SentListQuerySchema.parse({ ...range, ...input }));
    const all = await list({});
    expect(all.total).toBe(4);
    expect(all.data[0].sentAt.toISOString()).toBe('2026-11-20T14:30:00.000Z');
    expect((await list({ q: 'asha@' })).data).toEqual([expect.objectContaining({ toAddress: 'asha@clinic.example', subject: 'Pediatric idea', replied: true, opened: true, campaign: 'Clinics US', step: 1, variant: 'A', mailbox: 'one@agency.example' })]);
    expect((await list({ outcome: 'replied' })).total).toBe(2);
    expect((await list({ outcome: 'no_reply' })).total).toBe(2);
    expect((await list({ outcome: 'bounced' })).total).toBe(1);
    expect((await list({ campaignIds: a.id, step: 1 })).total).toBe(2);
    const csv = await sentEmailsCsv(s.workspaceId, SentListQuerySchema.parse({ ...range, q: 'asha@' }));
    expect(csv.split('\n')[0]).toBe('Sent at,To,Subject,Campaign,Step,Variant,Mailbox,Replied,Bounced,Opened');
    expect(csv).toContain('asha@clinic.example,Pediatric idea,Clinics US,1,A,one@agency.example,yes,no,yes');
  });
});

describe('report time zones', () => {
  it('accepts the older names browsers report, such as Asia/Calcutta', async () => {
    expect(await validTimeZone('Asia/Calcutta')).toMatch(/^Asia\/(Kolkata|Calcutta)$/);
    expect(await validTimeZone(undefined)).toBe('UTC');
    await expect(validTimeZone('Mars/Olympus')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const s = await createUserSession('tz@fixture.example');
    const to = new Date(); const from = new Date(to.getTime() - 14 * 86_400_000);
    const r = await report(s.workspaceId, ReportQuerySchema.parse({ from: from.toISOString(), to: to.toISOString(), tz: 'Asia/Calcutta' }));
    expect(r.filters.tz).toMatch(/^Asia\//);
    expect(r.series.length).toBeGreaterThan(0);
  });
});
