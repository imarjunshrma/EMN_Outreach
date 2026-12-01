import { randomUUID } from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { createCampaign, CampaignCreateSchema, previewForLead, prepareOutbound, sendOutbound, tick, setCampaignAccounts, submitCampaign, approveCampaign } from '../../backend/src/services/engine.js';
import { importSheet } from '../../backend/src/services/uploaded-email-sequences.js';
import { addLead, addMailbox, createUserSession, installFakes, MONDAY_10_UTC, resetDb } from '../helpers/harness.js';
import { EMAIL_SEQUENCE_COLUMNS, suggestEmailSequenceMapping } from '../../shared/src/uploaded-email-sequences.js';

const actor = { type: 'SYSTEM' as const };
const mapping = suggestEmailSequenceMapping([...EMAIL_SEQUENCE_COLUMNS]);
const sheet = (rows: string[][]) => ({ originalname: 'sequence.csv', buffer: Buffer.from(stringify([EMAIL_SEQUENCE_COLUMNS, ...rows])) });

beforeEach(resetDb);

it('rejects duplicate, unknown and mismatched recipients, and retains all versions', async () => {
  const workspace = await createUserSession('sheet-validation@example.test');
  const other = await createUserSession('other-sheet-validation@example.test');
  const lead = await addLead(workspace.workspaceId, 'lead@fixture.example');
  const duplicate = await addLead(workspace.workspaceId, 'duplicate@fixture.example');
  const foreign = await addLead(other.workspaceId, 'foreign@fixture.example');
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

it('delivers exactly the uploaded sequence in the fake adapter and ends before missing steps', async () => {
  const fakes = installFakes();
  const session = await createUserSession('sheet-send@example.test');
  const { workspaceId } = session;
  const lead = await addLead(workspaceId, 'eligible@fixture.example');
  const suppressed = await addLead(workspaceId, 'opted-out@fixture.example');
  await db().suppressionEntry.create({ data: { workspaceId, type: 'EMAIL', value: suppressed.email, reason: 'UNSUBSCRIBED' } });
  const mailbox = await addMailbox(workspaceId);
  const body = '  Our first email.\n\nThanks for reading.  ';
  const upload = await importSheet(workspaceId, sheet([
    [lead.id, lead.email, '  Initial subject  ', body, 'Follow-up subject', 'A short follow-up.'],
    [suppressed.id, suppressed.email, 'Opted out subject', 'Do not deliver.'],
  ]), mapping, actor);
  const campaign = await createCampaign(workspaceId, CampaignCreateSchema.parse({
    name: 'Uploaded delivery fixture', emailSequenceUploadId: upload.id,
    sendingWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' },
  }), actor);
  await setCampaignAccounts(workspaceId, campaign.id, [mailbox.id], actor);
  await submitCampaign(workspaceId, campaign.id, actor);
  await approveCampaign(workspaceId, campaign.id, actor);
  await db().campaign.update({ where: { id: campaign.id }, data: { status: 'RUNNING' } });
  await tick(MONDAY_10_UTC, campaign.id);
  const first = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id } });
  expect(first.toAddress).toBe(lead.email);
  await prepareOutbound(workspaceId, first.id);
  expect((await sendOutbound(workspaceId, first.id, MONDAY_10_UTC)).outcome).toBe('sent');
  expect(fakes.gmail.sent[0].subject).toBe('  Initial subject  ');
  expect(fakes.gmail.sent[0].text?.startsWith(body)).toBe(true);
  expect(fakes.gmail.sent[0].headers?.['List-Unsubscribe']).toBeTruthy();
  const enrollment = await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: first.enrollmentId } });
  const due = enrollment.nextActionAt!;
  await tick(due, campaign.id);
  const second = await db().outboundEmail.findFirstOrThrow({ where: { campaignId: campaign.id, id: { not: first.id } } });
  await prepareOutbound(workspaceId, second.id);
  expect((await sendOutbound(workspaceId, second.id, due)).outcome).toBe('sent');
  expect(fakes.gmail.sent[1].subject).toBe('Follow-up subject');
  expect(await db().sequenceEnrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).toMatchObject({ status: 'COMPLETED', currentStepOrder: 2, nextActionAt: null });
  expect(await db().sequenceEnrollment.count({ where: { campaignId: campaign.id } })).toBe(1);
  expect(await db().aiExecution.count({ where: { campaignId: campaign.id } })).toBe(0);
});

it('reuses an existing list with exactly the sheet recipients instead of creating a duplicate list', async () => {
  const { workspaceId } = await createUserSession('sheet-list-reuse@example.test');
  const a = await addLead(workspaceId, 'a@fixture.example');
  const b = await addLead(workspaceId, 'b@fixture.example');
  const c = await addLead(workspaceId, 'c@fixture.example');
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
