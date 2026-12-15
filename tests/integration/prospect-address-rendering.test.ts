import { beforeEach, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { QUEUES, queue } from '../../backend/src/core/queues.js';
import * as engine from '../../backend/src/services/engine.js';
import { canContactCampaign, researchProspectAddress } from '../../backend/src/services/prospect-address.js';
import { addLead, addMailbox, createUserSession, installFakes, MONDAY_10_UTC, resetDb } from '../helpers/harness.js';

const actor = { type: 'SYSTEM' } as const;
let fakes: ReturnType<typeof installFakes>;
beforeEach(async () => { await resetDb(); fakes = installFakes(); });

it('holds a deliverable address until ownership is confirmed and honors changes and suppression', async () => {
  const { workspaceId } = await createUserSession('identity-owner@example.test');
  const lead = await addLead(workspaceId, 'ada@gmail.example', { firstName: 'Ada', lastName: 'Lovelace', website: 'https://ada.example' });
  expect(await canContactCampaign(workspaceId, lead, {})).toMatchObject({ allowed: false, retryAt: expect.any(Date) });
  const [job] = await queue(QUEUES.research).getWaiting();
  expect(job.name).toBe('prospect.address');
  fakes.fetcher.pages.set('https://ada.example', {
    url: 'https://ada.example', title: 'Contact', status: 200, text: 'Ada Lovelace — Email: ada@gmail.example', links: [],
  });
  await researchProspectAddress(workspaceId, lead.id, job.data.fingerprint);
  expect(await db().prospectAddressAssessment.findFirst()).toMatchObject({ status: 'VERIFIED', email: lead.emailNormalized });
  expect(await canContactCampaign(workspaceId, lead, {})).toMatchObject({ allowed: true });
  const mailbox = await addMailbox(workspaceId);
  const list = await db().leadList.create({ data: { workspaceId, name: 'Identity fixture',
    members: { create: { workspaceId, leadId: lead.id } },
  } });
  const campaign = await engine.createCampaign(workspaceId, engine.CampaignCreateSchema.parse({
    name: 'Verified campaign',
    sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false },
  }), actor);
  await engine.setCampaignLists(workspaceId, campaign.id, [list.id], actor);
  await engine.setCampaignAccounts(workspaceId, campaign.id, [mailbox.id], actor);
  await engine.saveSequence(workspaceId, campaign.id, engine.SequenceSchema.parse({ steps: [
    { delayDays: 0, variants: [{ label: 'A', subject: 'Hello', body: 'Hi Ada, I have an idea for your project.' }] },
    { delayDays: 1, threadMode: 'REPLY_IN_THREAD', variants: [{ label: 'A', subject: '', body: 'Following up on the project idea.' }] },
  ] }), actor);
  await engine.submitCampaign(workspaceId, campaign.id, actor);
  await engine.approveCampaign(workspaceId, campaign.id, actor);
  await engine.startCampaign(workspaceId, campaign.id, actor);
  await engine.tick(MONDAY_10_UTC);
  const first = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id } });
  await engine.prepareOutbound(workspaceId, first.id);
  expect(await engine.sendOutbound(workspaceId, first.id, MONDAY_10_UTC)).toMatchObject({ outcome: 'sent' });
  const enrollment = await db().sequenceEnrollment.findFirstOrThrow({ where: { campaignId: campaign.id } });
  await engine.tick(enrollment.nextActionAt!);
  const followUp = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id, id: { not: first.id } } });
  await engine.prepareOutbound(workspaceId, followUp.id);
  await db().prospectAddressAssessment.updateMany({ where: { workspaceId }, data: { expiresAt: new Date(0) } });
  expect(await engine.sendOutbound(workspaceId, followUp.id, enrollment.nextActionAt!)).toMatchObject({ outcome: 'deferred' });
  expect(fakes.gmail.sent).toHaveLength(1);

  await db().lead.update({ where: { id: lead.id }, data: { lastName: 'Byron' } });
  expect(await canContactCampaign(workspaceId, lead, {})).toMatchObject({ allowed: false });
  await db().lead.update({ where: { id: lead.id }, data: { lastName: 'Lovelace', status: 'UNSUBSCRIBED' } });
  expect(await canContactCampaign(workspaceId, lead, {})).toMatchObject({ allowed: false, reasons: expect.arrayContaining(['lead status UNSUBSCRIBED']) });
});

it('inspects multipart safely and only sends to a designated address outside the leads database', async () => {
  const s = await createUserSession('inspection@example.test');
  const { workspaceId } = s;
  const first = await addMailbox(workspaceId, 'first@example.test');
  const second = await addMailbox(workspaceId, 'second@example.test');
  await db().emailAccount.update({ where: { id: second.id }, data: { signatureText: 'Second signature', replyTo: 'reply@example.test' } });
  const lead = await addLead(workspaceId, 'reader@example.test', { firstName: 'Ada', secondaryEmail: 'secondary@example.test' });
  const campaign = await engine.createCampaign(workspaceId, engine.CampaignCreateSchema.parse({ name: 'Inspection fixture' }), actor);
  await engine.setCampaignAccounts(workspaceId, campaign.id, [first.id, second.id], actor);
  await engine.saveSequence(workspaceId, campaign.id, engine.SequenceSchema.parse({ steps: [{
    delayDays: 0, variants: [{ label: 'A', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}},\n\nYour sender is {{sender.email}}.' }],
  }] }), actor);
  const input = { leadId: lead.id, stepOrder: 1, emailAccountId: second.id };
  const inspection = await engine.inspectCampaignEmail(workspaceId, campaign.id, input);
  expect(inspection).toMatchObject({ subject: 'Hello Ada', replyTo: 'reply@example.test', text: expect.stringContaining('Second signature') });
  expect(inspection.text).toContain(second.emailAddress);
  expect(inspection.html).toContain('<br><br>');
  expect(inspection.mime).toContain('multipart/alternative');
  expect(await db().trackedLink.count()).toBe(0);
  expect(fakes.gmail.sent).toHaveLength(0);
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const designate = (campaignTestInbox: string) => db().workspace.update({ where: { id: workspaceId }, data: {
    settings: { ...(workspace.settings as object), campaignTestInbox },
  } });
  await designate('secondary@example.test');
  await expect(engine.sendTestEmail(workspaceId, campaign.id, { ...input, to: 'secondary@example.test' }, actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await designate('designated@example.test');
  await expect(engine.sendTestEmail(workspaceId, campaign.id, { ...input, to: 'wrong@example.test' }, actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await engine.sendTestEmail(workspaceId, campaign.id, { ...input, to: 'designated@example.test' }, actor);
  expect(fakes.gmail.sent).toHaveLength(1);
  expect(fakes.gmail.sent[0]).toMatchObject({ to: 'designated@example.test', subject: '[TEST] Hello Ada', replyTo: 'reply@example.test', html: expect.stringContaining('Second signature') });
  expect(await db().outboundEmail.count()).toBe(0);
});
