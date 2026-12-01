/**
 * Connect many SMTP/IMAP mailboxes from one spreadsheet (CSV or Excel).
 *
 * Each row is connected exactly as the single "Connect SMTP/IMAP" form does it: SMTP and IMAP are tested
 * live, credentials are encrypted, and the mailbox's domain is registered. The file and its passwords are
 * never stored: rows live only in this process while the import runs; Redis keeps progress and results
 * (email address, outcome, error), never a password.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { redis } from '../core/redis.js';
import { logger } from '../core/logger.js';
import { audit, type Actor } from '../core/audit.js';
import { AppError, BadRequest, NotFound } from '../core/errors.js';
import { connectSmtp, updateAccount } from './accounts.js';
import { columnFinder, readTable, sampleFile, type SheetFormat } from './sheet-io.js';

export const MAILBOX_PRESETS = {
  hostinger: { label: 'Hostinger Email', smtpHost: 'smtp.hostinger.com', smtpPort: 465, smtpSecure: true, imapHost: 'imap.hostinger.com', imapPort: 993, imapSecure: true },
  custom: { label: 'Other provider (server columns in the sheet)', smtpHost: '', smtpPort: 465, smtpSecure: true, imapHost: '', imapPort: 993, imapSecure: true },
} as const;
export type MailboxPreset = keyof typeof MAILBOX_PRESETS;

export const TEMPLATE_HEADERS = ['Email', 'Password', 'Sender name', 'Daily limit', 'SMTP host', 'SMTP port', 'IMAP host', 'IMAP port'];
export const MAX_ROWS = 200;
const TTL_SECONDS = 24 * 3600;
const CONCURRENCY = 3;

const ALIASES: Record<string, string[]> = {
  email: ['email', 'email address', 'mailbox', 'address', 'username', 'user'],
  password: ['password', 'app password', 'pass', 'mailbox password'],
  name: ['sender name', 'display name', 'from name', 'name'],
  dailyLimit: ['daily limit', 'daily send limit', 'limit', 'per day'],
  smtpHost: ['smtp host', 'smtp server', 'outgoing server'],
  smtpPort: ['smtp port', 'outgoing port'],
  imapHost: ['imap host', 'imap server', 'incoming server'],
  imapPort: ['imap port', 'incoming port'],
};

export type ImportRow = { row: number; email: string; password: string; name: string | null; dailyLimit: number | null;
  smtpHost: string; smtpPort: number; imapHost: string; imapPort: number };
export type RowResult = { row: number; email: string; status: 'pending' | 'connected' | 'failed' | 'skipped'; message: string | null };

const norm = (s: unknown) => String(s ?? '').trim();

/** Parse and validate the sheet. Problems in a row are reported for that row; the file is rejected only when unusable. */
export async function parseMailboxSheet(file: { originalname: string; buffer: Buffer }, preset: MailboxPreset) {
  const [header, ...body] = await readTable(file, MAX_ROWS);
  if (!header || !body.length) throw BadRequest('VALIDATION_FAILED', 'The sheet needs a header row and at least one mailbox row.');
  if (body.length > MAX_ROWS) throw BadRequest('VALIDATION_FAILED', `Upload at most ${MAX_ROWS} mailboxes at a time.`);
  const at = columnFinder(header, ALIASES);
  if (at.email < 0 || at.password < 0) throw BadRequest('VALIDATION_FAILED', 'The sheet needs "Email" and "Password" columns. Download the template to see the format.');
  const p = MAILBOX_PRESETS[preset];
  const rows: ImportRow[] = [];
  const problems: RowResult[] = [];
  const seen = new Set<string>();
  body.forEach((cells, index) => {
    const row = index + 2;
    const get = (i: number) => (i >= 0 ? norm(cells[i]) : '');
    const email = get(at.email).toLowerCase();
    const fail = (message: string) => problems.push({ row, email: email || '(blank)', status: 'skipped', message });
    if (!z.email().safeParse(email).success) return fail('Not a valid email address.');
    if (seen.has(email)) return fail('This email appears more than once in the sheet.');
    seen.add(email);
    const password = get(at.password);
    if (!password) return fail('Password is empty.');
    const port = (raw: string, fallback: number) => { if (!raw) return fallback; const n = Number(raw); return Number.isInteger(n) && n > 0 && n < 65536 ? n : NaN; };
    const smtpHost = get(at.smtpHost) || p.smtpHost; const imapHost = get(at.imapHost) || p.imapHost;
    const smtpPort = port(get(at.smtpPort), p.smtpPort); const imapPort = port(get(at.imapPort), p.imapPort);
    if (!smtpHost || !imapHost) return fail('Add SMTP host and IMAP host columns, or choose Hostinger.');
    if (Number.isNaN(smtpPort) || Number.isNaN(imapPort)) return fail('SMTP and IMAP ports must be numbers.');
    const limitText = get(at.dailyLimit);
    const dailyLimit = limitText ? Number(limitText) : null;
    if (dailyLimit !== null && !(Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 2000)) return fail('Daily limit must be a whole number from 1 to 2000.');
    rows.push({ row, email, password, name: get(at.name).slice(0, 100) || null, dailyLimit, smtpHost, smtpPort, imapHost, imapPort });
  });
  return { rows, problems };
}

const jobKey = (workspaceId: string, id: string) => `mbimport:${workspaceId}:${id}`;

type Job = { id: string; status: 'running' | 'done'; total: number; connected: number; failed: number; skipped: number; startedAt: string; finishedAt: string | null; results: RowResult[] };

async function save(workspaceId: string, job: Job) {
  await redis().set(jobKey(workspaceId, job.id), JSON.stringify(job), 'EX', TTL_SECONDS);
}

/** Start the import; returns at once with a job id. Progress is read with `importStatus`. */
export async function startMailboxImport(workspaceId: string, file: { originalname: string; buffer: Buffer }, preset: MailboxPreset, actor: Actor) {
  const running = await redis().get(`mbimport-active:${workspaceId}`);
  if (running) throw new AppError('CONFLICT', 'A mailbox import is already running in this workspace. Wait for it to finish.', 409);
  const { rows, problems } = await parseMailboxSheet(file, preset);
  const id = randomUUID();
  const job: Job = { id, status: 'running', total: rows.length + problems.length, connected: 0, failed: 0, skipped: problems.length,
    startedAt: new Date().toISOString(), finishedAt: null,
    results: [...rows.map((r) => ({ row: r.row, email: r.email, status: 'pending' as const, message: null })), ...problems].sort((a, b) => a.row - b.row) };
  await save(workspaceId, job);
  await redis().set(`mbimport-active:${workspaceId}`, id, 'EX', 3600);
  await audit(workspaceId, actor, 'email_account.bulk_import_started', { type: 'workspace', id: workspaceId }, { rows: rows.length, skipped: problems.length, preset });
  void runImport(workspaceId, job, rows, actor).catch((error) => logger.error({ workspaceId, importId: id, err: (error as Error).message }, 'mailbox import stopped'));
  return job;
}

export async function runImport(workspaceId: string, job: Job, rows: ImportRow[], actor: Actor) {
  const queue = [...rows];
  const update = async (row: number, patch: Partial<RowResult>) => {
    const r = job.results.find((x) => x.row === row)!;
    Object.assign(r, patch);
    if (patch.status === 'connected') job.connected++;
    if (patch.status === 'failed') job.failed++;
    await save(workspaceId, job);
  };
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const r = next;
      try {
        const account = await connectSmtp(workspaceId, {
          emailAddress: r.email, displayName: r.name ?? undefined, password: r.password, username: r.email,
          smtpHost: r.smtpHost, smtpPort: r.smtpPort, smtpSecure: r.smtpPort === 465, imapHost: r.imapHost, imapPort: r.imapPort, imapSecure: r.imapPort === 993,
          sentFolder: 'Sent', appendToSent: true,
        }, actor);
        if (r.dailyLimit) await updateAccount(workspaceId, account.id, { dailySendLimit: r.dailyLimit }, actor);
        await update(r.row, { status: 'connected', message: r.dailyLimit ? `Connected · daily limit ${r.dailyLimit}` : 'Connected' });
      } catch (error) {
        await update(r.row, { status: 'failed', message: (error as Error).message.replace(/\[[a-z-]+\]\s*/gi, '').slice(0, 300) });
      }
    }
  };
  try { await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, worker)); }
  finally {
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    await save(workspaceId, job);
    await redis().del(`mbimport-active:${workspaceId}`);
    await audit(workspaceId, actor, 'email_account.bulk_import_finished', { type: 'workspace', id: workspaceId }, { connected: job.connected, failed: job.failed, skipped: job.skipped });
  }
  return job;
}

export async function importStatus(workspaceId: string, id: string) {
  const raw = await redis().get(jobKey(workspaceId, id));
  if (!raw) throw NotFound('Mailbox import');
  return JSON.parse(raw) as Job;
}

/** Sample sheet with the expected columns and example rows (Hostinger rows leave the server columns blank). */
export function sampleSheet(preset: MailboxPreset, format: SheetFormat) {
  const rows = preset === 'hostinger'
    ? [['hello@yourdomain.com', 'mailbox-password', 'Your Name', '40', '', '', '', ''],
      ['team@yourseconddomain.com', 'mailbox-password', 'Your Name', '40', '', '', '', '']]
    : [['hello@yourdomain.com', 'mailbox-password', 'Your Name', '40', 'smtp.yourprovider.com', '465', 'imap.yourprovider.com', '993']];
  return sampleFile('mailboxes-sample', 'Mailboxes', [TEMPLATE_HEADERS, ...rows], format);
}
