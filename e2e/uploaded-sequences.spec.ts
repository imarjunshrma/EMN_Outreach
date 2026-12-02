import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { stringify } from 'csv-stringify/sync';
import { assertBrowserE2eSafety, E2E_STORAGE_ROOT } from '../backend/src/core/browser-e2e-safety.js';
import { db, disconnectDb } from '../backend/src/core/db.js';
import { writeWorkbook } from '../backend/src/services/knowledge-import-xlsx.js';
import { EMAIL_SEQUENCE_COLUMNS } from '../shared/src/uploaded-email-sequences.js';

test.afterAll(disconnectDb);

for (const format of ['csv', 'xlsx'] as const) {
  test(`imports a ${format} email sheet and previews four exact emails in Chrome`, async ({ page }) => {
    expect(assertBrowserE2eSafety()).toBe(true);
    const workspace = await db().workspace.findUniqueOrThrow({ where: { slug: 'elite-media-e2e' } });
    const email = `sheet-${randomUUID()}@fixture.example`;
    const lead = await db().lead.create({ data: { workspaceId: workspace.id, email, emailNormalized: email, firstName: 'Sheet Fixture', tags: [] } });
    const body = '  Hello Sheet Fixture,\n\nAn idea for your next episode.  ';
    const headers = [...EMAIL_SEQUENCE_COLUMNS];
    const rows = [
      headers.map(header => header === 'lead_id' ? 'Contact identifier' : header),
      [lead.id, email, '  A subject  ', body, 'Follow-up subject 1', 'First follow-up body.', 'Follow-up subject 2', 'Second follow-up body.', 'Follow-up subject 3', 'Third follow-up body.'],
      [randomUUID(), 'missing@fixture.example', 'Missing lead', 'This row should be excluded.'],
    ];
    const buffer = format === 'xlsx' ? await writeWorkbook([{ name: 'Emails', rows }]) : Buffer.from(stringify(rows));
    await page.goto('/login');
    await page.getByLabel('Email').fill('owner@elite-media.e2e.test');
    await page.getByLabel('Password', { exact: true }).fill(readFileSync(`${E2E_STORAGE_ROOT}/fixture-password`, 'utf8'));
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page).not.toHaveURL(/\/login$/, { timeout: 30_000 });

    await page.goto(`/w/${workspace.id}/campaigns`);
    await page.getByRole('button', { name: 'New campaign', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Campaign name').fill(`Uploaded sheet ${format} ${randomUUID().slice(0, 8)}`);
    await dialog.getByLabel('Campaign type').selectOption({ label: 'Uploaded Email Sheet' });
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    const sheets = page.getByRole('heading', { name: 'Email sheets', exact: true });
    await expect(sheets).toBeVisible();
    await page.getByLabel('Upload email sheet').setInputFiles({ name: `fixture.${format}`, mimeType: 'application/octet-stream', buffer });
    await page.getByLabel('Map lead_id').selectOption('0');
    await page.getByRole('button', { name: 'Import valid rows' }).click();
    await expect(page.getByRole('status').filter({ hasText: '2 rows' })).toContainText('2 rows · 1 matched with complete initial emails · 1 invalid');
    await expect(page.getByRole('status').filter({ hasText: '2 rows' })).toContainText('1 unknown IDs');
    await page.screenshot({ path: test.info().outputPath('import-results.png') });
    await page.getByRole('button', { name: 'Add sheet to campaign' }).click();
    await expect(page.getByText('1 recipient with uploaded emails')).toBeVisible();
    await page.getByText('Preview uploaded emails', { exact: true }).click();
    await page.getByLabel('Uploaded recipient').selectOption(lead.id);
    await expect(page.getByRole('heading', { name: 'Follow-up 3', exact: true })).toBeVisible();
    await expect(page.getByText('Third follow-up body.', { exact: true })).toBeVisible();
    const campaignId = page.url().split('/').at(-1)!;
    const campaign = await db().campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const stored = await db().uploadedEmailSequence.findFirstOrThrow({ where: { uploadId: campaign.emailSequenceUploadId!, leadId: lead.id } });
    expect(stored.messages).toMatchObject([{ subject: '  A subject  ', body }, { subject: 'Follow-up subject 1' }, { subject: 'Follow-up subject 2' }, { subject: 'Follow-up subject 3' }]);
    expect(await db().outboundEmail.count({ where: { campaignId } })).toBe(0);
    expect(await db().sequenceEnrollment.count({ where: { campaignId } })).toBe(0);
    expect(await db().aiExecution.count({ where: { campaignId } })).toBe(0);
    await page.screenshot({ path: test.info().outputPath('four-step-preview.png'), fullPage: true });
  });
}
