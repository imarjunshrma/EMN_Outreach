import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { db } from '../../backend/src/core/db.js';
import { campaignPerformance, stepPerformance } from '../../backend/src/services/analytics.js';
import { getLead } from '../../backend/src/services/leads.js';
import * as engine from '../../backend/src/services/engine.js';
import { syncAccount } from '../../backend/src/services/accounts.js';
import { classifyMessage, heuristicClassify, INGEST_QUARANTINE_AFTER, isMessageDataError, sendReply } from '../../backend/src/services/inbox.js';
import { redis } from '../../backend/src/core/redis.js';
import { unsubscribeToken } from '../../backend/src/services/workspace.js';
import { parseRawMessage } from '../../integrations/src/email/mime.js';
import { getApp, resetDb, installFakes, createUserSession, addMailbox, addCampaignLead, addAiProvider, MONDAY_10_UTC } from '../helpers/harness.js';

let fakes: ReturnType<typeof installFakes>;
beforeEach(async () => { await resetDb(); fakes = installFakes(); });

async function sentCampaign(stopOnAutoReply = false) {
  const s = await createUserSession('owner@x.com');
  const mailbox = await addMailbox(s.workspaceId);
  const lead = await addCampaignLead(s.workspaceId, 'jane@acme.io');
  const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } } });
  const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'C', sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false }, reviewMode: 'NONE', stopOnAutoReply }), { type: 'SYSTEM' });
  await engine.saveSequence(s.workspaceId, c.id, { steps: [
    { delayDays: 0, threadMode: 'NEW_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, a quick question about your site.', weight: 1 }] },
    { delayDays: 2, threadMode: 'REPLY_IN_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: '', body: 'Bump', weight: 1 }] },
  ] }, { type: 'SYSTEM' });
  await engine.setCampaignLists(s.workspaceId, c.id, [list.id], { type: 'SYSTEM' });
  await engine.setCampaignAccounts(s.workspaceId, c.id, [mailbox.id], { type: 'SYSTEM' });
  await engine.submitCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
  await engine.approveCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
  await engine.startCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
  await engine.tick(MONDAY_10_UTC);
  const o = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: c.id } });
  await engine.prepareOutbound(s.workspaceId, o.id);
  expect((await engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).outcome).toBe('sent');
  return { s, mailbox, lead, campaignId: c.id, sentMsg: fakes.gmail.sent[0] };
}

const raw = (lines: string[]) => Buffer.from(lines.join('\r\n'));

describe('reply synchronization & stop rules', () => {
  it('attributes unique tracking events and preserves redirects when tracking is disabled', async () => {
    const { s, mailbox, lead, campaignId } = await sentCampaign();
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    await db().campaign.update({ where: { id: campaignId }, data: { trackOpens: true, trackClicks: true } });
    const link = await db().trackedLink.create({ data: { workspaceId: s.workspaceId, outboundEmailId: outbound.id, token: 'test-tracking-token', url: 'https://example.com/report?q=1' } });
    const agent = request(getApp());
    const pixel = `/api/v1/public/t/o/${outbound.id}.gif`;
    const click = `/api/v1/public/t/c/${link.token}`;
    expect((await agent.get(pixel).set('Sec-Purpose', 'prefetch')).status).toBe(200);
    expect((await agent.get(click).set('User-Agent', 'SecurityScanner')).headers.location).toBe(link.url);
    expect(await db().emailEvent.count({ where: { type: { in: ['OPENED', 'CLICKED'] } } })).toBe(0);
    for (let i = 0; i < 2; i++) {
      // A real mail client: requests without a user agent are now classified as automated.
      expect((await agent.get(pixel).set('User-Agent', 'Thunderbird/115.0')).status).toBe(200);
      expect((await agent.get(click)).status).toBe(302);
    }
    const events = await db().emailEvent.findMany({ where: { type: { in: ['OPENED', 'CLICKED'] } } });
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ workspaceId: s.workspaceId, campaignId, leadId: lead.id, emailAccountId: mailbox.id, outboundEmailId: outbound.id });
    const totals = { rawPixels: 3, uniquePixels: 1, automatedPixels: 1, privacyProxyPixels: 0, scannerPixels: 1, imageProxyPixels: 0, filteredOpens: 2, estimatedOpens: 1, rawClicks: 3, uniqueLinks: 1, automatedClicks: 1, estimatedClicks: 1 };
    expect((await getLead(s.workspaceId, lead.id)).lifetimeTracking).toEqual(totals);
    expect((await getLead(s.workspaceId, lead.id)).events.filter(e => ['OPENED', 'CLICKED'].includes(e.type))).toHaveLength(2);
    expect((await campaignPerformance(s.workspaceId)).find(c => c.id === campaignId)).toMatchObject({ estimatedOpens: 1, estimatedClicks: 1, lifetimeTracking: totals });
    const history = await s.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/activity`);
    expect(history.status).toBe(200);
    expect(history.body.lifetimeTracking).toEqual(totals);
    const outsider = await createUserSession('tracking-outsider@fixture.example');
    const otherActivity = await outsider.agent.get(`/api/v1/w/${outsider.workspaceId}/campaigns/${campaignId}/activity`);
    expect(otherActivity.status).toBe(404);
    const mailboxHealth = await s.agent.get(`/api/v1/w/${s.workspaceId}/mailbox-health`);
    expect(mailboxHealth.status).toBe(200);
    expect(mailboxHealth.body.find((row: { id: string }) => row.id === mailbox.id)).toMatchObject({ lifetimeTracking: totals });
    expect(history.body.data.map((event: { type: string }) => event.type)).toEqual(expect.arrayContaining(['OPENED', 'CLICKED', 'SENT']));
    await db().campaign.update({ where: { id: campaignId }, data: { trackClicks: false, trackOpens: false } });
    expect((await agent.get(click)).headers.location).toBe(link.url);
    expect((await agent.get(pixel)).status).toBe(200);
    expect((await getLead(s.workspaceId, lead.id)).lifetimeTracking).toEqual(totals);
    expect((await db().trackedLink.findUniqueOrThrow({ where: { id: link.id } })).clickCount).toBe(3);
    const token = unsubscribeToken(s.workspaceId, lead.emailNormalized, lead.id, outbound.id);
    expect((await agent.post(`/api/v1/public/unsubscribe/${token}`)).status).toBe(200);
    expect(await db().emailEvent.findFirst({ where: { type: 'UNSUBSCRIBED', leadId: lead.id } })).toMatchObject({ campaignId, outboundEmailId: outbound.id });
  });

  it('resumes reply effects when the message was already stored before an interruption', async () => {
    const { s, mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    const conversation = await db().conversation.findFirstOrThrow({ where: { workspaceId: s.workspaceId, campaignId } });
    const providerMessageId = 'interrupted-inbound-message';
    const m = await parseRawMessage(raw([
      'From: Jane <jane@acme.io>', 'To: sender@ourco.com', 'Subject: Re: Hello',
      'Message-ID: <interrupted-inbound-message@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, '', 'Please send more details.',
    ]), { providerMessageId });
    const stored = await db().emailMessage.create({ data: {
      workspaceId: s.workspaceId, emailAccountId: mailbox.id, conversationId: conversation.id, direction: 'INBOUND',
      providerMessageId, internetMessageId: m.internetMessageId, references: [], fromAddress: lead.emailNormalized,
      toAddresses: [mailbox.emailAddress], ccAddresses: [], sentAt: m.date, ingestPending: true,
    } });
    fakes.gmail.inbox.push(m, m);
    await syncAccount(mailbox.id);
    expect((await db().emailMessage.findUniqueOrThrow({ where: { id: stored.id } })).ingestPending).toBe(false);
    expect(await db().emailEvent.count({ where: { type: 'REPLIED', campaignId, emailMessageId: stored.id } })).toBe(1);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_REPLIED');
    const firstReply = await db().emailEvent.findFirstOrThrow({ where: { type: 'REPLIED', campaignId } });
    await db().emailEvent.create({ data: { workspaceId: s.workspaceId, campaignId, enrollmentId: firstReply.enrollmentId, type: 'REPLIED' } });
    expect(await stepPerformance(s.workspaceId, campaignId)).toMatchObject([{ step: 1, sent: 1, replied: 2 }]);
  });

  it('reconciles an outbound manual reply with a synthetic header and ingests unmatched inbound mail once', async () => {
    const { s, mailbox, campaignId, sentMsg } = await sentCampaign();
    const conversation = await db().conversation.findFirstOrThrow({ where: { campaignId } });
    await sendReply(s.workspaceId, conversation.id, 'A manual reply', null);
    const manual = fakes.gmail.sent.at(-1)!;
    const marker = 'reply-22130f59-8ad1-4aa1-ad59-57cbc2131075';
    const copy = await parseRawMessage(raw([
      'From: sender@ourco.com', 'To: jane@acme.io', 'Subject: Re: Hello',
      `Message-ID: ${manual.messageId}`, `In-Reply-To: ${sentMsg.messageId}`,
      `X-EMN-Outbound-Id: ${marker}`, '', 'A manual reply',
    ]), { providerMessageId: 'provider-sent-copy', providerThreadId: 'provider-native-thread' });
    const unmatched = await parseRawMessage(raw([
      'From: stranger@elsewhere.example', 'To: sender@ourco.com', 'Subject: Unmatched',
      'Message-ID: <unmatched@elsewhere.example>', `X-EMN-Outbound-Id: ${marker}`, '', 'An external message',
    ]), { providerMessageId: marker, providerThreadId: 'unmatched-thread' });
    fakes.gmail.inbox.push(copy, unmatched, copy, unmatched);
    expect(await syncAccount(mailbox.id)).toMatchObject({ skipped: 3, inbound: 1 });
    expect(await db().emailMessage.findUniqueOrThrow({
      where: { emailAccountId_providerMessageId: { emailAccountId: mailbox.id, providerMessageId: 'provider-sent-copy' } },
    })).toMatchObject({ conversationId: conversation.id, direction: 'OUTBOUND' });
    expect(await db().emailMessage.findMany({
      where: { emailAccountId: mailbox.id, providerMessageId: marker }, include: { conversation: true },
    })).toMatchObject([{ direction: 'INBOUND', ingestPending: false, conversation: { campaignId: null } }]);
    expect(await db().emailMessage.count({ where: { emailAccountId: mailbox.id } })).toBe(3);
    expect(await db().emailEvent.count({ where: { campaignId, type: 'REPLIED' } })).toBe(0);
  });

  it('uses the provider-native thread in the original mailbox after reconciling the sent copy', async () => {
    const { s, mailbox, campaignId, sentMsg } = await sentCampaign();
    const otherMailbox = await addMailbox(s.workspaceId, 'other@ourco.com');
    const threadId = 'native-provider-thread';
    const copy = await parseRawMessage(raw([
      'From: sender@ourco.com', 'To: jane@acme.io', 'Subject: Hello',
      `Message-ID: ${sentMsg.messageId}`, `X-EMN-Outbound-Id: ${sentMsg.headers?.['X-EMN-Outbound-Id']}`,
      'Date: Mon, 23 Nov 2026 10:00:00 +0000', '', 'Sent copy',
    ]), { providerMessageId: 'provider-copy', providerThreadId: threadId });
    const reply = await parseRawMessage(raw([
      'From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello',
      'Message-ID: <provider-thread-reply@acme.io>',
      'Date: Mon, 23 Nov 2026 11:00:00 +0000', '', 'Thanks',
    ]), { providerMessageId: 'provider-reply', providerThreadId: threadId });
    fakes.gmail.inbox.push(reply);
    await syncAccount(otherMailbox.id);
    expect(await db().emailEvent.count({ where: { campaignId, type: 'REPLIED' } })).toBe(0);
    fakes.gmail.inbox.splice(0, 1, copy, reply);
    await syncAccount(mailbox.id);
    expect(await db().emailEvent.count({ where: { campaignId, type: 'REPLIED', emailAccountId: mailbox.id } })).toBe(1);
    expect(await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).toMatchObject({ status: 'STOPPED_REPLIED' });
  });

  it('threads a reply to the original email, stops the sequence and classifies it (AI)', async () => {
    const { s, mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    await addAiProvider(s.workspaceId);
    fakes.anthropic.on('REPLY_CLASSIFICATION', () => ({ category: 'WANTS_PRICING', confidence: 0.92, sentiment: 'positive', meetingInterest: false, objection: null, unsubscribeIntent: false, isAutoReply: false }));
    fakes.gmail.inbox.push(await parseRawMessage(raw([`From: Jane <jane@acme.io>`, 'To: sender@ourco.com', 'Subject: Re: Hello Jane', 'Message-ID: <reply1@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, `References: ${sentMsg.messageId}`, 'Date: Mon, 23 Nov 2026 12:00:00 +0000', '', 'What does this cost?', '']), { providerMessageId: 'in-1', providerThreadId: `thread-${sentMsg.messageId}` }));
    const stats = await syncAccount(mailbox.id);
    expect(stats).toMatchObject({ inbound: 1, replies: 1 });
    // Running sync again is idempotent
    fakes.gmail.inbox.push(fakes.gmail.inbox[0]);
    await db().emailAccount.update({ where: { id: mailbox.id }, data: { syncCursor: '0' } });
    await syncAccount(mailbox.id);
    expect(await db().emailMessage.count({ where: { direction: 'INBOUND' } })).toBe(1);

    const conv = await db().conversation.findFirstOrThrow({ where: { leadId: lead.id }, include: { messages: true } });
    expect(conv.messages.map((m) => m.direction).sort()).toEqual(['INBOUND', 'OUTBOUND']);
    const enr = await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } });
    expect(enr.status).toBe('STOPPED_REPLIED');
    expect(await db().emailEvent.count({ where: { type: 'REPLIED', campaignId } })).toBe(1);

    const inbound = conv.messages.find((m) => m.direction === 'INBOUND')!;
    const r = await classifyMessage(s.workspaceId, inbound.id);
    expect(r?.category).toBe('WANTS_PRICING');
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('INTERESTED');
    // The prompt carried the reply only inside an untrusted block
    expect(fakes.anthropic.calls.at(-1)?.user).toMatch(/<untrusted_content source="email">[\s\S]*What does this cost\?[\s\S]*<\/untrusted_content>/);
    // No follow-up goes out after the reply
    await engine.tick(new Date('2026-11-26T10:00:00Z'));
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(1);
  });

  it('serializes overlapping mailbox sync jobs and does not duplicate stored replies', async () => {
    const { mailbox, sentMsg } = await sentCampaign();
    fakes.gmail.inbox.push(await parseRawMessage(raw([
      'From: Jane <jane@acme.io>', 'To: sender@ourco.com', 'Subject: Re: Hello', 'Message-ID: <sync-lock-reply@acme.io>',
      `In-Reply-To: ${sentMsg.messageId}`, `References: ${sentMsg.messageId}`, '', 'Thanks for the details.',
    ]), { providerMessageId: 'sync-lock-reply' }));
    const results = await Promise.all([syncAccount(mailbox.id), syncAccount(mailbox.id)]);
    expect(results.filter((r) => 'inbound' in r && r.inbound === 1)).toHaveLength(1);
    expect(results.filter((r) => r.skipped === true)).toHaveLength(1);
    expect(await db().emailMessage.count({ where: { providerMessageId: 'sync-lock-reply' } })).toBe(1);
    expect(await db().conversation.count({ where: { emailAccountId: mailbox.id } })).toBe(1);
  });

  it('processes hard bounces: suppression, lead BOUNCED, sequence stopped', async () => {
    const { mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    fakes.gmail.inbox.push(await parseRawMessage(raw([
      'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>', 'To: sender@ourco.com', 'Subject: Delivery Status Notification (Failure)', 'Message-ID: <dsn@google.com>',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B', 'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; jane@acme.io', 'Status: 5.1.1', '--B',
      'Content-Type: text/rfc822-headers', '', `Message-ID: ${sentMsg.messageId}`, `X-EMN-Outbound-Id: ${outbound.id}`, '--B--', '',
    ]), { providerMessageId: 'dsn-1' }));
    await syncAccount(mailbox.id);
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('BOUNCED');
    expect(await db().suppressionEntry.count({ where: { value: 'jane@acme.io', reason: 'HARD_BOUNCE' } })).toBe(1);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_BOUNCED');
    expect(await db().emailEvent.count({ where: { type: 'BOUNCED_HARD', outboundEmailId: outbound.id } })).toBe(1);
  });

  it('treats a Microsoft 365 "recipient not found" bounce as a bad address and stops the follow-ups', async () => {
    const { mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    fakes.gmail.inbox.push(await parseRawMessage(raw([
      'From: Microsoft Outlook <postmaster@acme.onmicrosoft.com>', 'To: sender@ourco.com', 'Subject: Undeliverable: Hello', 'Message-ID: <ndr@acme.io>',
      'Received: from mail.acme.io (10.4.1.25) by relay', // an IP that looks like a 4.x.x code must not be read as the status
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B', 'Content-Type: text/plain', '', "Your message to jane@acme.io couldn't be delivered.", '--B',
      'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; jane@acme.io', 'Action: failed', 'Status: 5.1.10',
      'Diagnostic-Code: smtp; 550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup', '--B',
      'Content-Type: text/rfc822-headers', '', `Message-ID: ${sentMsg.messageId}`, `X-EMN-Outbound-Id: ${outbound.id}`, '--B--', '',
    ]), { providerMessageId: 'ndr-1' }));
    await syncAccount(mailbox.id);
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('BOUNCED');
    expect(await db().suppressionEntry.count({ where: { value: 'jane@acme.io', reason: 'HARD_BOUNCE' } })).toBe(1);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_BOUNCED');
  });

  it('stops the sequence after a policy hard bounce without marking the address invalid', async () => {
    const { mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    fakes.gmail.inbox.push(await parseRawMessage(raw([
      'From: Mail Delivery System <MAILER-DAEMON@mx.acme.io>', 'To: sender@ourco.com', 'Subject: Undelivered Mail Returned to Sender', 'Message-ID: <pol@acme.io>',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B', 'Content-Type: message/delivery-status', '',
      'Final-Recipient: rfc822; jane@acme.io', 'Action: failed', 'Status: 5.7.1', 'Diagnostic-Code: smtp; 550 5.7.1 Message rejected as spam', '--B',
      'Content-Type: text/rfc822-headers', '', `Message-ID: ${sentMsg.messageId}`, `X-EMN-Outbound-Id: ${outbound.id}`, '--B--', '',
    ]), { providerMessageId: 'pol-1' }));
    await syncAccount(mailbox.id);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_BOUNCED');
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).not.toBe('BOUNCED');
    expect(await db().suppressionEntry.count({ where: { value: 'jane@acme.io' } })).toBe(0);
  });

  it('keeps a copied routing-loop DSN once and suppresses only its recipient, keeping the verification result', async () => {
    const { s, mailbox, lead, campaignId, sentMsg } = await sentCampaign();
    const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId } });
    const dsn = raw([
      'From: forwarder@example.net', 'To: sender@ourco.com', 'Subject: Fwd: Undeliverable', 'Message-ID: <loop@acme.io>',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B',
      'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; jane@acme.io', 'Action: failed',
      'Remote-MTA: dns; mx.acme.io', 'Status: 5.4.14', 'Diagnostic-Code: smtp; 554 5.4.14 Hop count exceeded', '--B',
      'Content-Type: text/rfc822-headers', '', `Message-ID: ${sentMsg.messageId}`, `X-EMN-Outbound-Id: ${outbound.id}`, '--B--',
    ]);
    fakes.gmail.inbox.push(
      await parseRawMessage(dsn, { providerMessageId: 'loop-inbox' }),
      await parseRawMessage(dsn, { providerMessageId: 'loop-copy' }),
    );
    await syncAccount(mailbox.id);
    const events = await db().emailEvent.findMany({ where: { outboundEmailId: outbound.id, type: 'BOUNCED_HARD' } });
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ failureClass: 'ROUTING_LOOP', status: '5.4.14', smtpCode: 554, action: 'failed', remoteMta: 'mx.acme.io' });
    // A forwarding loop means the mailbox cannot receive mail; suppress the recipient (never the forwarding sender).
    expect(await db().suppressionEntry.findMany({ where: { workspaceId: s.workspaceId }, select: { value: true, reason: true } }))
      .toEqual([{ value: 'jane@acme.io', reason: 'HARD_BOUNCE' }]);
    expect(await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ status: 'BOUNCED', emailVerificationStatus: 'VALID' });
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_BOUNCED');
  });

  it('retains an uncorrelated delivery report without counting it as a bounce', async () => {
    const { mailbox, s } = await sentCampaign();
    fakes.gmail.inbox.push(await parseRawMessage(raw([
      'From: postmaster@example.net', 'To: sender@ourco.com', 'Subject: Delivery failure', 'Message-ID: <unknown-dsn@example.net>',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"', '', '--B',
      'Content-Type: message/delivery-status', '', 'Final-Recipient: rfc822; stranger@example.net', 'Status: 5.0.0', '--B--',
    ]), { providerMessageId: 'unknown-dsn' }));
    await syncAccount(mailbox.id);
    expect(await db().emailEvent.findFirst({ where: { workspaceId: s.workspaceId, type: 'DSN_REPORTED' } }))
      .toMatchObject({ emailAccountId: mailbox.id, metadata: { correlated: false, status: '5.0.0' } });
  });

  it('auto-replies do not stop the sequence unless configured', async () => {
    const { mailbox, campaignId, sentMsg } = await sentCampaign(false);
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Automatic reply: Hello', 'Auto-Submitted: auto-replied', 'Message-ID: <ooo@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, '', 'I am out of office', '']), { providerMessageId: 'ooo-1' }));
    await syncAccount(mailbox.id);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('ACTIVE');
    expect(await db().emailEvent.count({ where: { type: 'AUTO_REPLIED' } })).toBe(1);
  });

  it('honours opt-outs in replies even without an AI provider (keyword fallback)', async () => {
    const { s, mailbox, lead } = await sentCampaign();
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello', 'Message-ID: <stop@acme.io>', '', 'Please remove me from your list.', '']), { providerMessageId: 'stop-1' }));
    await syncAccount(mailbox.id);
    const msg = await db().emailMessage.findFirstOrThrow({ where: { providerMessageId: 'stop-1' } });
    const r = await classifyMessage(s.workspaceId, msg.id);
    expect(r?.category).toBe('UNSUBSCRIBE');
    expect(await db().suppressionEntry.count({ where: { value: 'jane@acme.io', reason: 'UNSUBSCRIBED' } })).toBe(1);
    expect((await db().lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe('UNSUBSCRIBED');
    expect(heuristicClassify('This is spam, reporting you').category).toBe('COMPLAINT');
  });

  it('sends manual replies from the original mailbox, in thread', async () => {
    const { s, lead, sentMsg } = await sentCampaign();
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello Jane', 'Message-ID: <q@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, `References: ${sentMsg.messageId}`, '', 'Tell me more', '']), { providerMessageId: 'q-1' }));
    const mailbox = await db().emailAccount.findFirstOrThrow({ where: { workspaceId: s.workspaceId } });
    await syncAccount(mailbox.id);
    const conv = await db().conversation.findFirstOrThrow({ where: { leadId: lead.id } });
    await sendReply(s.workspaceId, conv.id, 'Happy to share details.', s.userId);
    const out = fakes.gmail.sent.at(-1)!;
    expect(out.from.address).toBe('sender@ourco.com');
    expect(out.to).toBe('jane@acme.io');
    expect(out.inReplyTo).toBe('<q@acme.io>');
    expect(out.references).toEqual([sentMsg.messageId, '<q@acme.io>']);
  });
});

describe('follow-up cancellation races & mailbox resilience', () => {
  const FOLLOW_UP_DUE = new Date('2026-11-26T10:00:00Z');

  async function queuedFollowUp() {
    const ctx = await sentCampaign();
    await engine.tick(FOLLOW_UP_DUE);
    const followUp = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: ctx.campaignId, status: 'PENDING' } });
    return { ...ctx, followUp };
  }

  it('does not create a follow-up when eligibility changes after the first send', async () => {
    const { s, lead, campaignId } = await sentCampaign();
    await db().lead.update({ where: { id: lead.id }, data: { emailVerificationStatus: 'UNKNOWN' } });
    await engine.tick(new Date(MONDAY_10_UTC.getTime() + 2 * 86_400_000));
    expect(await db().outboundEmail.count({ where: { workspaceId: s.workspaceId, campaignId } })).toBe(1);
    expect(await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } }))
      .toMatchObject({ stopReason: expect.stringContaining('UNKNOWN') });
  });

  it('a reply that arrives while the follow-up is queued cancels it before submission', async () => {
    const { mailbox, campaignId, sentMsg, followUp, s } = await queuedFollowUp();
    await engine.prepareOutbound(s.workspaceId, followUp.id);
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: followUp.id } })).status).toBe('QUEUED');
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello', 'Message-ID: <race-reply@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, '', 'Interested, call me.', '']), { providerMessageId: 'race-reply' }));
    await syncAccount(mailbox.id);
    expect(await engine.sendOutbound(s.workspaceId, followUp.id, FOLLOW_UP_DUE)).toMatchObject({ outcome: 'skipped' });
    expect(fakes.gmail.sent).toHaveLength(1);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: followUp.id } })).toMatchObject({ status: 'CANCELLED' });
    expect(await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).toMatchObject({ status: 'STOPPED_REPLIED' });
  });

  it('an unsubscribe that arrives while the follow-up is queued cancels it before submission', async () => {
    const { s, lead, followUp } = await queuedFollowUp();
    await engine.prepareOutbound(s.workspaceId, followUp.id);
    const token = unsubscribeToken(s.workspaceId, lead.emailNormalized, lead.id);
    expect((await request(getApp()).post(`/api/v1/public/unsubscribe/${token}`).type('form').send('List-Unsubscribe=One-Click')).status).toBe(200);
    await engine.sendOutbound(s.workspaceId, followUp.id, FOLLOW_UP_DUE);
    expect(fakes.gmail.sent).toHaveLength(1);
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: followUp.id } })).status).toBe('CANCELLED');
  });

  it('preparation never revives a follow-up that a reply cancelled concurrently', async () => {
    const { s, lead, campaignId, followUp } = await queuedFollowUp();
    // Deterministic interleaving: the stop lands after preparation has loaded the PENDING email.
    const original = db().workspace.findUniqueOrThrow.bind(db().workspace);
    const spy = vi.spyOn(db().workspace, 'findUniqueOrThrow').mockImplementationOnce((async (args: never) => {
      await engine.stopEnrollmentsForLead(s.workspaceId, lead.id, 'STOPPED_REPLIED', 'prospect replied');
      return original(args);
    }) as never);
    try {
      expect(await engine.prepareOutbound(s.workspaceId, followUp.id)).toEqual({ skipped: true });
    } finally { spy.mockRestore(); }
    expect((await db().outboundEmail.findUniqueOrThrow({ where: { id: followUp.id } })).status).toBe('CANCELLED');
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_REPLIED');
  });

  it('does not resume follow-ups when the prospect replied while the first send was uncertain', async () => {
    const s = await createUserSession('uncertain-reply@fixture.example');
    const mailbox = await addMailbox(s.workspaceId);
    const lead = await addCampaignLead(s.workspaceId, 'jane@acme.io');
    const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } } });
    const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'C', sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false }, reviewMode: 'NONE' }), { type: 'SYSTEM' });
    await engine.saveSequence(s.workspaceId, c.id, { steps: [
      { delayDays: 0, threadMode: 'NEW_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, a quick question about your site.', weight: 1 }] },
      { delayDays: 2, threadMode: 'REPLY_IN_THREAD', personalizationMode: 'TEMPLATE_ONLY', condition: 'ALWAYS', variants: [{ label: 'A', subject: '', body: 'Bump', weight: 1 }] },
    ] }, { type: 'SYSTEM' });
    await engine.setCampaignLists(s.workspaceId, c.id, [list.id], { type: 'SYSTEM' });
    await engine.setCampaignAccounts(s.workspaceId, c.id, [mailbox.id], { type: 'SYSTEM' });
    await engine.submitCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.approveCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.startCampaign(s.workspaceId, c.id, { type: 'SYSTEM' });
    await engine.tick(MONDAY_10_UTC);
    const o = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: c.id } });
    await engine.prepareOutbound(s.workspaceId, o.id);
    fakes.gmail.failAfterAccept = true;
    await expect(engine.sendOutbound(s.workspaceId, o.id, MONDAY_10_UTC)).rejects.toThrow(/network/);
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: 'UNCERTAIN' });
    const accepted = fakes.gmail.sent[0];
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello', 'Message-ID: <during-uncertain@acme.io>',
      `In-Reply-To: ${accepted.messageId}`, `References: ${accepted.messageId}`, 'Date: Mon, 23 Nov 2026 10:30:00 +0000', '', 'Not interested, thanks.', '']), { providerMessageId: 'during-uncertain' }));
    await syncAccount(mailbox.id);
    expect((await engine.sendOutbound(s.workspaceId, o.id, new Date(MONDAY_10_UTC.getTime() + 3_600_000))).outcome).toBe('reconciled');
    expect(await db().outboundEmail.findUniqueOrThrow({ where: { id: o.id } })).toMatchObject({ status: 'SENT' });
    expect(await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId: c.id } })).toMatchObject({ status: 'STOPPED_REPLIED', nextActionAt: null });
    await engine.tick(new Date('2026-11-26T10:00:00Z'));
    expect(await db().outboundEmail.count({ where: { campaignId: c.id } })).toBe(1);
    expect(fakes.gmail.sent).toHaveLength(1);
  });

  it('quarantines a message that cannot be stored so later replies are still ingested', async () => {
    const { s, mailbox, campaignId, sentMsg } = await sentCampaign();
    const malformed = await parseRawMessage(raw(['From: stranger@elsewhere.example', 'To: sender@ourco.com', 'Subject: Broken', 'Message-ID: <broken@elsewhere.example>', '', 'body']), { providerMessageId: 'malformed-1' });
    malformed.subject = 'Broken\u0000subject'; // PostgreSQL text cannot store NUL bytes: a deterministic persistence failure
    fakes.gmail.inbox.push(malformed);
    for (let attempt = 1; attempt < 3; attempt++) await expect(syncAccount(mailbox.id)).rejects.toThrow(/could not be stored/);
    expect((await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).syncCursor).toBeNull();
    expect(await syncAccount(mailbox.id)).toMatchObject({ quarantined: 1 });
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'mailbox.message_quarantined', entityId: mailbox.id } })).toBe(1);
    fakes.gmail.inbox.push(await parseRawMessage(raw(['From: jane@acme.io', 'To: sender@ourco.com', 'Subject: Re: Hello', 'Message-ID: <after-poison@acme.io>', `In-Reply-To: ${sentMsg.messageId}`, '', 'Sounds good', '']), { providerMessageId: 'after-poison' }));
    expect(await syncAccount(mailbox.id)).toMatchObject({ inbound: 1, replies: 1, quarantined: 0 });
    expect(await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).toMatchObject({ status: 'STOPPED_REPLIED' });
  });
});

describe('mailbox quarantine safety', () => {
  const dataError = () => Object.assign(new Error('Database error'), { code: 'P2039', meta: { driverAdapterError: { cause: { originalCode: '22021' } } } });
  const connectionError = () => Object.assign(new Error("Can't reach database server"), { code: 'P1001' });
  // An existing thread routes the insert through db().emailMessage.create, where a spy can inject failures.
  const existingThread = (workspaceId: string, emailAccountId: string, id: string) => db().conversation.create({ data: { workspaceId, emailAccountId, providerThreadId: `thread-${id}`, lastMessageAt: MONDAY_10_UTC } });
  const stranger = (id: string) => parseRawMessage(raw(['From: stranger@elsewhere.example', 'To: sender@ourco.com', `Subject: ${id}`, `Message-ID: <${id}@elsewhere.example>`, '', 'body']), { providerMessageId: id, providerThreadId: `thread-${id}` });

  it('classifies only message data errors as quarantinable', () => {
    expect(isMessageDataError(dataError())).toBe(true);
    expect(isMessageDataError(Object.assign(new Error('x'), { code: 'P2007' }))).toBe(true);
    for (const e of [connectionError(), Object.assign(new Error('x'), { code: 'P2024' }), Object.assign(new Error('x'), { code: 'P2034' }),
      Object.assign(new Error('x'), { code: 'P2039', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } }), new TypeError('bug'), null]) {
      expect(isMessageDataError(e)).toBe(false);
    }
  });

  it('never quarantines transient failures however often they repeat, and ingests once the database recovers', async () => {
    const { s, mailbox } = await sentCampaign();
    await existingThread(s.workspaceId, mailbox.id, 'transient-1');
    fakes.gmail.inbox.push(await stranger('transient-1'));
    const spy = vi.spyOn(db().emailMessage, 'create').mockRejectedValue(connectionError());
    try {
      for (let i = 0; i < INGEST_QUARANTINE_AFTER + 2; i++) await expect(syncAccount(mailbox.id)).rejects.toThrow();
    } finally { spy.mockRestore(); }
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'mailbox.message_quarantined' } })).toBe(0);
    expect((await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).syncCursor).toBeNull();
    expect(await syncAccount(mailbox.id)).toMatchObject({ inbound: 1, quarantined: 0 });
    expect(await db().emailMessage.count({ where: { providerMessageId: 'transient-1' } })).toBe(1);
  });

  it('counts only consecutive data failures', async () => {
    const { s, mailbox } = await sentCampaign();
    await existingThread(s.workspaceId, mailbox.id, 'flaky-1');
    fakes.gmail.inbox.push(await stranger('flaky-1'));
    const original = db().emailMessage.create.bind(db().emailMessage);
    const spy = vi.spyOn(db().emailMessage, 'create').mockRejectedValueOnce(dataError()).mockRejectedValueOnce(dataError()).mockImplementation(original as never);
    try {
      for (let i = 0; i < 2; i++) await expect(syncAccount(mailbox.id)).rejects.toThrow();
      expect(await syncAccount(mailbox.id)).toMatchObject({ inbound: 1, quarantined: 0 });
    } finally { spy.mockRestore(); }
    expect(await redis().exists(`inbox-ingest-failures:${mailbox.id}:flaky-1`)).toBe(0);
    expect(await db().auditLog.count({ where: { workspaceId: s.workspaceId, action: 'mailbox.message_quarantined' } })).toBe(0);
  });

  it('quarantines a bad body without an empty conversation, advances the cursor once and does not re-audit', async () => {
    const { s, mailbox } = await sentCampaign();
    const bad = await stranger('bad-body');
    bad.text = 'line one\u0000line two';
    fakes.gmail.inbox.push(bad);
    for (let i = 1; i < INGEST_QUARANTINE_AFTER; i++) await expect(syncAccount(mailbox.id)).rejects.toThrow(/could not be stored/);
    expect(await db().conversation.count({ where: { emailAccountId: mailbox.id, providerThreadId: 'thread-bad-body' } })).toBe(0);
    expect(await syncAccount(mailbox.id)).toMatchObject({ quarantined: 1 });
    const cursor = (await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).syncCursor;
    expect(cursor).toBe(String(fakes.gmail.inbox.length));
    expect(await syncAccount(mailbox.id)).toMatchObject({ quarantined: 0, inbound: 0 });
    expect((await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).syncCursor).toBe(cursor);
    const audits = await db().auditLog.findMany({ where: { workspaceId: s.workspaceId, action: 'mailbox.message_quarantined' }, select: { entityType: true, entityId: true, metadata: true } });
    expect(audits).toEqual([{ entityType: 'email_account', entityId: mailbox.id, metadata: { providerMessageId: 'bad-body', attempts: INGEST_QUARANTINE_AFTER, errorCode: 'P2039' } }]);
    expect(JSON.stringify(audits)).not.toMatch(/line one|stranger@/);
    expect(await db().conversation.count({ where: { emailAccountId: mailbox.id, providerThreadId: 'thread-bad-body' } })).toBe(0);
  });
});

describe('unsubscribe', () => {
  it('one-click POST suppresses, stops sequences, is idempotent and rejects forged tokens', async () => {
    const { s, lead, campaignId } = await sentCampaign();
    const token = unsubscribeToken(s.workspaceId, lead.emailNormalized, lead.id);
    const app = getApp();
    expect((await request(app).post(`/api/v1/public/unsubscribe/${token}`).type('form').send('List-Unsubscribe=One-Click')).status).toBe(200);
    expect((await request(app).post(`/api/v1/public/unsubscribe/${token}`)).status).toBe(200);
    expect(await db().suppressionEntry.count({ where: { value: lead.emailNormalized } })).toBe(1);
    expect((await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId } })).status).toBe('STOPPED_UNSUBSCRIBED');
    expect(await db().emailEvent.count({ where: { type: 'UNSUBSCRIBED', leadId: lead.id } })).toBe(1);
    expect((await request(app).post(`/api/v1/public/unsubscribe/${token.slice(0, -3)}abc`)).status).toBe(400);
  });

  it('requires a documented reason to remove an opt-out', async () => {
    const s = await createUserSession('owner@x.com');
    const e = await db().suppressionEntry.create({ data: { workspaceId: s.workspaceId, type: 'EMAIL', value: 'x@y.com', reason: 'UNSUBSCRIBED' } });
    const r = await s.agent.delete(`/api/v1/w/${s.workspaceId}/suppressions/${e.id}?reason=oops`).set('x-csrf-token', s.csrf);
    expect(r.status).toBe(400);
    const ok = await s.agent.delete(`/api/v1/w/${s.workspaceId}/suppressions/${e.id}?reason=${encodeURIComponent('Re-subscribed in writing on 2026-11-20')}`).set('x-csrf-token', s.csrf);
    expect(ok.status).toBe(200);
  });
});
