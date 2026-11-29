import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { assertBrowserE2eSafety, E2E_STORAGE_ROOT } from '../backend/src/core/browser-e2e-safety.js';
import { db, disconnectDb } from '../backend/src/core/db.js';
import { createService, approveServiceVersion, ServiceCreateSchema, setCampaignServices } from '../backend/src/services/business-knowledge.js';
import { CampaignSettingsSchema, SequenceSchema, createCampaign, saveSequence, setCampaignLists } from '../backend/src/services/engine.js';
import { Queue } from 'bullmq';
import { QUEUES, closeQueues } from '../backend/src/core/queues.js';
import { closeRedis, redis } from '../backend/src/core/redis.js';

const actor = { type: 'SYSTEM' as const };

test.afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await disconnectDb();
});

test('imports Apollo leads and prepares drafts in Chrome with delivery disabled', async ({ page }) => {
  expect(assertBrowserE2eSafety()).toBe(true);
  const workspace = await db().workspace.findUniqueOrThrow({ where: { slug: 'elite-media-e2e' } });
  const run = randomUUID().slice(0, 8);
  const listName = `Draft test ${run}`;
  const campaign = await createCampaign(workspace.id, CampaignSettingsSchema.parse({ name: listName }), actor);
  await saveSequence(workspace.id, campaign.id, SequenceSchema.parse({ steps: [{
    delayDays: 0, personalizationMode: 'AI_FULL', variants: [{ label: 'A', subject: 'An idea', body: 'Open a conversation.' }],
  }] }), actor);
  const name = 'Social & Content';
  let version = await db().businessServiceVersion.findFirst({ where: { workspaceId: workspace.id, status: 'APPROVED', service: { name } } });
  if (!version) {
    const service = await createService(workspace.id, ServiceCreateSchema.parse({ name, description: 'Short-form video adaptations and distribution for existing content, educational programs and events.' }), actor);
    version = await approveServiceVersion(workspace.id, service.versions[0].id, actor);
  }
  await setCampaignServices(workspace.id, campaign.id, [{ serviceVersionId: version.id }], actor);
  const deliveryQueues = [QUEUES.prepare, QUEUES.send].map(name => new Queue(name, { connection: redis(), prefix: process.env.QUEUE_PREFIX }));
  const beforeDelivery = await Promise.all(deliveryQueues.map(queue => queue.getJobCounts()));
  for (const queue of deliveryQueues) await queue.close();

  await page.goto('/login');
  await page.getByLabel('Email').fill('owner@elite-media.e2e.test');
  await page.getByLabel('Password', { exact: true }).fill(readFileSync(`${E2E_STORAGE_ROOT}/fixture-password`, 'utf8'));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login$/, { timeout: 30_000 });

  const workspacePath = `/w/${workspace.id}`;
  await page.goto(`${workspacePath}/leads/import?destination=new`);
  const contacts = [
    ['Ava', 'Founder', 'Signalwork', 'signalwork.example', 'https://www.linkedin.com/in/synthetic-founder'],
    ['Lena', 'Content Director', 'Learnfield', 'learnfield.example', ''],
    ['Ari', 'Event Organizer', 'Eventfield', 'eventfield.example', ''],
    ['Sam', 'Owner', 'Basicfield', 'basicfield.example', ''],
    ['Niko', 'Policy Analyst', 'Registryfield', 'registryfield.example', ''],
    ['Lee', 'Podcast Producer', 'Profilefield', 'profilefield.example', ''],
    ['Jo', 'Founder', 'Signalwork', 'signalwork.example', ''],
  ];
  const csv = ['First Name,Title,Company Name,Website,Person Linkedin Url,Email,Email Status',
    ...contacts.map(([first, title, company, host, linkedin], index) => `${first},${title},${company},https://${host},${linkedin},${run}-${index}@${host},Verified`)].join('\n');
  await page.getByLabel('New list name').fill(listName);
  await page.getByLabel('Choose CSV or Excel file').setInputFiles({ name: 'apollo-synthetic.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByLabel('Map Person Linkedin Url')).toHaveValue('linkedinUrl');
  await page.getByRole('button', { name: 'Start import' }).click();
  await expect.poll(() => db().leadListMember.count({ where: { list: { workspaceId: workspace.id, name: listName } } })).toBe(contacts.length);
  const list = await db().leadList.findFirstOrThrow({ where: { workspaceId: workspace.id, name: listName } });
  await setCampaignLists(workspace.id, campaign.id, [list.id], actor);

  const brokenLead = await db().lead.findFirstOrThrow({ where: { workspaceId: workspace.id, emailNormalized: `${run}-6@signalwork.example` } });
  const step = await db().sequenceStep.findFirstOrThrow({ where: { sequence: { campaignId: campaign.id } } });
  await db().leadPersonalization.create({
    data: { workspaceId: workspace.id, campaignId: campaign.id, leadId: brokenLead.id, stepId: step.id, status: 'FAILED',
      revisions: { create: { workspaceId: workspace.id, revision: 1, source: 'AI', usedClaimIds: [], executionIds: [] } } },
  });

  await page.goto(`${workspacePath}/campaigns/${campaign.id}`);
  await page.getByRole('button', { name: 'Prepare drafts', exact: true }).click();
  await expect(page.getByText('Campaign email sending off')).toBeVisible();
  await expect(page.getByText('Draft Generated', { exact: true })).toHaveCount(4, { timeout: 75_000 });
  await expect(page.getByText('BLOCKED: 2')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => db().personalizationBatch.findFirst({ where: { campaignId: campaign.id }, select: { status: true, done: true, failed: true } }), { timeout: 60_000 })
    .toEqual({ status: 'COMPLETED', done: 4, failed: 3 });
  await expect(page.getByText(/4 done · 3 failed/)).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: test.info().outputPath('draft-preparation.png'), fullPage: true });

  const drafts = await db().leadPersonalization.findMany({ where: { campaignId: campaign.id }, include: { lead: { include: { company: true } } } });
  expect(drafts.filter(row => row.body).map(row => row.lead.company?.name).sort()).toEqual(['Eventfield', 'Learnfield', 'Profilefield', 'Signalwork']);
  expect(drafts.every(row => row.approvedAt === null && row.lead.qualificationReview === null)).toBe(true);
  expect(drafts.find(row => row.lead.company?.name === 'Signalwork' && row.body)?.body).not.toContain('doubled');
  expect(drafts.find(row => row.lead.company?.name === 'Registryfield')?.body).toBeNull();
  expect(await db().researchClaim.count({ where: { report: { leadId: { in: drafts.map(row => row.leadId) } }, status: 'SUPPORTED' } })).toBe(0);
  expect(await db().outboundEmail.count({ where: { campaignId: campaign.id } })).toBe(0);
  expect(await db().sequenceEnrollment.count({ where: { campaignId: campaign.id } })).toBe(0);
  expect(drafts.find(row => row.leadId === brokenLead.id)).toMatchObject({ status: 'FAILED', body: null, error: expect.stringContaining('could not be saved after retries') });
  await expect(page.getByRole('button', { name: /Approve for sending/ })).toHaveCount(0);
  await page.getByRole('row').filter({ hasText: 'Ava' }).getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('dialog')).toContainText('Would a sample outline be useful?');
  const afterQueues = [QUEUES.prepare, QUEUES.send].map(name => new Queue(name, { connection: redis(), prefix: process.env.QUEUE_PREFIX }));
  try {
    expect(await Promise.all(afterQueues.map(queue => queue.getJobCounts()))).toEqual(beforeDelivery);
  } finally {
    await Promise.all(afterQueues.map(queue => queue.close()));
  }
});
