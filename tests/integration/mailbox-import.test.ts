import { beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { db } from '../../backend/src/core/db.js';
import { redis } from '../../backend/src/core/redis.js';
import { ProviderError } from '../../integrations/src/http.js';
import { importStatus, parseMailboxSheet, sampleSheet, startMailboxImport } from '../../backend/src/services/mailbox-import.js';
import { resetDb, installFakes, createUserSession } from '../helpers/harness.js';

const ACTOR = { type: 'SYSTEM' as const };
const csv = (text: string) => ({ originalname: 'mailboxes.csv', buffer: Buffer.from(text) });
let fakes: ReturnType<typeof installFakes>;

beforeEach(async () => {
  await resetDb();
  fakes = installFakes();
  for (const key of await redis().keys('mbimport*')) await redis().del(key);
});

async function finished(workspaceId: string, id: string) {
  for (let i = 0; i < 100; i++) {
    const job = await importStatus(workspaceId, id);
    if (job.status === 'done') return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('import did not finish');
}

describe('Mailbox sheet parsing', () => {
  it('fills in Hostinger servers, accepts common header names and reports bad rows', async () => {
    const { rows, problems } = await parseMailboxSheet(csv([
      'Email Address,App Password,From Name,Daily Limit',
      'Hello@Brand-One.example,secret-1,Arjun,40',
      'not-an-email,secret-2,,',
      'hello@brand-one.example,secret-3,,',
      'sales@brand-two.example,,,',
      'team@brand-three.example,secret-4,,9000',
    ].join('\n')), 'hostinger');
    expect(rows).toEqual([{ row: 2, email: 'hello@brand-one.example', password: 'secret-1', name: 'Arjun', dailyLimit: 40,
      smtpHost: 'smtp.hostinger.com', smtpPort: 465, imapHost: 'imap.hostinger.com', imapPort: 993 }]);
    expect(problems.map((p) => [p.row, p.message])).toEqual([
      [3, 'Not a valid email address.'],
      [4, 'This email appears more than once in the sheet.'],
      [5, 'Password is empty.'],
      [6, 'Daily limit must be a whole number from 1 to 2000.'],
    ]);
  });

  it('needs server columns for other providers and rejects sheets without Email and Password', async () => {
    const { problems } = await parseMailboxSheet(csv('Email,Password\nhi@x.example,pw\n'), 'custom');
    expect(problems[0].message).toMatch(/SMTP host and IMAP host/);
    await expect(parseMailboxSheet(csv('Name,Phone\nA,1\n'), 'hostinger')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('reads Excel files too', async () => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Email', 'Password', 'Daily limit'], ['ops@brand.example', 'pw', 25]]), 'Mailboxes');
    const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const { rows } = await parseMailboxSheet({ originalname: 'mailboxes.xlsx', buffer }, 'hostinger');
    expect(rows).toMatchObject([{ email: 'ops@brand.example', password: 'pw', dailyLimit: 25, smtpHost: 'smtp.hostinger.com' }]);
  });

  it('offers Excel and CSV sample sheets that the parser reads back', async () => {
    for (const format of ['xlsx', 'csv'] as const) {
      const sample = await sampleSheet('custom', format);
      const { rows } = await parseMailboxSheet({ originalname: sample.filename, buffer: Buffer.from(sample.body) }, 'custom');
      expect(rows[0]).toMatchObject({ email: 'hello@yourdomain.com', smtpHost: 'smtp.yourprovider.com', imapPort: 993, dailyLimit: 40 });
    }
    const hostinger = await sampleSheet('hostinger', 'xlsx');
    expect(hostinger.filename).toBe('mailboxes-sample.xlsx');
    const parsed = await parseMailboxSheet({ originalname: hostinger.filename, buffer: hostinger.body as Buffer }, 'hostinger');
    expect(parsed.rows.map((r) => r.smtpHost)).toEqual(['smtp.hostinger.com', 'smtp.hostinger.com']);
  });
});

describe('Mailbox sheet import', () => {
  it('connects each working mailbox, reports failures per row and never stores the password in results', async () => {
    const s = await createUserSession('bulk-import@fixture.example');
    const original = fakes.smtp.testConnection.bind(fakes.smtp);
    fakes.smtp.testConnection = async (auth) => {
      if (auth.email === 'wrong@brand-two.example') throw new ProviderError('smtp-imap', 'SMTP: authentication failed', 400, false);
      return original(auth);
    };
    const started = await startMailboxImport(s.workspaceId, csv([
      'Email,Password,Sender name,Daily limit',
      'hello@brand-one.example,pw-one,Arjun,35',
      'wrong@brand-two.example,pw-two,,',
      'bad-row,pw-three,,',
    ].join('\n')), 'hostinger', ACTOR);
    expect(started).toMatchObject({ status: 'running', total: 3, skipped: 1 });
    await expect(startMailboxImport(s.workspaceId, csv('Email,Password\na@b.example,pw\n'), 'hostinger', ACTOR)).rejects.toMatchObject({ code: 'CONFLICT' });

    const job = await finished(s.workspaceId, started.id);
    expect(job).toMatchObject({ connected: 1, failed: 1, skipped: 1 });
    expect(job.results.map((r) => [r.row, r.email, r.status])).toEqual([
      [2, 'hello@brand-one.example', 'connected'],
      [3, 'wrong@brand-two.example', 'failed'],
      [4, 'bad-row', 'skipped'],
    ]);
    expect(job.results[1].message).toBe('SMTP: authentication failed');
    const stored = await redis().get(`mbimport:${s.workspaceId}:${started.id}`);
    expect(stored).not.toContain('pw-one');
    expect(stored).not.toContain('pw-two');

    const account = await db().emailAccount.findFirstOrThrow({ where: { workspaceId: s.workspaceId, emailAddress: 'hello@brand-one.example' } });
    expect(account).toMatchObject({ provider: 'SMTP_IMAP', displayName: 'Arjun', dailySendLimit: 35 });
    expect(account.connectionConfig).toMatchObject({ smtpHost: 'smtp.hostinger.com', smtpPort: 465, smtpSecure: true, imapHost: 'imap.hostinger.com', imapPort: 993, appendToSent: true });
    expect(JSON.stringify(account.connectionConfig)).not.toContain('pw-one');
    expect(await db().emailAccount.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    expect(await db().domain.findFirst({ where: { workspaceId: s.workspaceId, name: 'brand-one.example' } })).not.toBeNull();
    // A second import may start once the first has finished.
    expect(await redis().get(`mbimport-active:${s.workspaceId}`)).toBeNull();
  });

  it('keeps imports separate between workspaces', async () => {
    const a = await createUserSession('bulk-a@fixture.example');
    const b = await createUserSession('bulk-b@fixture.example');
    const started = await startMailboxImport(a.workspaceId, csv('Email,Password\nhi@brand.example,pw\n'), 'hostinger', ACTOR);
    await expect(importStatus(b.workspaceId, started.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await finished(a.workspaceId, started.id);
  });
});
