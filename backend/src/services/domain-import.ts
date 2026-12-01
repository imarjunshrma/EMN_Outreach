/**
 * Add many sending domains from one spreadsheet (CSV or Excel).
 *
 * Each row is added exactly like "Add domain": the name is cleaned, the domain is created (or left as is when it
 * already exists) and a DNS check is queued. Registrar, expiry date and auto-renew are optional and feed the
 * renewal reminders. Nothing is read from or written to the DNS provider here.
 */
import { BadRequest } from '../core/errors.js';
import { audit, type Actor } from '../core/audit.js';
import { db } from '../core/db.js';
import { addDomain } from './ops.js';
import { columnFinder, readTable, sampleFile, type SheetFormat } from './sheet-io.js';

export const MAX_DOMAIN_ROWS = 500;
export const DOMAIN_TEMPLATE_HEADERS = ['Domain', 'Registrar', 'Expiry date', 'Auto renew'];

const ALIASES: Record<string, string[]> = {
  domain: ['domain', 'domain name', 'domains', 'website', 'url'],
  registrar: ['registrar', 'provider', 'bought from'],
  expiresAt: ['expiry date', 'expiry', 'expires', 'expires at', 'expiration date', 'renewal date'],
  autoRenew: ['auto renew', 'autorenew', 'auto renewal'],
};

export type DomainRowResult = { row: number; domain: string; status: 'added' | 'existing' | 'skipped' | 'failed'; message: string | null };

/** YYYY-MM-DD, or DD/MM/YYYY and DD-MM-YYYY (day first, as written in India and the UK). */
export function parseSheetDate(raw: string): Date | null | 'invalid' {
  if (!raw) return null;
  let y: number, m: number, d: number;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
  const dmy = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (dmy) [d, m, y] = [Number(dmy[1]), Number(dmy[2]), Number(dmy[3])];
  else return 'invalid';
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : 'invalid';
}

function parseYesNo(raw: string): boolean | null | 'invalid' {
  const v = raw.toLowerCase();
  if (!v) return null;
  if (['yes', 'y', 'true', 'on', '1'].includes(v)) return true;
  if (['no', 'n', 'false', 'off', '0'].includes(v)) return false;
  return 'invalid';
}

export const cleanDomain = (raw: string) => raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').replace(/\.$/, '');

export async function importDomains(workspaceId: string, file: { originalname: string; buffer: Buffer }, actor: Actor) {
  const [header, ...body] = await readTable(file, MAX_DOMAIN_ROWS);
  if (!header || !body.length) throw BadRequest('VALIDATION_FAILED', 'The sheet needs a header row and at least one domain row.');
  if (body.length > MAX_DOMAIN_ROWS) throw BadRequest('VALIDATION_FAILED', `Upload at most ${MAX_DOMAIN_ROWS} domains at a time.`);
  const at = columnFinder(header, ALIASES);
  if (at.domain < 0) throw BadRequest('VALIDATION_FAILED', 'The sheet needs a "Domain" column. Download the sample sheet to see the format.');

  const results: DomainRowResult[] = [];
  const seen = new Set<string>();
  for (const [index, cells] of body.entries()) {
    const row = index + 2;
    const get = (i: number) => (i >= 0 ? String(cells[i] ?? '').trim() : '');
    const domain = cleanDomain(get(at.domain));
    const skip = (message: string) => results.push({ row, domain: domain || '(blank)', status: 'skipped', message });
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) || domain.length > 253) { skip('Not a valid domain name.'); continue; }
    if (seen.has(domain)) { skip('This domain appears more than once in the sheet.'); continue; }
    seen.add(domain);
    const expiresAt = parseSheetDate(get(at.expiresAt));
    if (expiresAt === 'invalid') { skip('Expiry date must look like 2027-03-31 or 31/03/2027.'); continue; }
    const autoRenew = parseYesNo(get(at.autoRenew));
    if (autoRenew === 'invalid') { skip('Auto renew must be Yes or No.'); continue; }
    const registrar = get(at.registrar).slice(0, 100) || null;
    try {
      const existed = await db().domain.findUnique({ where: { workspaceId_name: { workspaceId, name: domain } }, select: { id: true } });
      const d = await addDomain(workspaceId, domain, undefined, actor);
      const renewal = { ...(registrar ? { registrar } : {}), ...(expiresAt ? { expiresAt, renewalNotifiedAt: null } : {}), ...(autoRenew !== null ? { autoRenew } : {}) };
      if (Object.keys(renewal).length) await db().domain.update({ where: { id: d.id }, data: renewal });
      results.push({ row, domain, status: existed ? 'existing' : 'added', message: existed ? 'Already added; details updated and DNS re-checked' : 'Added; DNS check queued' });
    } catch (error) {
      results.push({ row, domain, status: 'failed', message: (error as Error).message.slice(0, 300) });
    }
  }
  const count = (s: DomainRowResult['status']) => results.filter((r) => r.status === s).length;
  const summary = { total: results.length, added: count('added'), existing: count('existing'), skipped: count('skipped'), failed: count('failed') };
  await audit(workspaceId, actor, 'domain.bulk_import', { type: 'workspace', id: workspaceId }, summary);
  return { ...summary, results };
}

export function domainSampleSheet(format: SheetFormat) {
  return sampleFile('domains-sample', 'Domains', [DOMAIN_TEMPLATE_HEADERS,
    ['yourdomain.com', 'Hostinger', '2027-03-31', 'Yes'],
    ['yourseconddomain.com', '', '', '']], format);
}
