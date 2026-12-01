import { beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { db } from '../../backend/src/core/db.js';
import { domainSampleSheet, importDomains, parseSheetDate } from '../../backend/src/services/domain-import.js';
import { resetDb, installFakes, createUserSession } from '../helpers/harness.js';

const ACTOR = { type: 'SYSTEM' as const };
const csv = (text: string) => ({ originalname: 'domains.csv', buffer: Buffer.from(text) });
beforeEach(async () => { await resetDb(); installFakes(); });

describe('Domain sheet import', () => {
  it('adds new domains, updates existing ones and reports bad rows', async () => {
    const s = await createUserSession('domain-import@fixture.example');
    await db().domain.create({ data: { workspaceId: s.workspaceId, name: 'already.example' } });
    const result = await importDomains(s.workspaceId, csv([
      'Domain Name,Registrar,Expiry Date,Auto Renew',
      'https://www.Brand-One.example/,Hostinger,31/03/2027,Yes',
      'already.example,GoDaddy,,no',
      'brand-one.example,,,',
      'not a domain,,,',
      'brand-two.example,,2027-02-30,',
      'brand-three.example,,,maybe',
      'brand-four.example,,,',
    ].join('\n')), ACTOR);
    expect(result).toMatchObject({ total: 7, added: 2, existing: 1, skipped: 4, failed: 0 });
    expect(result.results.map((r) => [r.row, r.domain, r.status])).toEqual([
      [2, 'brand-one.example', 'added'], [3, 'already.example', 'existing'], [4, 'brand-one.example', 'skipped'],
      [5, 'not a domain', 'skipped'], [6, 'brand-two.example', 'skipped'], [7, 'brand-three.example', 'skipped'], [8, 'brand-four.example', 'added'],
    ]);
    const one = await db().domain.findFirstOrThrow({ where: { workspaceId: s.workspaceId, name: 'brand-one.example' } });
    expect(one).toMatchObject({ registrar: 'Hostinger', autoRenew: true });
    expect(one.expiresAt?.toISOString().slice(0, 10)).toBe('2027-03-31');
    expect(await db().domain.findFirstOrThrow({ where: { workspaceId: s.workspaceId, name: 'already.example' } })).toMatchObject({ registrar: 'GoDaddy', autoRenew: false });
    expect(await db().domain.count({ where: { workspaceId: s.workspaceId } })).toBe(3);
  });

  it('reads Excel, including real date cells, and the sample sheets', async () => {
    const s = await createUserSession('domain-xlsx@fixture.example');
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Domain', 'Expiry date'], ['excel.example', new Date(Date.UTC(2027, 5, 15))]]), 'Domains');
    const result = await importDomains(s.workspaceId, { originalname: 'd.xlsx', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer }, ACTOR);
    expect(result.added).toBe(1);
    expect((await db().domain.findFirstOrThrow({ where: { name: 'excel.example' } })).expiresAt?.toISOString().slice(0, 10)).toBe('2027-06-15');
    for (const format of ['xlsx', 'csv'] as const) {
      const sample = await domainSampleSheet(format);
      const r = await importDomains(s.workspaceId, { originalname: sample.filename, buffer: Buffer.from(sample.body) }, ACTOR);
      expect(r.results.map((x) => x.domain)).toEqual(['yourdomain.com', 'yourseconddomain.com']);
      expect(r.skipped + r.failed).toBe(0);
    }
  });

  it('rejects a sheet without a Domain column', async () => {
    const s = await createUserSession('domain-bad@fixture.example');
    await expect(importDomains(s.workspaceId, csv('Name\nx\n'), ACTOR)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('parses day-first and ISO dates and refuses impossible ones', () => {
    expect((parseSheetDate('05-01-2027') as Date).toISOString().slice(0, 10)).toBe('2027-01-05');
    expect((parseSheetDate('2027-01-05') as Date).toISOString().slice(0, 10)).toBe('2027-01-05');
    expect(parseSheetDate('31/02/2027')).toBe('invalid');
    expect(parseSheetDate('')).toBeNull();
  });
});
