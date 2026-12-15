import { Worker } from 'bullmq';
import { queue, QUEUES } from '../../backend/src/core/queues.js';
import { newRedis } from '../../backend/src/core/redis.js';
import { processorFor } from '../../worker/src/processors.js';
import { campaignStartFromLocal } from '../../shared/src/schedule.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptSecret } from '../../backend/src/services/workspace.js';
import { db, Prisma } from '../../backend/src/core/db.js';
import { bulkAction, BulkActionSchema } from '../../backend/src/services/leads.js';
import { sendReply } from '../../backend/src/services/inbox.js';
import { domainAuthentication } from '../../backend/src/services/domain-auth.js';
import * as engine from '../../backend/src/services/engine.js';
import * as business from '../../backend/src/services/business-knowledge.js';
import * as personalization from '../../backend/src/services/personalization.js';
import { sha256 } from '../../backend/src/core/crypto.js';
import { ProviderError } from '../../integrations/src/http.js';
import { resetDb, installFakes, createUserSession, addMailbox, addCampaignLead, confirmCampaignLeadFixture, addAiProvider, MONDAY_10_UTC, type Session } from '../helpers/harness.js';
import type { FakeEmailProvider, FakeAi } from '../helpers/fakes.js';

let fakes: ReturnType<typeof installFakes>;
beforeEach(async () => { await resetDb(); fakes = installFakes(); });

const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false };

async function setupCampaign(s: Session, opts: { leads?: number; steps?: unknown[]; settings?: Record<string, unknown> } = {}) {
  const h = { 'x-csrf-token': s.csrf };
  const mailbox = await addMailbox(s.workspaceId);
  const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'Targets' } });
  const leads = [];
  for (let i = 0; i < (opts.leads ?? 1); i++) {
    const l = await addCampaignLead(s.workspaceId, `lead${i}@client${i}.com`, { firstName: `Lead${i}`, timezone: 'UTC' });
    await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId: list.id, leadId: l.id } });
    leads.push(l);
  }
  const c = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns`).set(h).send({ name: 'Podcast founders', sendingWindow: ALWAYS, reviewMode: 'NONE', ...(opts.settings ?? {}) });
  expect(c.status).toBe(201);
  const steps = opts.steps ?? [
    { delayDays: 0, variants: [{ label: 'A', subject: 'Idea for {{company.name|your show}}', body: 'Hi {{firstName}},\n\nQuick idea.\n\n{{sender.name}}' }, { label: 'B', subject: 'Question, {{firstName}}', body: 'Hi {{firstName}}, a question.' }] },
    { delayDays: 3, threadMode: 'REPLY_IN_THREAD', variants: [{ label: 'A', subject: '', body: 'Following up, {{firstName}}.' }] },
  ];
  expect((await s.agent.put(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/sequence`).set(h).send({ steps })).status).toBe(200);
  expect((await s.agent.put(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/lists`).set(h).send({ listIds: [list.id] })).status).toBe(200);
  expect((await s.agent.put(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/accounts`).set(h).send({ accountIds: [mailbox.id] })).status).toBe(200);
  return { campaignId: c.body.id as string, mailbox, list, leads, h };
}

async function approveAndStart(s: Session, campaignId: string) {
  const h = { 'x-csrf-token': s.csrf };
  const sub = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/submit`).set(h);
  expect(sub.status, JSON.stringify(sub.body)).toBe(200);
  expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/approve`).set(h)).status).toBe(200);
  expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/start`).set(h)).status).toBe(200);
}

/** Runs scheduler + prepare + send for everything due at `now`. */
async function runPipeline(now: Date) {
  await engine.tick(now);
  for (const o of await db().outboundEmail.findMany({ where: { status: 'PENDING' } })) await engine.prepareOutbound(o.workspaceId, o.id);
  const results = [];
  for (const o of await db().outboundEmail.findMany({ where: { status: 'QUEUED' } })) results.push(await engine.sendOutbound(o.workspaceId, o.id, now));
  return results;
}

it('connects Gmail SMTP and sends a campaign, follow-up and inbox reply without customer DNS records', async () => {
  const s = await createUserSession('gmail-smtp-owner@example.test');
  const { campaignId, h } = await setupCampaign(s);
  const config = {
    emailAddress: 'fixture@gmail.com', username: 'fixture@gmail.com', password: 'mock-app-password',
    smtpHost: 'smtp.gmail.com', smtpPort: 587, smtpSecure: false,
    imapHost: 'imap.gmail.com', imapPort: 993, imapSecure: true,
  };
  const url = `/api/v1/w/${s.workspaceId}/email-accounts/smtp`;
  const connected = await s.agent.post(url).set(h).send(config);
  expect(connected.status).toBe(201);
  const mailbox = connected.body;
  expect(mailbox).not.toHaveProperty('connectionConfig');
  expect(await db().domainDnsRequirement.count({ where: { domainId: mailbox.domainId } })).toBe(0);
  expect(await domainAuthentication(s.workspaceId, mailbox.domainId)).toMatchObject({ providerManaged: true, sendingHoldReason: null, mailboxes: [{ authentication: null }] });
  const domains = await s.agent.get(`/api/v1/w/${s.workspaceId}/domains`);
  expect(domains.body).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'gmail.com', providerManaged: true })]));
  expect(JSON.stringify(domains.body)).not.toContain('connectionConfig');
  const guidance = await s.agent.get(`/api/v1/w/${s.workspaceId}/domains/${mailbox.domainId}/recommended-records`);
  expect(guidance.body).toMatchObject({ providerManaged: true, records: [] });

  await engine.setCampaignAccounts(s.workspaceId, campaignId, [mailbox.id], { type: 'SYSTEM' });
  await approveAndStart(s, campaignId);
  expect(await runPipeline(MONDAY_10_UTC)).toMatchObject([{ outcome: 'sent' }]);
  const enrollment = await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } });
  expect(await runPipeline(enrollment.nextActionAt!)).toMatchObject([{ outcome: 'sent' }]);
  const conversation = await db().conversation.findFirstOrThrow({ where: { campaignId } });
  await sendReply(s.workspaceId, conversation.id, 'A mock inbox reply', s.userId);
  expect(fakes.smtp.sent).toHaveLength(3);
  expect(fakes.smtp.sent.every(message => message.from.address === config.emailAddress)).toBe(true);

  vi.spyOn(fakes.smtp, 'testConnection').mockRejectedValueOnce(new ProviderError('smtp', 'SMTP authentication failed', 401));
  expect((await s.agent.post(url).set(h).send({ ...config, emailAddress: 'another@gmail.com' })).status).toBe(400);
});

describe('campaign lifecycle & approval', () => {
  it('sends one personalized message for a single email campaign', async () => {
    const s = await createUserSession('owner@x.com');
    const mailbox = await addMailbox(s.workspaceId);
    const lead = await addCampaignLead(s.workspaceId, 'recruiter@example.com', { firstName: 'Morgan' });
    const list = await db().leadList.create({ data: {
      workspaceId: s.workspaceId, name: 'Recruiters',
      members: { create: { workspaceId: s.workspaceId, leadId: lead.id } },
    } });
    const path = `/api/v1/w/${s.workspaceId}/campaigns`;
    const h = { 'x-csrf-token': s.csrf };
    const message = { subject: 'Application', body: 'Hi {{firstName|there}}, here is my CV link: https://example.com/cv', listId: list.id, accountId: mailbox.id };
    const created = await s.agent.post(path).set(h).send({ name: 'Job applications', contentSource: 'single', singleMessage: message, sendingWindow: ALWAYS });
    expect(created.status).toBe(201);
    expect(created.body.singleEmail).toBe(true);
    const step = { delayDays: 0, variants: [{ label: 'A', subject: message.subject, body: message.body }] };
    expect((await s.agent.put(`${path}/${created.body.id}/sequence`).set(h).send({ steps: [step, step] })).status).toBe(400);
    await approveAndStart(s, created.body.id);
    await runPipeline(MONDAY_10_UTC);
    await runPipeline(new Date(MONDAY_10_UTC.getTime() + 4 * 86_400_000));
    expect(fakes.gmail.sent).toHaveLength(1);
    expect(fakes.gmail.sent[0]).toMatchObject({ to: lead.emailNormalized, subject: 'Application', text: expect.stringContaining('Hi Morgan,') });
  });

  it('blocks submission while required setup is missing', async () => {
    const s = await createUserSession('owner@x.com');
    await db().workspace.update({ where: { id: s.workspaceId }, data: { postalAddress: null } });
    const c = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns`).set('x-csrf-token', s.csrf).send({ name: 'C' });
    const v = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/validate`).set('x-csrf-token', s.csrf);
    expect(v.body.blocking.join(' ')).toMatch(/lead list/);
    expect(v.body.blocking.join(' ')).toMatch(/mailbox/);
    expect(v.body.blocking.join(' ')).toMatch(/postal address/);
    const sub = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/submit`).set('x-csrf-token', s.csrf);
    expect(sub.body.error.code).toBe('CAMPAIGN_INVALID');
  });

  it('never sends an unapproved campaign; editing after approval stops sending until re-approved', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId, h } = await setupCampaign(s);
    // Cannot start without approval
    expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/start`).set(h)).status).toBe(409);
    await approveAndStart(s, campaignId);
    // Edit after approval → back to PENDING_APPROVAL, scheduler does nothing
    await s.agent.patch(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}`).set(h).send({ dailySendLimit: 99 });
    const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(c.status).toBe('PENDING_APPROVAL');
    await runPipeline(MONDAY_10_UTC);
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('pauses automatically when content is changed behind the approval (hash mismatch)', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await db().sequenceStepVariant.updateMany({ where: { workspaceId: s.workspaceId }, data: { body: 'tampered {{firstName}}' } });
    await engine.tick(MONDAY_10_UTC);
    const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(c.status).toBe('PAUSED');
    expect(c.pauseReason).toMatch(/content changed/);
    expect(fakes.gmail.sent).toHaveLength(0);
  });
});

describe('scheduled dispatch recovery', () => {
  it('persists a zoned start and enrolls only when that instant becomes due', async () => {
    const s = await createUserSession('schedule@fixture.example');
    const timezone = 'America/Los_Angeles';
    const due = campaignStartFromLocal('2030-01-07T09:00', timezone)!;
    const { campaignId, h } = await setupCampaign(s, { settings: { scheduledStartAt: due.toISOString(), timezone } });
    const patched = await s.agent.patch(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}`).set(h).send({ name: 'Renamed campaign' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ timezone, scheduledStartAt: due.toISOString(), reviewMode: 'NONE' });
    await approveAndStart(s, campaignId);
    const campaign = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(campaign).toMatchObject({ timezone, scheduledStartAt: new Date('2030-01-07T17:00:00Z') });
    const scheduler = queue(QUEUES.scheduler);
    const id = engine.campaignStartJobId(campaign);
    const job = await scheduler.getJob(id);
    expect(await job?.getState()).toBe('delayed');
    expect(job!.timestamp + job!.delay).toBeCloseTo(due.getTime(), -2);
    await job!.remove();
    expect(await scheduler.getJob(id)).toBeUndefined();
    await engine.tick(new Date(due.getTime() - 1_000));
    expect(await (await scheduler.getJob(id))?.getState()).toBe('delayed');
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    await Promise.all([engine.tick(due, campaignId, s.workspaceId), engine.tick(due, campaignId, s.workspaceId)]);
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(1);
    const outbound = await db().outboundEmail.findMany({ where: { campaignId } });
    expect(outbound).toHaveLength(1);
    expect(await queue(QUEUES.prepare).getJob(`prepare-${outbound[0].id}`)).toBeDefined();
  });

  it('keeps a delayed job across worker restart and dispatches after worker downtime', async () => {
    const s = await createUserSession('restart@fixture.example');
    const due = new Date(Date.now() + 4_000);
    const { campaignId } = await setupCampaign(s, { settings: { scheduledStartAt: due.toISOString() } });
    const connection = newRedis();
    const makeWorker = (name: typeof QUEUES.scheduler | typeof QUEUES.prepare | typeof QUEUES.send) =>
      new Worker(name, processorFor(name), { connection, prefix: process.env.QUEUE_PREFIX });
    const workers: Worker[] = [];
    try {
      const old = makeWorker(QUEUES.scheduler);
      workers.push(old);
      await old.waitUntilReady();
      await approveAndStart(s, campaignId);
      const id = engine.campaignStartJobId({ id: campaignId, scheduledStartAt: due });
      await old.close();
      expect(await (await queue(QUEUES.scheduler).getJob(id))?.getState()).toBe('delayed');
      expect(await queue(QUEUES.scheduler).getWorkersCount()).toBe(0);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, due.getTime() - Date.now() + 50)));
      expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(0);
      workers.push(makeWorker(QUEUES.scheduler), makeWorker(QUEUES.prepare), makeWorker(QUEUES.send));
      await vi.waitFor(async () => {
        expect(await (await queue(QUEUES.scheduler).getJob(id))?.getState()).toBe('completed');
        expect(await db().outboundEmail.findFirst({ where: { campaignId } })).toMatchObject({
          status: 'SENT', providerMessageId: expect.any(String), sentAt: expect.any(Date), attempts: 1,
        });
      }, { timeout: 8_000 });
      expect(fakes.gmail.sent).toHaveLength(1);
    } finally {
      await Promise.all(workers.map(worker => worker.close()));
      await connection.quit();
    }
  });

  it('recovers persisted preparation work when the Redis job is missing', async () => {
    const s = await createUserSession('recovery@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const o = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    const id = `prepare-${o.id}`;
    await (await queue(QUEUES.prepare).getJob(id))!.remove();
    await db().outboundEmail.update({ where: { id: o.id }, data: { updatedAt: MONDAY_10_UTC } });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 61_000));
    expect(await queue(QUEUES.prepare).getJob(id)).toBeDefined();
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(1);
  });

  it('reports suppression that leaves an approved campaign with no eligible recipients', async () => {
    const s = await createUserSession('suppressed@fixture.example');
    const { campaignId, leads } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await db().lead.update({ where: { id: leads[0].id }, data: { status: 'UNSUBSCRIBED' } });
    await engine.tick(MONDAY_10_UTC);
    expect(await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).toMatchObject({
      status: 'RUNNING', pauseReason: null,
      schedulerState: { outcome: 'blocked', checkedAt: MONDAY_10_UTC.toISOString(), reason: expect.stringMatching(/No eligible unenrolled recipients.*UNSUBSCRIBED/) },
    });
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(0);
  });
});

describe('scheduling persistence, gates and observability', () => {
  it('keeps the scheduled instant across repeated full and partial settings saves', async () => {
    const s = await createUserSession('repeat-save@fixture.example');
    const timezone = 'America/New_York';
    const due = campaignStartFromLocal('2030-03-12T09:00', timezone)!; // first Tuesday after the US spring-forward change
    const { campaignId, h } = await setupCampaign(s, { settings: { scheduledStartAt: due.toISOString(), timezone } });
    const url = `/api/v1/w/${s.workspaceId}/campaigns/${campaignId}`;
    for (let i = 0; i < 3; i++) {
      // Exactly what the settings form sends back: the stored UTC instant, unchanged.
      const current = (await s.agent.get(url)).body;
      const saved = await s.agent.patch(url).set(h).send({ name: `Save ${i}`, timezone: current.timezone, scheduledStartAt: current.scheduledStartAt, reviewMode: current.reviewMode });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ scheduledStartAt: '2030-03-12T13:00:00.000Z', timezone });
    }
    expect((await s.agent.patch(url).set(h).send({ dailySendLimit: 40 })).body).toMatchObject({ scheduledStartAt: '2030-03-12T13:00:00.000Z', timezone, reviewMode: 'NONE', dailySendLimit: 40 });
    // A zone-free local string is ambiguous and is rejected rather than reinterpreted in the server's zone.
    expect((await s.agent.patch(url).set(h).send({ scheduledStartAt: '2030-03-12T09:00' })).status).toBe(400);
  });

  it('recovers a pre-existing scheduled campaign without changing its schedule or status', async () => {
    const s = await createUserSession('preserve@fixture.example');
    const due = new Date('2030-05-01T15:30:00Z');
    const { campaignId } = await setupCampaign(s, { settings: { scheduledStartAt: due.toISOString() } });
    await approveAndStart(s, campaignId);
    // Simulate a campaign activated by the previous release: no start job and no scheduler state.
    const before = await db().campaign.update({ where: { id: campaignId }, data: { schedulerState: Prisma.DbNull } });
    const id = engine.campaignStartJobId(before);
    await (await queue(QUEUES.scheduler).getJob(id))?.remove();
    expect((await s.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/diagnostics`)).status).toBe(200);
    expect((await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).updatedAt).toEqual(before.updatedAt); // read-only
    await engine.tick(MONDAY_10_UTC);
    const after = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(after).toMatchObject({ status: 'RUNNING', scheduledStartAt: due, timezone: before.timezone, startedAt: before.startedAt, updatedAt: before.updatedAt, schedulerState: { outcome: 'scheduled', reason: null, jobId: id } });
    expect(await (await queue(QUEUES.scheduler).getJob(id))?.getState()).toBe('delayed');
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    const d = await engine.campaignDiagnostics(s.workspaceId, campaignId, MONDAY_10_UTC);
    expect(d.scheduler).toMatchObject({ outcome: 'scheduled', startJob: { id, state: 'delayed', runAt: due.toISOString() } });
    // A start job that failed on a worker from the previous release is retried, not left failed or duplicated.
    const job = (await queue(QUEUES.scheduler).getJob(id))!;
    await job.remove();
    const failedJob = await queue(QUEUES.scheduler).add('campaign.startDue', { workspaceId: s.workspaceId, campaignId }, { jobId: id, attempts: 1 });
    await failedJob.moveToFailed(new Error('No handler for scheduler/campaign.startDue'), '0', false).catch(async () => {
      // Without a lock token BullMQ refuses moveToFailed on a waiting job; fail it through a throwaway worker instead.
      const w = new Worker(QUEUES.scheduler, async () => { throw new Error('No handler for scheduler/campaign.startDue'); }, { connection: newRedis(), prefix: process.env.QUEUE_PREFIX });
      await vi.waitFor(async () => expect(await (await queue(QUEUES.scheduler).getJob(id))?.getState()).toBe('failed'), { timeout: 5_000 });
      await w.close();
    });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 60_000));
    expect(['waiting', 'delayed', 'prioritized']).toContain(await (await queue(QUEUES.scheduler).getJob(id))?.getState());
    expect(await queue(QUEUES.scheduler).getJobCounts('waiting', 'delayed', 'failed')).toMatchObject({ failed: 0 });
  });

  it('scans past more ineligible recipients than one pass allows and never enrolls a contact twice', async () => {
    const s = await createUserSession('paging@fixture.example');
    const { campaignId, list, leads } = await setupCampaign(s, { leads: 0, settings: { dailyNewLeadLimit: 1 } });
    expect(leads).toHaveLength(0);
    const blocked = engine.ENROLL_SCAN_BUDGET + 10;
    await db().lead.createMany({ data: Array.from({ length: blocked }, (_, i) => ({
      workspaceId: s.workspaceId, email: `opted-out${i}@fixture.example`, emailNormalized: `opted-out${i}@fixture.example`, firstName: 'Out',
      country: 'US', lawfulBasis: 'LEGITIMATE_INTEREST' as const, emailVerificationStatus: 'VALID' as const, emailVerifiedAt: new Date(), status: 'UNSUBSCRIBED' as const,
    })) });
    const optedOut = await db().lead.findMany({ where: { workspaceId: s.workspaceId }, select: { id: true } });
    await db().leadListMember.createMany({ data: optedOut.map(l => ({ workspaceId: s.workspaceId, listId: list.id, leadId: l.id, addedAt: new Date('2026-01-01T00:00:00Z') })) });
    const eligible = await addCampaignLead(s.workspaceId, 'eligible@fixture.example', { timezone: 'UTC' });
    const second = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'Overlap' } });
    await db().leadListMember.createMany({ data: [list.id, second.id].map(listId => ({ workspaceId: s.workspaceId, listId, leadId: eligible.id, addedAt: new Date('2026-02-01T00:00:00Z') })) });
    await engine.setCampaignLists(s.workspaceId, campaignId, [list.id, second.id], { type: 'SYSTEM' });
    await approveAndStart(s, campaignId);

    await engine.tick(MONDAY_10_UTC);
    const first = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    expect(first.schedulerState).toMatchObject({ outcome: 'blocked', scanned: engine.ENROLL_SCAN_BUDGET, enrollCursor: expect.any(Object), reason: expect.stringMatching(/scanning continues/) });
    const cursor = (first.schedulerState as { enrollCursor: unknown }).enrollCursor;
    // Pause, a scheduler pass while paused, then resume: progress is kept and nothing is enrolled while paused.
    const h = { 'x-csrf-token': s.csrf };
    expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/pause`).set(h).send({ reason: 'Paused by user' })).status).toBe(200);
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 30_000));
    expect(await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).toMatchObject({ status: 'PAUSED', schedulerState: { enrollCursor: cursor } });
    expect((await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/start`).set(h)).status).toBe(200);
    expect((await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedulerState).toMatchObject({ enrollCursor: cursor });
    // Passes 2..n continue from the saved position; a wrap re-reads the head without enrolling anyone twice.
    for (let pass = 2; pass < Math.ceil((blocked + 1) / engine.ENROLL_SCAN_BUDGET); pass++) await engine.tick(new Date(MONDAY_10_UTC.getTime() + pass * 1_000));

    await Promise.all([engine.tick(new Date(MONDAY_10_UTC.getTime() + 60_000)), engine.tick(new Date(MONDAY_10_UTC.getTime() + 60_000))]);
    expect(await db().sequenceEnrollment.findMany({ where: { campaignId }, select: { leadId: true } })).toEqual([{ leadId: eligible.id }]);
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(1);
    // With the list exhausted and only opted-out recipients left, further passes stay bounded and enroll nobody.
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 86_400_000));
    expect((await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedulerState).toMatchObject({ scanned: expect.any(Number) });
    expect(((await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedulerState as { scanned: number }).scanned).toBeLessThanOrEqual(engine.ENROLL_SCAN_BUDGET);
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(1);
  });

  it('survives a deleted cursor row and reaches recipients added behind or ahead of the cursor', async () => {
    const s = await createUserSession('cursor-churn@fixture.example');
    const { campaignId, list, leads } = await setupCampaign(s, { leads: 2, settings: { dailyNewLeadLimit: 1 } });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const firstState = (await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedulerState as { enrollCursor: { id: string } };
    const cursorMember = await db().leadListMember.findUniqueOrThrow({ where: { id: firstState.enrollCursor.id } });
    expect(cursorMember.leadId).toBe(leads[0].id);
    // Remove the member the cursor points at, plus the remaining original recipient.
    await db().leadListMember.deleteMany({ where: { listId: list.id } });
    const behind = await addCampaignLead(s.workspaceId, 'behind@fixture.example', { timezone: 'UTC' });
    const ahead = await addCampaignLead(s.workspaceId, 'ahead@fixture.example', { timezone: 'UTC' });
    await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId: list.id, leadId: behind.id, addedAt: new Date(cursorMember.addedAt.getTime() - 60_000) } });
    await db().leadListMember.create({ data: { workspaceId: s.workspaceId, listId: list.id, leadId: ahead.id, addedAt: new Date(cursorMember.addedAt.getTime() + 60_000) } });
    // enrolledAt defaults to the database clock; align it with the simulated day so the daily limit sees a new day.
    await db().sequenceEnrollment.updateMany({ where: { campaignId }, data: { enrolledAt: MONDAY_10_UTC } });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 86_400_000));
    await db().sequenceEnrollment.updateMany({ where: { campaignId }, data: { enrolledAt: MONDAY_10_UTC } });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 2 * 86_400_000));
    const enrolled = (await db().sequenceEnrollment.findMany({ where: { campaignId }, select: { leadId: true } })).map(e => e.leadId).sort();
    expect(enrolled).toEqual([leads[0].id, behind.id, ahead.id].sort());
  });

  it('does not process a campaign that is paused after the scheduler listed it', async () => {
    const s = await createUserSession('listed-then-paused@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    const original = db().campaign.findMany.bind(db().campaign);
    const spy = vi.spyOn(db().campaign, 'findMany').mockImplementationOnce((async (args: never) => {
      const rows = await original(args);
      await engine.pauseCampaign(s.workspaceId, campaignId, 'Paused by user', { type: 'SYSTEM' });
      return rows;
    }) as never);
    try { await engine.tick(MONDAY_10_UTC); } finally { spy.mockRestore(); }
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    expect(await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).toMatchObject({ status: 'PAUSED', pauseReason: 'Paused by user' });
  });

  it('holds enrollment and sending while the workspace emergency stop is active', async () => {
    const s = await createUserSession('estop@fixture.example');
    const { campaignId } = await setupCampaign(s, { leads: 2 });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    for (const o of await db().outboundEmail.findMany({ where: { campaignId } })) await engine.prepareOutbound(s.workspaceId, o.id);
    const ws = await db().workspace.findUniqueOrThrow({ where: { id: s.workspaceId } });
    await db().workspace.update({ where: { id: s.workspaceId }, data: { settings: { ...(ws.settings as object), emergencyPause: true } } });
    const queued = await db().outboundEmail.findMany({ where: { campaignId, status: 'QUEUED' } });
    expect(queued).toHaveLength(2);
    for (const o of queued) expect((await engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).outcome).toBe('deferred');
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 60_000));
    expect(fakes.gmail.sent).toHaveLength(0);
    expect(await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).toMatchObject({ status: 'RUNNING', schedulerState: { outcome: 'blocked', reason: 'Workspace emergency pause is active.' } });
  });

  it('refuses to enroll through a mailbox whose domain fails authentication and says why', async () => {
    const s = await createUserSession('dmarc@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await db().domain.update({ where: { workspaceId_name: { workspaceId: s.workspaceId, name: 'ourco.com' } }, data: { dmarcStatus: 'FAIL' } });
    await engine.tick(MONDAY_10_UTC);
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    expect((await db().campaign.findUniqueOrThrow({ where: { id: campaignId } })).schedulerState).toMatchObject({ outcome: 'blocked', reason: expect.stringMatching(/domain authentication/i) });
  });

  it('does not submit when the campaign is paused after the send gates but before the claim', async () => {
    const s = await createUserSession('pause-race@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const o = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, o.id);
    const original = db().emailAccount.findFirst.bind(db().emailAccount);
    const spy = vi.spyOn(db().emailAccount, 'findFirst').mockImplementation((async (args: { select?: { lastSentAt?: boolean } }) => {
      // First query inside the quota lock: every gate has already passed for this attempt.
      if (args?.select?.lastSentAt) await db().campaign.update({ where: { id: campaignId }, data: { status: 'PAUSED', pausedAt: new Date(), pauseReason: 'Paused by user' } });
      return original(args as never);
    }) as never);
    try {
      expect(await engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).toMatchObject({ outcome: 'skipped' });
    } finally { spy.mockRestore(); }
    expect(fakes.gmail.sent).toHaveLength(0);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: 'QUEUED', attempts: 0 });
  });

  it('exposes pipeline counts and refuses diagnostics across workspaces', async () => {
    const s = await createUserSession('diag@fixture.example');
    const other = await createUserSession('other-tenant@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await runPipeline(MONDAY_10_UTC);
    const own = await s.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/diagnostics`);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ status: 'RUNNING', enrollments: { ACTIVE: 1 }, outbound: { SENT: 1, retrying: 0 }, lastSentAt: MONDAY_10_UTC.toISOString(),
      scheduler: { outcome: 'processing', checkedAt: MONDAY_10_UTC.toISOString() }, mailboxes: [{ emailAddress: 'sender@ourco.com', status: 'CONNECTED' }] });
    expect(JSON.stringify(own.body)).not.toMatch(/encrypted|accessToken|bodyText/);
    expect((await other.agent.get(`/api/v1/w/${other.workspaceId}/campaigns/${campaignId}/diagnostics`)).status).toBe(404);
    expect((await other.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/diagnostics`)).status).toBe(404);
  });
});

describe('sending engine', () => {
  it('enrolls, renders, sends with compliance headers, threads follow-ups and schedules by delay', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId, mailbox } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    const r = await runPipeline(MONDAY_10_UTC);
    expect(r.map((x) => x.outcome)).toEqual(['sent']);
    const sent = (fakes.gmail as FakeEmailProvider).sent[0];
    expect(sent.from.address).toBe(mailbox.emailAddress);
    expect(sent.to).toBe('lead0@client0.com');
    expect(sent.headers['List-Unsubscribe']).toMatch(/\/api\/v1\/public\/unsubscribe\//);
    expect(sent.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(sent.text).toMatch(/unsubscribe here: http:\/\/localhost:3000\/u\//);
    expect(sent.text).toContain('1 Test Street, Jaipur, India');
    expect(sent.text).not.toMatch(/\{\{/);
    const enr = await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } });
    expect(enr.currentStepOrder).toBe(1);
    expect(enr.emailAccountId).toBe(mailbox.id);
    expect(enr.nextActionAt?.toISOString()).toBe('2026-11-26T10:00:00.000Z'); // +3 days
    expect((await db().lead.findUniqueOrThrow({ where: { id: enr.leadId } })).status).toBe('CONTACTED');
    expect(await db().emailEvent.count({ where: { type: 'SENT', campaignId } })).toBe(1);

    // Nothing more before the delay
    await runPipeline(new Date('2026-11-24T10:00:00Z'));
    expect(fakes.gmail.sent).toHaveLength(1);
    // Follow-up in the same thread, same fixed sender
    await runPipeline(new Date('2026-11-26T10:00:00Z'));
    expect(fakes.gmail.sent).toHaveLength(2);
    const fu = fakes.gmail.sent[1];
    expect(fu.inReplyTo).toBe(sent.messageId);
    expect(fu.references).toEqual([sent.messageId]);
    expect(fu.subject).toMatch(/^Re: /);
    expect(fu.from.address).toBe(mailbox.emailAddress);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('COMPLETED');
  });

  it('respects recipient time zone windows, daily mailbox limits and campaign limits', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId, mailbox } = await setupCampaign(s, { leads: 3, settings: { sendingWindow: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', spreadNewLeads: false } } });
    await db().emailAccount.update({ where: { id: mailbox.id }, data: { dailySendLimit: 2 } });
    await db().lead.updateMany({ where: { workspaceId: s.workspaceId }, data: { timezone: 'America/New_York' } });
    await approveAndStart(s, campaignId);
    // 10:00 UTC = 05:00 New York → enrolled, but first step is scheduled for 09:00 New York
    await runPipeline(MONDAY_10_UTC);
    expect(fakes.gmail.sent).toHaveLength(0);
    const enr = await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } });
    expect(enr.nextActionAt?.toISOString()).toBe('2026-11-23T14:00:00.000Z');
    // A queued email outside the window is deferred, not sent
    // 15:00 UTC = 10:00 New York → only 2 (mailbox daily limit)
    const ok = new Date('2026-11-23T15:00:00Z');
    const results = await runPipeline(ok);
    expect(results.map((r) => r.outcome).sort()).toEqual(['deferred', 'sent', 'sent']);
    expect(fakes.gmail.sent).toHaveLength(2);
    const third = await db().outboundEmail.findFirstOrThrow({ where: { status: 'QUEUED' } });
    expect(third.lastError).toMatch(/daily limit/);
  });

  it('reserves mailbox spacing and the rolling hourly cap across queued sends', async () => {
    const s = await createUserSession('mailbox-slot@x.com');
    const { campaignId, mailbox } = await setupCampaign(s);
    await db().emailAccount.update({
      where: { id: mailbox.id },
      data: { minSecondsBetweenSends: 30, sendingWindow: { ...ALWAYS, enabled: false, timezone: 'UTC', hourlySendLimit: 1, maxSecondsBetweenSends: 75 } },
    });
    const secondCampaign = await engine.duplicateCampaign(s.workspaceId, campaignId, 'Second campaign', { type: 'SYSTEM' });
    const lead = await addCampaignLead(s.workspaceId, 'second-slot@client.com', { timezone: 'UTC' });
    const list = await db().leadList.create({
      data: { workspaceId: s.workspaceId, name: 'Second targets', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } },
    });
    await engine.setCampaignLists(s.workspaceId, secondCampaign.id, [list.id], { type: 'SYSTEM' });
    await approveAndStart(s, campaignId);
    await approveAndStart(s, secondCampaign.id);
    const now = MONDAY_10_UTC;
    await engine.tick(now);
    const rows = await db().outboundEmail.findMany({ where: { campaignId: { in: [campaignId, secondCampaign.id] }, status: 'PENDING' } });
    expect(new Set(rows.map(row => row.campaignId)).size).toBe(2);
    expect(rows).toHaveLength(2);
    for (const row of rows) await engine.prepareOutbound(s.workspaceId, row.id);
    await engine.sendOutbound(s.workspaceId, rows[0].id, now);
    expect(await engine.sendOutbound(s.workspaceId, rows[1].id, now)).toMatchObject({ outcome: 'deferred', detail: 'mailbox spacing between sends' });
    const held = await db().outboundEmail.findUniqueOrThrow({ where: { id: rows[1].id } });
    const gapMs = held.scheduledFor.getTime() - now.getTime();
    expect(gapMs).toBeGreaterThanOrEqual(30_000);
    expect(gapMs).toBeLessThanOrEqual(75_000);
    expect(await engine.sendOutbound(s.workspaceId, rows[1].id, held.scheduledFor)).toMatchObject({ outcome: 'deferred', detail: 'mailbox rolling hourly limit reached' });
    expect(fakes.gmail.sent).toHaveLength(1);
    expect(await engine.sendOutbound(s.workspaceId, rows[1].id, new Date(now.getTime() + 3600_001))).toMatchObject({ outcome: 'sent' });
    expect(fakes.gmail.sent).toHaveLength(2);
  });

  it('enforces the optional workspace-wide daily campaign send cap', async () => {
    const s = await createUserSession('workspace-cap@x.com');
    const { campaignId } = await setupCampaign(s, { leads: 3 });
    await db().workspace.update({ where: { id: s.workspaceId }, data: { settings: { dailyEmailSendLimit: 1 } } });
    await approveAndStart(s, campaignId);
    const results = await runPipeline(MONDAY_10_UTC);
    expect(results.map((r) => r.outcome).sort()).toEqual(['deferred', 'deferred', 'sent']);
    expect(fakes.gmail.sent).toHaveLength(1);
    expect(await db().outboundEmail.count({ where: { workspaceId: s.workspaceId, status: 'SENT' } })).toBe(1);
    expect(await db().outboundEmail.count({ where: { workspaceId: s.workspaceId, lastError: { contains: 'workspace daily send limit' } } })).toBe(2);
  });

  it('skips ineligible recipients (unverified, suppressed, blocked country) at enrollment and at send time', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId, leads } = await setupCampaign(s, { leads: 4 });
    await db().lead.update({ where: { id: leads[0].id }, data: { emailVerificationStatus: 'UNVERIFIED' } });
    await db().lead.update({ where: { id: leads[1].id }, data: { country: 'CA' } }); // restricted by default
    await db().suppressionEntry.create({ data: { workspaceId: s.workspaceId, type: 'DOMAIN', value: 'client2.com', reason: 'MANUAL' } });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const enrolled = await db().sequenceEnrollment.findMany({ where: { campaignId } });
    expect(enrolled.map((e) => e.leadId)).toEqual([leads[3].id]);
    // Suppressed after scheduling but before send → cancelled, not sent
    await engine.tick(MONDAY_10_UTC);
    for (const o of await db().outboundEmail.findMany({ where: { status: 'PENDING' } })) await engine.prepareOutbound(o.workspaceId, o.id);
    await db().suppressionEntry.create({ data: { workspaceId: s.workspaceId, type: 'EMAIL', value: leads[3].emailNormalized, reason: 'UNSUBSCRIBED' } });
    const o = await db().outboundEmail.findFirstOrThrow({ where: { status: 'QUEUED' } });
    expect((await engine.sendOutbound(o.workspaceId, o.id, MONDAY_10_UTC)).outcome).toBe('cancelled');
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('auto-pauses a campaign when bounce rate exceeds its threshold', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    for (let i = 0; i < 20; i++) await db().emailEvent.create({ data: { workspaceId: s.workspaceId, type: 'SENT', campaignId, dedupeKey: `s${i}` } });
    for (let i = 0; i < 3; i++) await db().emailEvent.create({ data: { workspaceId: s.workspaceId, type: 'BOUNCED_HARD', campaignId, dedupeKey: `b${i}` } });
    await engine.tick(MONDAY_10_UTC);
    const c = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(c.status).toBe('PAUSED');
    expect(c.pauseReason).toMatch(/Bounce rate/);
  });

  it('assigns deterministic A/B variants by weight', () => {
    const v = [{ label: 'B', weight: 1 }, { label: 'A', weight: 3 }];
    const picks = [0, 1, 2, 3, 4, 5, 6, 7].map((seed) => engine.pickVariant(v, seed).label);
    expect(picks).toEqual(['A', 'A', 'A', 'B', 'A', 'A', 'A', 'B']);
  });
});

describe('duplicate-send prevention & crash recovery', () => {
  it('concurrent workers send exactly one email', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const p = await db().outboundEmail.findFirstOrThrow({ where: { status: 'PENDING' } });
    await engine.prepareOutbound(p.workspaceId, p.id);
    fakes.gmail.sendDelayMs = 50;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => engine.sendOutbound(p.workspaceId, p.id, MONDAY_10_UTC)));
    expect(results.filter((r) => r.outcome === 'sent')).toHaveLength(1);
    expect(fakes.gmail.sent).toHaveLength(1);
    // A second scheduler pass does not create a second email for the same step
    await engine.tick(MONDAY_10_UTC);
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(1);
  });

  it('reconciles a send that succeeded at the provider but failed before we recorded it', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const p = await db().outboundEmail.findFirstOrThrow({ where: { status: 'PENDING' } });
    await engine.prepareOutbound(p.workspaceId, p.id);
    fakes.gmail.failAfterAccept = true; // provider accepted, then the connection dropped
    await expect(engine.sendOutbound(p.workspaceId, p.id, MONDAY_10_UTC)).rejects.toThrow(/network/);
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('UNCERTAIN');
    // Retry (BullMQ) → reconciliation finds the sent copy instead of resending
    const retry = await engine.sendOutbound(p.workspaceId, p.id, new Date(MONDAY_10_UTC.getTime() + 60_000));
    expect(retry.outcome).toBe('reconciled');
    expect(fakes.gmail.sent).toHaveLength(1);
    const final = await db().outboundEmail.findUniqueOrThrow({ where: { id: p.id } });
    expect(final.status).toBe('SENT');
    expect(await db().emailEvent.count({ where: { type: 'SENT', outboundEmailId: p.id } })).toBe(1);
    // The uncertain hold had halted the sequence; proving the send resumes it so the follow-up is not silently lost.
    expect(await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: p.enrollmentId } })).toMatchObject({ status: 'ACTIVE', stopReason: null, currentStepOrder: 1, nextActionAt: expect.any(Date) });
  });

  it('fails safe (no resend) when an interrupted SMTP send cannot be found in Sent', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const p = await db().outboundEmail.findFirstOrThrow({ where: { status: 'PENDING' } });
    await engine.prepareOutbound(p.workspaceId, p.id);
    fakes.gmail.failAfterAccept = true;
    await expect(engine.sendOutbound(p.workspaceId, p.id, MONDAY_10_UTC)).rejects.toThrow(/network/);
    // Same situation on an SMTP mailbox whose server kept no Sent copy
    await db().emailAccount.update({ where: { id: p.emailAccountId }, data: { provider: 'SMTP_IMAP', connectionConfig: { smtpHost: 'smtp.example.com', smtpPort: 587, imapHost: 'imap.example.com', imapPort: 993, username: 'u' }, credential: { update: { encryptedPassword: encryptSecret('pw') } } } });
    const before = fakes.smtp.sent.length;
    const retry = await engine.sendOutbound(p.workspaceId, p.id, new Date(MONDAY_10_UTC.getTime() + 180_000));
    expect(retry.outcome).toBe('cancelled');
    expect(fakes.smtp.sent.length).toBe(before);
    const final = await db().outboundEmail.findUniqueOrThrow({ where: { id: p.id } });
    expect(final.status).toBe('UNCERTAIN');
    expect(final.lastError).toMatch(/not retried to avoid a duplicate/);
  });

  it('never resubmits when Gmail submission is ambiguous and Sent lookup is empty', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'Ambiguous gateway response', 503, true);
    await expect(engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).rejects.toThrow('Ambiguous gateway response');
    const later = new Date(MONDAY_10_UTC.getTime() + 180_000);
    await Promise.all([
      engine.sendOutbound(s.workspaceId, outbound.id, later),
      engine.sendOutbound(s.workspaceId, outbound.id, later),
    ]);
    expect(fakes.gmail.sent).toHaveLength(0);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({ status: 'UNCERTAIN', attempts: 1 });
  });

  it('restricts uncertain decisions to workspace admins and never requeues a reviewed submission', async () => {
    const s = await createUserSession('reconcile-owner@fixture.example');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const attempt = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, attempt.id);
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'Ambiguous gateway response', 503, true);
    await expect(engine.sendOutbound(s.workspaceId, attempt.id, MONDAY_10_UTC)).rejects.toThrow();
    const path = `/api/v1/w/${s.workspaceId}/outbound-reconciliation`;
    const review = (session: typeof s, decision: string, evidence?: string) => session.agent
      .post(`/api/v1/w/${session.workspaceId}/outbound-reconciliation/${attempt.id}`).set('x-csrf-token', session.csrf)
      .send({ decision, evidence, reason: 'Checked the provider submission history', confirmed: true });
    expect((await s.agent.get(path)).body.data[0]).toMatchObject({ id: attempt.id, attempts: 1 });
    const member = await createUserSession('reconcile-member@fixture.example', 'MEMBER', s.workspaceId);
    const outsider = await createUserSession('reconcile-outsider@fixture.example');
    expect((await review(member, 'MANUALLY_CLOSED')).status).toBe(403);
    expect((await review(outsider, 'MANUALLY_CLOSED')).status).toBe(404);
    expect((await review(s, 'CONFIRMED_ACCEPTED')).status).toBe(400);
    expect((await review(s, 'STILL_UNCERTAIN')).status).toBe(200);
    expect((await s.agent.get(path)).body.total).toBe(1);
    const concurrent = await Promise.all([
      review(s, 'CONFIRMED_NOT_SUBMITTED', 'Provider ticket TEST-123'),
      review(s, 'CONFIRMED_NOT_SUBMITTED', 'Provider ticket TEST-123'),
    ]);
    expect(concurrent.map(result => result.status).sort()).toEqual([200, 409]);
    expect((await s.agent.get(`${path}?resolved=true`)).body.data[0].reconciliation).toMatchObject({ reviewedBy: s.userId, decision: 'CONFIRMED_NOT_SUBMITTED' });
    // Every accepted decision is audited with its reviewer; the losing concurrent request (409) writes nothing.
    expect(await db().auditLog.findMany({ where: { workspaceId: s.workspaceId, action: 'outbound.reconciliation_reviewed' }, orderBy: { createdAt: 'asc' }, select: { actorUserId: true, entityType: true, entityId: true, metadata: true } }))
      .toEqual(['STILL_UNCERTAIN', 'CONFIRMED_NOT_SUBMITTED'].map(decision => expect.objectContaining({ actorUserId: s.userId, entityType: 'outbound_email', entityId: attempt.id, metadata: expect.objectContaining({ decision, retryDecision: 'BLOCKED' }) })));
    expect((await engine.sendOutbound(s.workspaceId, attempt.id)).outcome).toBe('skipped');
    expect((await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: attempt.enrollmentId } })).status).toBe('FAILED');
    expect(await db().emailEvent.count({ where: { outboundEmailId: attempt.id, type: 'SENT' } })).toBe(0);
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('suppresses a confirmed nonexistent SMTP recipient without trying another mailbox', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    await db().emailAccount.update({ where: { id: outbound.emailAccountId }, data: {
      provider: 'SMTP_IMAP', sendingProvider: 'custom_smtp', // an SMTP mailbox sends only once its provider is chosen
      connectionConfig: { smtpHost: 'smtp.example.com', smtpPort: 587, imapHost: 'imap.example.com', imapPort: 993, username: 'u' },
      credential: { update: { encryptedPassword: encryptSecret('pw') } },
    } });
    fakes.smtp.failBeforeSend = new ProviderError('smtp', 'SMTP rejected the recipient as nonexistent', 400, false, undefined, 'RECIPIENT_NOT_FOUND', 'PROVIDER_REJECTED');
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('failed');
    expect(await db().suppressionEntry.findFirst({ where: { workspaceId: s.workspaceId, value: outbound.toAddress } })).toMatchObject({ reason: 'HARD_BOUNCE' });
    expect(await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: outbound.enrollmentId } })).toMatchObject({ status: 'STOPPED_BOUNCED' });
    expect(fakes.smtp.sent).toHaveLength(0);
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('caps proven non-submission retries and keeps them in the mailbox health threshold', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    await db().outboundEmail.update({ where: { id: outbound.id }, data: { attempts: 4 } });
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'Synthetic failure before submission', 503, true, undefined, undefined, 'DEFINITELY_NOT_SENT');
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('failed');
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({ status: 'FAILED', attempts: 5 });
    expect(await db().emailAccount.findUniqueOrThrow({ where: { id: outbound.emailAccountId } })).toMatchObject({ status: 'PAUSED' });
    expect(fakes.gmail.sent).toHaveLength(0);
  });

  it('rechecks suppression before a scheduled temporary retry', async () => {
    const s = await createUserSession('retry-suppression@example.test');
    const { campaignId } = await setupCampaign(s, { settings: { requireVerifiedEmail: false } });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'Temporary rejection', 429, true, 120_000);
    await expect(engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).rejects.toThrow();
    await db().globalEmailSuppression.create({ data: { email: outbound.toAddress, reason: 'test suppression' } });
    await engine.sendOutbound(s.workspaceId, outbound.id, new Date(MONDAY_10_UTC.getTime() + 120_001));
    expect(fakes.gmail.sent).toHaveLength(0);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({ status: 'CANCELLED', attempts: 1 });
  });

  it('honors Retry-After and records submission decisions without provider payloads', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s);
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'fixture payload marker', 429, true, 120_000);
    await expect(engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).rejects.toThrow();
    const decision = await db().auditLog.findFirstOrThrow({
      where: { workspaceId: s.workspaceId, entityId: outbound.id, action: 'outbound.submission_decision' },
    });
    expect(JSON.stringify(decision)).not.toContain('fixture payload marker');
    expect(decision.metadata).toMatchObject({ provider: 'GMAIL', campaignId, attempt: 1, submission: 'PROVIDER_REJECTED', retryDecision: 'SAME_MAILBOX', failoverDecision: 'DISABLED' });
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, new Date(MONDAY_10_UTC.getTime() + 60_000))).outcome).toBe('deferred');
    expect(fakes.gmail.sent).toHaveLength(0);
    const retryAt = new Date(MONDAY_10_UTC.getTime() + 120_000);
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, retryAt)).outcome).toBe('sent');
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({
      status: 'SENT', sentAt: retryAt, attempts: 2, providerMessageId: expect.any(String),
    });
  });

  it('resends after a failure that never reached the provider, and fails permanently on 4xx', async () => {
    const s = await createUserSession('owner@x.com');
    const { campaignId } = await setupCampaign(s, { leads: 2 });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    for (const o of await db().outboundEmail.findMany({ where: { status: 'PENDING' } })) await engine.prepareOutbound(o.workspaceId, o.id);
    const [a, b] = await db().outboundEmail.findMany({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'Synthetic failure before submission', 503, true, undefined, undefined, 'DEFINITELY_NOT_SENT');
    await expect(engine.sendOutbound(a.workspaceId, a.id, MONDAY_10_UTC)).rejects.toThrow();
    expect((await engine.sendOutbound(a.workspaceId, a.id, new Date(MONDAY_10_UTC.getTime() + 60_000))).outcome).toBe('sent');
    fakes.gmail.failBeforeSend = new ProviderError('gmail', 'HTTP 400 invalid recipient', 400, false);
    expect((await engine.sendOutbound(b.workspaceId, b.id, new Date(MONDAY_10_UTC.getTime() + 120_000))).outcome).toBe('failed');
    expect(fakes.gmail.sent).toHaveLength(1);
  });
});

const fixtureActor = { type: 'SYSTEM' as const };
const supportedSignal = 'The company launched a weekly podcast about design.';

async function seedCampaignEvidence(workspaceId: string, campaignId: string, leads: Awaited<ReturnType<typeof setupCampaign>>['leads']) {
  const service = await business.createService(workspaceId, business.ServiceCreateSchema.parse({
    name: 'Content distribution', description: 'Turn original shows into short videos and distribute them.',
  }), fixtureActor);
  const version = service.versions[0];
  await expect(business.setCampaignServices(workspaceId, campaignId, [{ serviceVersionId: version.id }], fixtureActor)).rejects.toThrow();
  await business.approveServiceVersion(workspaceId, version.id, fixtureActor);
  await business.setCampaignServices(workspaceId, campaignId, [{ serviceVersionId: version.id }], fixtureActor);
  const icp = await db().idealCustomerProfile.create({ data: { workspaceId, name: 'Fixture ICP', criteria: {} } });
  const ids = [];
  for (const lead of leads) {
    const company = await db().company.create({ data: { workspaceId, name: `Fixture Studio ${lead.firstName}` } });
    await db().lead.update({ where: { id: lead.id }, data: { companyId: company.id, lastName: 'Example' } });
    await confirmCampaignLeadFixture(workspaceId, lead.id);
    const identity = `${lead.firstName} Example works at ${company.name}.`;
    const content = `${identity} ${supportedSignal}`;
    const report = await db().researchReport.create({ data: { workspaceId, leadId: lead.id, status: 'COMPLETED', completedAt: new Date() } });
    const source = await db().researchEvidence.create({ data: { workspaceId, reportId: report.id, sourceType: 'WEBSITE', url: 'https://fixture.example', content, contentHash: sha256(content) } });
    const identityClaim = await db().researchClaim.create({ data: { workspaceId, reportId: report.id, evidenceId: source.id, category: 'professional_identity', status: 'SUPPORTED', text: identity, quote: identity, confidence: 0.99 } });
    const claim = await db().researchClaim.create({ data: { workspaceId, reportId: report.id, evidenceId: source.id, category: 'signal', status: 'SUPPORTED', text: supportedSignal, quote: supportedSignal, confidence: 0.99 } });
    await db().leadScore.create({ data: { workspaceId, leadId: lead.id, icpId: icp.id, score: 90, tier: 'A', qualified: true, reasons: [{ criterion: 'professional_identity', met: true, identityStatus: 'VERIFIED', claimIds: [identityClaim.id] }] } });
    ids.push(claim.id);
  }
  return { serviceVersionId: version.id, claimIds: ids };
}

function writerFixture(serviceVersionId: string, claimId: string, body: string) {
  return {
    subject: 'An idea for your podcast', subjectAlternatives: [], openingLine: supportedSignal,
    body, cta: 'Would a short outline help?', usedClaimIds: [claimId], personalizationBasis: supportedSignal, insufficientContext: false,
    opportunityAnalysis: {
      qualification: 'POSSIBLE_FIT', businessModel: { statement: null, basis: 'UNKNOWN', claimIds: [] },
      facts: [{ statement: supportedSignal, claimId }], inferences: [], unknowns: [],
      opportunity: 'Repurpose existing episodes', serviceFit: 'Distribute short clips', serviceVersionId, serviceMatchClaimIds: [claimId],
      confidence: 0.9, missingInformation: [], recommendedApproach: 'Offer a short outline.',
    },
  };
}

describe('manual qualification review', () => {
  it('requires evidence and a current human review before a campaign with an ICP can enroll', async () => {
    const s = await createUserSession('qualification-review@fixture.example');
    const { campaignId, leads } = await setupCampaign(s);
    const review = BulkActionSchema.parse({ action: 'review_qualification', ids: [leads[0].id], review: 'QUALIFIED', reviewReason: 'Reviewed evidence against criteria.' });
    await expect(bulkAction(s.workspaceId, review, fixtureActor)).rejects.toMatchObject({ code: 'QUALIFICATION_REQUIRED' });
    await seedCampaignEvidence(s.workspaceId, campaignId, leads);
    const icp = await db().idealCustomerProfile.findFirstOrThrow({ where: { workspaceId: s.workspaceId } });
    await engine.updateCampaignAi(s.workspaceId, campaignId, { icpId: icp.id }, fixtureActor);
    expect((await engine.validateCampaign(s.workspaceId, campaignId)).recipients.eligible).toBe(0);
    await bulkAction(s.workspaceId, review, fixtureActor);
    expect((await engine.validateCampaign(s.workspaceId, campaignId)).recipients.eligible).toBe(1);
    await db().idealCustomerProfile.update({ where: { id: icp.id }, data: { updatedAt: new Date(Date.now() + 60_000), criteria: { mustHave: ['Changed criteria'] } } });
    expect((await engine.validateCampaign(s.workspaceId, campaignId)).recipients.eligible).toBe(0);
    await bulkAction(s.workspaceId, { ...review, review: 'DISQUALIFIED' }, fixtureActor);
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'lead.qualification_reviewed', entityId: leads[0].id } })).toBe(2);
    expect((await db().lead.findUniqueOrThrow({ where: { id: leads[0].id } })).qualificationReview).toBe('DISQUALIFIED');
  });
});

describe('AI personalization in the send pipeline', () => {
  it('requires review for AI content and blocks approval when the fact-check fails', async () => {
    const s = await createUserSession('owner@x.com');
    await addAiProvider(s.workspaceId);
    const ai = fakes.anthropic as FakeAi;
    const { campaignId, leads } = await setupCampaign(s, {
      steps: [{ delayDays: 0, personalizationMode: 'AI_FULL', variants: [{ label: 'A', subject: 'Hi {{firstName}}', body: 'Write a short and grounded introduction.' }] }],
      settings: { reviewMode: 'AI_CONTENT_ONLY', usePregeneratedAi: true },
    });
    expect((await engine.validateCampaign(s.workspaceId, campaignId)).blocking.join(' ')).toMatch(/approved EMN service/);
    await expect(engine.startCampaign(s.workspaceId, campaignId, fixtureActor)).rejects.toThrow();
    const { serviceVersionId, claimIds } = await seedCampaignEvidence(s.workspaceId, campaignId, leads);
    const [step] = (await engine.getCampaign(s.workspaceId, campaignId)).sequence!.steps;
    const unsafe = 'Hi there, Congrats on winning an award last month. Would a short outline help?';
    ai.on('PERSONALIZATION', () => writerFixture(serviceVersionId, claimIds[0], unsafe));
    ai.on('FACT_CHECK', req => {
      const unsupported = req.user.split('</untrusted_content>')[0].includes('winning an award');
      return { sentences: [{ text: unsupported ? 'Congrats on winning an award last month.' : supportedSignal, verdict: unsupported ? 'UNSUPPORTED' : 'SUPPORTED', claimIds: unsupported ? [] : [claimIds[0]], reason: unsupported ? 'Not in the source' : 'Backed by the source' }] };
    });
    const generated = await personalization.generateForLead(s.workspaceId, campaignId, leads[0].id, step.id, { delivery: true });
    expect(generated.status).toBe('BLOCKED');
    await expect(personalization.approvePersonalizations(s.workspaceId, [generated.id!], fixtureActor)).rejects.toMatchObject({ code: 'QUALITY_CHECK_FAILED' });
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({ status: 'AWAITING_APPROVAL' });
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('skipped');
    expect(fakes.gmail.sent).toHaveLength(0);

    const edited = await personalization.editPersonalization(s.workspaceId, generated.id!, {
      body: `Hi there,\n\n${supportedSignal} We help teams repurpose episodes into short videos and distribute them. Would a short outline help?`,
      rerunFactCheck: true, feedbackScope: 'CAMPAIGN',
    }, fixtureActor);
    expect(edited.status).toBe('GENERATED');
    expect((await personalization.approvePersonalizations(s.workspaceId, [generated.id!], fixtureActor)).approved).toBe(1);
    await engine.prepareOutbound(s.workspaceId, outbound.id);
    expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('sent');
    expect(fakes.gmail.sent[0].text).not.toMatch(/award/);
  });
});

describe('never sends an email without a message (the "Hi Test, … Best" incident)', () => {
  it('a new campaign cannot be submitted until step 1 is written', async () => {
    const s = await createUserSession('owner@x.com');
    const c = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns`).set('x-csrf-token', s.csrf).send({ name: 'Starter' });
    const v = await s.agent.post(`/api/v1/w/${s.workspaceId}/campaigns/${c.body.id}/validate`).set('x-csrf-token', s.csrf);
    expect(v.body.blocking.join(' ')).toMatch(/Step 1 variant A: .*placeholder/);
    expect(v.body.blocking.join(' ')).not.toMatch(/Step [234] /); // the follow-up starters are real text
  });

  it('an empty or placeholder AI email fails instead of sending the template', async () => {
    const s = await createUserSession('owner@x.com');
    await addAiProvider(s.workspaceId);
    const ai = fakes.anthropic as FakeAi;
    const { campaignId, leads } = await setupCampaign(s, { leads: 2, steps: [
      { delayDays: 0, personalizationMode: 'AI_FULL', variants: [{ label: 'A', subject: 'Hi {{firstName}}', body: 'Write a grounded message.' }] },
    ], settings: { reviewMode: 'AI_CONTENT_ONLY', usePregeneratedAi: true } });
    const { serviceVersionId, claimIds } = await seedCampaignEvidence(s.workspaceId, campaignId, leads);
    const [step] = (await engine.getCampaign(s.workspaceId, campaignId)).sequence!.steps;
    ai.on('FACT_CHECK', () => ({ sentences: [] }));
    await approveAndStart(s, campaignId);
    await engine.tick(MONDAY_10_UTC);
    for (const [index, body] of ['', 'Hi Lead1,\n\n…\n\nBest,\nArjun'].entries()) {
      ai.on('PERSONALIZATION', () => writerFixture(serviceVersionId, claimIds[index], body));
      const generated = await personalization.generateForLead(s.workspaceId, campaignId, leads[index].id, step.id, { delivery: true });
      expect(['FAILED', 'BLOCKED']).toContain(generated.status);
      await expect(personalization.approvePersonalizations(s.workspaceId, [generated.id!], fixtureActor)).rejects.toMatchObject({ code: 'QUALITY_CHECK_FAILED' });
      const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId, enrollment: { leadId: leads[index].id } } });
      await engine.prepareOutbound(s.workspaceId, outbound.id);
      expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: outbound.id } })).toMatchObject({ status: 'AWAITING_APPROVAL' });
      expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('skipped');
    }
    expect(fakes.gmail.sent).toHaveLength(0);
  });
});

it('keeps the prepared signature and footer through content-only edits, repeated review, and dispatch', async () => {
  const s = await createUserSession('managed-review@example.test');
  const { campaignId, mailbox } = await setupCampaign(s, { leads: 2, settings: { reviewMode: 'ALL', trackClicks: true } });
  await db().emailAccount.update({ where: { id: mailbox.id }, data: { signatureText: 'Fixture signature' } });
  await approveAndStart(s, campaignId);
  await engine.tick(MONDAY_10_UTC);
  const messages = await db().outboundEmail.findMany({ where: { campaignId }, orderBy: { toAddress: 'asc' } });
  expect(messages).toHaveLength(2);
  for (const message of messages) await engine.prepareOutbound(s.workspaceId, message.id);
  const [edited, unchanged] = await Promise.all(messages.map(message => engine.getOutbound(s.workspaceId, message.id)));
  expect(edited.editableBodyText).not.toContain('Fixture signature');
  expect(edited.managedBodyText).toContain('unsubscribe here:');
  const destination = 'https://example.test/query?value=hello!#fragment(a)';
  const edit = `Replacement message. See (${destination}).`;

  // A blocked review saves a revision and lets the reviewer return to it without duplicating the suffix.
  await db().outboundEmail.update({ where: { id: edited.id }, data: { factCheckStatus: 'FAILED' } });
  await expect(engine.reviewOutbound(s.workspaceId, edited.id, { decision: 'approve', bodyText: edit }, fixtureActor))
    .rejects.toMatchObject({ code: 'FACT_CHECK_FAILED' });
  const restored = await engine.getOutbound(s.workspaceId, edited.id);
  expect(restored.editableBodyText).toBe(edit);
  expect(restored.bodyText).toBe(edit + edited.managedBodyText);
  await db().outboundEmail.update({ where: { id: edited.id }, data: { factCheckStatus: 'PASSED' } });
  await engine.reviewOutbound(s.workspaceId, edited.id, { decision: 'approve', bodyText: 'Second edit. ' + restored.bodyText + '\n' }, fixtureActor);
  await db().outboundEmail.update({ where: { id: unchanged.id }, data: { managedSignature: null, managedFooter: null } });
  await engine.reviewOutbound(s.workspaceId, unchanged.id, { decision: 'approve' }, fixtureActor);
  expect((await engine.getOutbound(s.workspaceId, unchanged.id)).bodyText).toBe(unchanged.bodyText);
  expect((await engine.sendOutbound(s.workspaceId, edited.id, MONDAY_10_UTC)).outcome).toBe('sent');
  expect(fakes.gmail.sent[0]?.text).toBe('Second edit. ' + edit + edited.managedBodyText);
  const tracked = await db().trackedLink.findFirstOrThrow({ where: { outboundEmailId: edited.id, url: destination } });
  expect(fakes.gmail.sent[0]?.html).toContain(`/t/c/${tracked.token}`);
  const { recordClick } = await import('../../backend/src/services/ops.js');
  expect(await recordClick(tracked.token)).toBe(destination);
});
