import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { db } from '../../backend/src/core/db.js';
import * as engine from '../../backend/src/services/engine.js';
import { getLead } from '../../backend/src/services/leads.js';
import { getApp, resetDb, installFakes, createUserSession, addMailbox, addCampaignLead, MONDAY_10_UTC } from '../helpers/harness.js';

let fakes: ReturnType<typeof installFakes>;
beforeEach(async () => { await resetDb(); fakes = installFakes(); });

const IPHONE_MAIL = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const GMAIL_PROXY = 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)';

async function sentEmail(trackOpens: boolean) {
  const s = await createUserSession('tracking-owner@fixture.example');
  const mailbox = await addMailbox(s.workspaceId);
  const lead = await addCampaignLead(s.workspaceId, 'reader@acme.example');
  const list = await db().leadList.create({ data: { workspaceId: s.workspaceId, name: 'L', members: { create: { workspaceId: s.workspaceId, leadId: lead.id } } } });
  const c = await engine.createCampaign(s.workspaceId, engine.CampaignSettingsSchema.parse({ name: 'Tracked', sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false }, reviewMode: 'NONE', trackOpens }), { type: 'SYSTEM' });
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
  const outbound = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: c.id } });
  await engine.prepareOutbound(s.workspaceId, outbound.id);
  expect((await engine.sendOutbound(s.workspaceId, outbound.id, MONDAY_10_UTC)).outcome).toBe('sent');
  const pixel = `/api/v1/public/t/o/${outbound.id}.gif`;
  return { s, lead, mailbox, campaignId: c.id, outbound, pixel, agent: request(getApp()) };
}

const counters = (id: string) => db().outboundEmail.findUniqueOrThrow({ where: { id }, select: { pixelRequestCount: true, automatedPixelRequestCount: true, privacyProxyPixelRequestCount: true, imageProxyPixelRequestCount: true } });
const opens = () => db().emailEvent.findMany({ where: { type: 'OPENED' } });

describe('open tracking', () => {
  it('embeds one unique pixel only when the campaign enables open tracking (off by default)', async () => {
    expect(engine.CampaignSettingsSchema.parse({ name: 'x' }).trackOpens).toBe(false);
    const { outbound } = await sentEmail(true);
    expect(fakes.gmail.sent[0].html).toContain(`/t/o/${outbound.id}.gif`);
    expect(fakes.gmail.sent[0].html?.match(/\/t\/o\//g)).toHaveLength(1);
  });

  it('records nothing for a missing pixel: no pixel when tracking is off, unknown and malformed IDs ignored', async () => {
    const { outbound, pixel, agent } = await sentEmail(false);
    expect(fakes.gmail.sent[0].html ?? '').not.toContain('/t/o/');
    const res = await agent.get(pixel).set('User-Agent', IPHONE_MAIL);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/gif');
    expect((await agent.get('/api/v1/public/t/o/00000000-0000-4000-8000-000000000000.gif')).status).toBe(200);
    expect((await agent.get('/api/v1/public/t/o/not-a-uuid.gif')).status).toBe(200);
    expect(await counters(outbound.id)).toMatchObject({ pixelRequestCount: 0 });
    expect(await opens()).toHaveLength(0);
  });

  it('excludes Apple Mail Privacy Protection pre-fetches from opens but keeps them in raw counts', async () => {
    const { outbound, pixel, agent, s, lead } = await sentEmail(true);
    await agent.get(pixel).set('User-Agent', 'Mozilla/5.0');
    await agent.get(pixel).set('User-Agent', IPHONE_MAIL).set('X-Forwarded-For', '17.58.101.24');
    expect(await counters(outbound.id)).toEqual({ pixelRequestCount: 2, automatedPixelRequestCount: 2, privacyProxyPixelRequestCount: 2, imageProxyPixelRequestCount: 0 });
    expect(await opens()).toHaveLength(0);
    expect((await getLead(s.workspaceId, lead.id)).lifetimeTracking).toMatchObject({ rawPixels: 2, privacyProxyPixels: 2, scannerPixels: 0, filteredOpens: 0, estimatedOpens: 0 });
  });

  it('counts a Gmail image-proxy fetch as one estimated open, labelled as proxied', async () => {
    const { outbound, pixel, agent, s, lead, campaignId, mailbox } = await sentEmail(true);
    await agent.get(pixel).set('User-Agent', GMAIL_PROXY);
    const events = await opens();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ workspaceId: s.workspaceId, campaignId, leadId: lead.id, emailAccountId: mailbox.id, outboundEmailId: outbound.id });
    expect(events[0].metadata).toMatchObject({ estimate: true, via: 'image_proxy' });
    expect(await counters(outbound.id)).toMatchObject({ pixelRequestCount: 1, automatedPixelRequestCount: 0, imageProxyPixelRequestCount: 1 });
  });

  it('never inflates unique opens with duplicate or concurrent requests', async () => {
    const { outbound, pixel, agent, s, campaignId } = await sentEmail(true);
    await Promise.all(Array.from({ length: 5 }, () => agent.get(pixel).set('User-Agent', IPHONE_MAIL)));
    await agent.get(pixel).set('User-Agent', GMAIL_PROXY);
    expect(await opens()).toHaveLength(1);
    expect(await counters(outbound.id)).toMatchObject({ pixelRequestCount: 6, automatedPixelRequestCount: 0 });
    const activity = await s.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/activity`);
    expect(activity.body.lifetimeTracking).toMatchObject({ rawPixels: 6, filteredOpens: 6, estimatedOpens: 1, uniquePixels: 1 });
  });

  it('excludes security scanners and delivery-time fetches, separately from Apple pre-fetches', async () => {
    const { outbound, pixel, agent, s, campaignId } = await sentEmail(true);
    await agent.get(pixel).set('User-Agent', 'Mimecast Security Scanner');
    await agent.get(pixel).set('User-Agent', IPHONE_MAIL).set('Sec-Purpose', 'prefetch');
    await agent.head(pixel).set('User-Agent', IPHONE_MAIL);
    await db().outboundEmail.update({ where: { id: outbound.id }, data: { sentAt: new Date() } });
    await agent.get(pixel).set('User-Agent', IPHONE_MAIL);
    await agent.get(pixel).set('User-Agent', 'Mozilla/5.0');
    expect(await opens()).toHaveLength(0);
    const activity = await s.agent.get(`/api/v1/w/${s.workspaceId}/campaigns/${campaignId}/activity`);
    expect(activity.body.lifetimeTracking).toMatchObject({ rawPixels: 5, automatedPixels: 5, scannerPixels: 4, privacyProxyPixels: 1, filteredOpens: 0, estimatedOpens: 0 });
  });

  it('never changes follow-up scheduling when an open is recorded', async () => {
    const { outbound, pixel, agent } = await sentEmail(true);
    const before = await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: outbound.enrollmentId } });
    await agent.get(pixel).set('User-Agent', IPHONE_MAIL);
    expect(await opens()).toHaveLength(1);
    const after = await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: outbound.enrollmentId } });
    // The enrollment (status, next action time, sender) is untouched: opens never drive the sequence.
    expect(after).toEqual(before);
  });
});
