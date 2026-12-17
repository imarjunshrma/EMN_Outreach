import { randomUUID } from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { appendCampaignSheet, createCampaign, CampaignCreateSchema, previewForLead, prepareOutbound, reviewOutbound, sendOutbound, tick, setCampaignAccounts, submitCampaign, approveCampaign } from '../../backend/src/services/engine.js';
import { campaignSheet, importSheet, listUploads } from '../../backend/src/services/uploaded-email-sequences.js';
import { addCampaignLead, addMailbox, createUserSession, installFakes, MONDAY_10_UTC, resetDb } from '../helpers/harness.js';
import { EMAIL_SEQUENCE_COLUMNS, suggestEmailSequenceMapping } from '../../shared/src/uploaded-email-sequences.js';

const actor = { type: 'SYSTEM' as const };
const mapping = suggestEmailSequenceMapping([...EMAIL_SEQUENCE_COLUMNS]);
const sheet = (rows: string[][]) => ({ originalname: 'sequence.csv', buffer: Buffer.from(stringify([EMAIL_SEQUENCE_COLUMNS, ...rows])) });

beforeEach(resetDb);

it('rejects duplicate, unknown and mismatched recipients, and retains all versions', async () => {
  const workspace = await createUserSession('sheet-validation@example.test');
  const other = await createUserSession('other-sheet-validation@example.test');
  const lead = await addCampaignLead(workspace.workspaceId, 'lead@fixture.example');
  const duplicate = await addCampaignLead(workspace.workspaceId, 'duplicate@fixture.example');
  const foreign = await addCampaignLead(other.workspaceId, 'foreign@fixture.example');
  const input = sheet([
    [lead.id, lead.email, 'First', 'The original body.\r\n\r\n  Signed  '],
    [duplicate.id, duplicate.email, 'Second', 'A duplicate body.'],
    [duplicate.id, duplicate.email.toUpperCase(), 'Third', 'Also a duplicate.'],
    [foreign.id, foreign.email, 'Fourth', 'A foreign lead.'],
    [randomUUID(), 'bad-address', '', ''],
  ]);
  const first = await importSheet(workspace.workspaceId, input, mapping, actor);
  expect(first.summary).toMatchObject({ total: 5, matched: 1, invalid: 4, unknown: 2, duplicates: 2, incompleteInitial: 1 });
  const mismatch = await importSheet(workspace.workspaceId, sheet([[lead.id, 'changed@fixture.example', 'Changed', 'Would go to the wrong recipient.']]), mapping, actor);
  expect(mismatch.summary).toMatchObject({ matched: 0, invalid: 1 });
  const second = await importSheet(workspace.workspaceId, sheet([[lead.id, lead.email, 'Replacement', 'A separate upload.']]), mapping, actor);
  expect(second.id).not.toBe(first.id);
  const campaign = await createCampaign(workspace.workspaceId, CampaignCreateSchema.parse({ name: 'First version', emailSequenceUploadId: first.id }), actor);
  await expect(previewForLead(workspace.workspaceId, campaign.id, lead.id, 1)).resolves.toMatchObject({ subject: 'First', body: 'The original body.\n\n  Signed  ' });
  await expect(previewForLead(other.workspaceId, campaign.id, lead.id, 1)).rejects.toMatchObject({ status: 404 });
  await expect(createCampaign(other.workspaceId, CampaignCreateSchema.parse({ name: 'Foreign selection', emailSequenceUploadId: first.id }), actor)).rejects.toMatchObject({ status: 404 });
});

it('creates an uploaded campaign before choosing sheets and appends overlapping sheets without replacing emails', async () => {
  const { workspaceId } = await createUserSession('multi-sheet@example.test');
  const leadA = await addCampaignLead(workspaceId, 'first@fixture.example');
  const leadB = await addCampaignLead(workspaceId, 'next@fixture.example');
  const leadC = await addCampaignLead(workspaceId, 'later@fixture.example');
  const campaign = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Multiple sheets', contentSource: 'uploaded' }), actor);
  await expect(campaignSheet(workspaceId, campaign.id, 1, 50)).resolves.toMatchObject({ total: 0 });
  await expect(submitCampaign(workspaceId, campaign.id, actor)).rejects.toMatchObject({
    details: { blocking: expect.arrayContaining(['Add at least one email sheet with valid recipients.']) },
  });

  const first = await importSheet(workspaceId, sheet([[leadA.id, leadA.email, 'First', 'Original email.']]), mapping, actor);
  const second = await importSheet(workspaceId, sheet([
    [leadA.id, leadA.email.toUpperCase(), 'Overlap', 'This email should be skipped.'],
    [leadB.id, leadB.email, 'Second', 'Another email.'],
  ]), mapping, actor);
  await expect(appendCampaignSheet(workspaceId, campaign.id, first.id, actor)).resolves.toEqual({ added: 1, duplicates: 0 });
  const mailbox = await addMailbox(workspaceId);
  await setCampaignAccounts(workspaceId, campaign.id, [mailbox.id], actor);
  await submitCampaign(workspaceId, campaign.id, actor);
  await approveCampaign(workspaceId, campaign.id, actor);
  const approved = await db().campaign.findUniqueOrThrow({ where: { id: campaign.id } });

  await expect(appendCampaignSheet(workspaceId, campaign.id, second.id, actor)).resolves.toEqual({ added: 1, duplicates: 1 });
  await expect(db().campaign.findUniqueOrThrow({ where: { id: campaign.id } })).resolves.toMatchObject({
    status: 'PENDING_APPROVAL', approvedContentHash: null,
  });
  expect(await db().uploadedEmailSequence.count({ where: { uploadId: approved.emailSequenceUploadId! } })).toBe(1);
  await expect(previewForLead(workspaceId, campaign.id, leadA.id, 1)).resolves.toMatchObject({ subject: 'First' });
  await expect(previewForLead(workspaceId, campaign.id, leadB.id, 1)).resolves.toMatchObject({ subject: 'Second' });

  const third = await importSheet(workspaceId, sheet([[leadC.id, leadC.email, 'Third', 'A later email.']]), mapping, actor);
  await db().campaign.update({ where: { id: campaign.id }, data: { status: 'RUNNING' } });
  await expect(appendCampaignSheet(workspaceId, campaign.id, third.id, actor)).rejects.toMatchObject({ code: 'CAMPAIGN_STATE' });
  await db().campaign.update({ where: { id: campaign.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
  const results = await Promise.all([third.id, third.id].map(id => appendCampaignSheet(workspaceId, campaign.id, id, actor)));
  expect(results.map(result => result.added).sort()).toEqual([0, 1]);
  await expect(db().campaign.findUniqueOrThrow({ where: { id: campaign.id } })).resolves.toMatchObject({
    status: 'PENDING_APPROVAL', completedAt: null,
  });
  await expect(campaignSheet(workspaceId, campaign.id, 1, 50)).resolves.toMatchObject({ total: 3 });
  expect(await db().campaignList.count({ where: { campaignId: campaign.id } })).toBe(1);
  expect((await listUploads(workspaceId)).map(upload => upload.id).sort()).toEqual([first.id, second.id, third.id].sort());
});

it('delivers exactly the uploaded sequence in the fake adapter and ends before missing steps', async () => {
  const fakes = installFakes();
  const session = await createUserSession('sheet-send@example.test');
  const { workspaceId } = session;
  const lead = await addCampaignLead(workspaceId, 'eligible@fixture.example');
  const suppressed = await addCampaignLead(workspaceId, 'opted-out@fixture.example');
  await db().suppressionEntry.create({ data: { workspaceId, type: 'EMAIL', value: suppressed.email, reason: 'UNSUBSCRIBED' } });
  const mailbox = await addMailbox(workspaceId);
  await db().emailAccount.update({ where: { id: mailbox.id }, data: { signatureText: 'Uploaded fixture signature' } });
  const body = '  Our first email.\n\nThanks for reading.  ';
  const upload = await importSheet(workspaceId, sheet([
    [lead.id, lead.email, '  Initial subject  ', body, 'Follow-up subject', 'A short follow-up.'],
    [suppressed.id, suppressed.email, 'Opted out subject', 'Do not deliver.'],
  ]), mapping, actor);
  const campaign = await createCampaign(workspaceId, CampaignCreateSchema.parse({
    name: 'Uploaded delivery fixture', emailSequenceUploadId: upload.id, reviewMode: 'ALL',
    sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59', spreadNewLeads: false },
  }), actor);
  await setCampaignAccounts(workspaceId, campaign.id, [mailbox.id], actor);
  await submitCampaign(workspaceId, campaign.id, actor);
  await approveCampaign(workspaceId, campaign.id, actor);
  await db().campaign.update({ where: { id: campaign.id }, data: { status: 'RUNNING' } });
  await tick(MONDAY_10_UTC, campaign.id);
  const first = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id } });
  expect(first.toAddress).toBe(lead.email);
  await prepareOutbound(workspaceId, first.id);
  await expect(reviewOutbound(workspaceId, first.id, { decision: 'approve', bodyText: 'Edited sheet body.' }, actor)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  await reviewOutbound(workspaceId, first.id, { decision: 'approve', bodyText: body }, actor);
  expect((await sendOutbound(workspaceId, first.id, MONDAY_10_UTC)).outcome).toBe('sent');
  expect(fakes.gmail.sent[0].subject).toBe('  Initial subject  ');
  expect(fakes.gmail.sent[0].text?.startsWith(body)).toBe(true);
  expect(fakes.gmail.sent[0].text?.match(/Uploaded fixture signature/g)).toHaveLength(1);
  expect(fakes.gmail.sent[0].text?.match(/unsubscribe here:/g)).toHaveLength(1);
  expect(fakes.gmail.sent[0].headers?.['List-Unsubscribe']).toBeTruthy();
  const enrollment = await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: first.enrollmentId } });
  const due = enrollment.nextActionAt!;
  await tick(due, campaign.id);
  const second = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id, id: { not: first.id } } });
  await prepareOutbound(workspaceId, second.id);
  await reviewOutbound(workspaceId, second.id, { decision: 'approve' }, actor);
  expect((await sendOutbound(workspaceId, second.id, due)).outcome).toBe('sent');
  expect(fakes.gmail.sent[1].subject).toBe('Follow-up subject');
  expect(await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).toMatchObject({ status: 'COMPLETED', currentStepOrder: 2, nextActionAt: null });
  expect(await db().sequenceEnrollment.count({ where: { campaignId: campaign.id } })).toBe(1);
  expect(await db().aiExecution.count({ where: { campaignId: campaign.id } })).toBe(0);
});

it('updates uploaded messages in place, verifies four steps through the existing GET, and prepares from updated JSON without sending', async () => {
  const session = await createUserSession('uploaded-copy-edit@example.test');
  const { workspaceId } = session;
  const lead = await addCampaignLead(workspaceId, 'copy-edit@fixture.example');
  const mailbox = await addMailbox(workspaceId);
  const originalSteps = Array.from({ length: 4 }, (_, i) => [`Original subject ${i + 1}`, `Original body ${i + 1}.`]);
  const upload = await importSheet(workspaceId, sheet([[lead.id, lead.email, ...originalSteps.flat()]]), mapping, actor);
  const campaign = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Draft copy edit', emailSequenceUploadId: upload.id, reviewMode: 'ALL' }), actor);
  const stored = await db().uploadedEmailSequence.findUniqueOrThrow({ where: { uploadId_leadId: { uploadId: upload.id, leadId: lead.id } } });
  const withExtra = [...stored.messages as Array<Record<string, unknown>>];
  withExtra[0] = { ...withExtra[0], sourceNote: 'preserve this property' };
  await db().uploadedEmailSequence.update({ where: { uploadId_leadId: { uploadId: upload.id, leadId: lead.id } }, data: { messages: withExtra as never } });

  const endpoint = `/api/v1/w/${workspaceId}/campaigns/${campaign.id}/uploaded-sequences`;
  const patch = (path: string, body: object) => session.agent.patch(path).set('x-csrf-token', session.csrf).send(body);
  const single = await patch(`${endpoint}/message`, { uploadId: upload.id, leadId: lead.id, step: 2, subject: 'Single updated subject', body: 'Single updated body.' });
  expect(single.status).toBe(200);
  expect(single.body).toMatchObject({ requested: 1, updated: 1, campaignStatus: 'DRAFT' });
  const bulkCopy = Array.from({ length: 4 }, (_, index) => ({ leadId: lead.id, step: index + 1, subject: `Optimized subject ${index + 1}`, body: `Optimized body ${index + 1}.` }));
  const bulk = await patch(`${endpoint}/bulk`, { uploadId: upload.id, updates: bulkCopy });
  expect(bulk.status).toBe(200);
  expect(bulk.body).toMatchObject({ requested: 4, updated: 4, campaignStatus: 'DRAFT' });

  const wrongUpload = await patch(`${endpoint}/bulk`, { uploadId: randomUUID(), updates: [bulkCopy[0]] });
  const wrongCampaign = await patch(`/api/v1/w/${workspaceId}/campaigns/${randomUUID()}/uploaded-sequences/message`, { uploadId: upload.id, ...bulkCopy[0] });
  const wrongLead = await patch(`${endpoint}/message`, { uploadId: upload.id, ...bulkCopy[0], leadId: randomUUID() });
  const wrongStep = await patch(`${endpoint}/message`, { uploadId: upload.id, ...bulkCopy[0], step: 5 });
  expect([wrongUpload.status, wrongCampaign.status, wrongLead.status, wrongStep.status]).toEqual([404, 404, 404, 400]);
  const partialInvalidBatch = await patch(`${endpoint}/bulk`, { uploadId: upload.id, updates: [
    { ...bulkCopy[0], subject: 'Must roll back', body: 'Must roll back.' },
    { ...bulkCopy[1], leadId: randomUUID() },
  ] });
  expect(partialInvalidBatch.status).toBe(404);

  const get = await session.agent.get(`${endpoint}?page=1&pageSize=20&leadId=${lead.id}`);
  expect(get.status).toBe(200);
  expect(get.body.items[0].messages).toMatchObject(bulkCopy.map(({ subject, body }) => ({ subject, body })));
  expect(get.body.items[0].messages[0].sourceNote).toBe('preserve this property');
  await expect(previewForLead(workspaceId, campaign.id, lead.id, 1)).resolves.toMatchObject({ subject: 'Optimized subject 1', body: 'Optimized body 1.' });
  await expect(previewForLead(workspaceId, campaign.id, lead.id, 4)).resolves.toMatchObject({ subject: 'Optimized subject 4', body: 'Optimized body 4.' });

  const campaignWithSequence = await db().campaign.findUniqueOrThrow({ where: { id: campaign.id }, include: { sequence: true } });
  const step = await db().sequenceStep.findFirstOrThrow({ where: { sequenceId: campaignWithSequence.sequence!.id }, orderBy: { order: 'asc' }, include: { variants: true } });
  const enrollment = await db().sequenceEnrollment.create({ data: { workspaceId, campaignId: campaign.id, leadId: lead.id, emailAccountId: mailbox.id, status: 'ACTIVE', variantSeed: 1 } });
  const outboundId = randomUUID();
  await db().outboundEmail.create({ data: { id: outboundId, workspaceId, campaignId: campaign.id, enrollmentId: enrollment.id, emailAccountId: mailbox.id, stepId: step.id, variantId: step.variants[0].id,
    idempotencyKey: randomUUID(), internetMessageId: `<${randomUUID()}@fixture.example>`, toAddress: lead.email, scheduledFor: MONDAY_10_UTC } });
  await expect(prepareOutbound(workspaceId, outboundId)).resolves.toMatchObject({ status: 'AWAITING_APPROVAL' });
  const prepared = await db().outboundEmail.findUniqueOrThrow({ where: { id: outboundId } });
  expect(prepared.status).toBe('AWAITING_APPROVAL');
  expect(prepared.subject).toBe('Optimized subject 1');
  expect(prepared.bodyText).toContain('Optimized body 1.');
  expect(await db().campaign.findUniqueOrThrow({ where: { id: campaign.id } })).toMatchObject({ status: 'DRAFT', emailSequenceUploadId: upload.id });
  expect(await db().outboundEmail.count({ where: { campaignId: campaign.id, status: 'SENT' } })).toBe(0);
});

it('reuses an existing list with exactly the sheet recipients instead of creating a duplicate list', async () => {
  const { workspaceId } = await createUserSession('sheet-list-reuse@example.test');
  const a = await addCampaignLead(workspaceId, 'a@fixture.example');
  const b = await addCampaignLead(workspaceId, 'b@fixture.example');
  const c = await addCampaignLead(workspaceId, 'c@fixture.example');
  const own = await db().leadList.create({ data: { workspaceId, name: 'My uploaded leads' } });
  await db().leadListMember.createMany({ data: [a, b].map((l) => ({ workspaceId, listId: own.id, leadId: l.id })) });
  // A larger list that merely contains the recipients must not be reused.
  const bigger = await db().leadList.create({ data: { workspaceId, name: 'Everyone' } });
  await db().leadListMember.createMany({ data: [a, b, c].map((l) => ({ workspaceId, listId: bigger.id, leadId: l.id })) });
  const upload = await importSheet(workspaceId, sheet([[a.id, a.email, 'Hi A', 'Body A'], [b.id, b.email, 'Hi B', 'Body B']]), mapping, actor);
  const listsBefore = await db().leadList.count({ where: { workspaceId } });
  const first = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Sheet one', emailSequenceUploadId: upload.id }), actor);
  const second = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Sheet two', emailSequenceUploadId: upload.id }), actor);
  expect(await db().leadList.count({ where: { workspaceId } })).toBe(listsBefore);
  for (const campaign of [first, second]) {
    expect((await db().campaignList.findMany({ where: { campaignId: campaign.id } })).map((l) => l.listId)).toEqual([own.id]);
  }
  // With no exact match, one new list is created and later campaigns from the same sheet reuse it.
  const onlyC = await importSheet(workspaceId, sheet([[c.id, c.email, 'Hi C', 'Body C']]), mapping, actor);
  const third = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Sheet three', emailSequenceUploadId: onlyC.id }), actor);
  const fourth = await createCampaign(workspaceId, CampaignCreateSchema.parse({ name: 'Sheet four', emailSequenceUploadId: onlyC.id }), actor);
  expect(await db().leadList.count({ where: { workspaceId } })).toBe(listsBefore + 1);
  const [l3, l4] = await Promise.all([third, fourth].map((x) => db().campaignList.findFirstOrThrow({ where: { campaignId: x.id } })));
  expect(l3.listId).toBe(l4.listId);
});
