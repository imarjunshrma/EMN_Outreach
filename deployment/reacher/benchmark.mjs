import { readFile } from 'node:fs/promises';
import { createClient } from './client.mjs';

const file = process.argv[2];
if (!file) throw new Error('Pass a JSON manifest of owned or explicitly consenting test mailboxes');
const cases = JSON.parse(await readFile(file, 'utf8'));
const domains = new Set((process.env.REACHER_TEST_DOMAINS ?? '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean));
const categories = new Set(['valid', 'invalid', 'catch_all', 'microsoft_365', 'google_workspace', 'disposable', 'no_mx', 'temporary_failure', 'timeout']);
if (!Array.isArray(cases) || !cases.length || cases.length > 9 || cases.some(item =>
  item?.authorized !== true || !categories.has(item.category) || !/^[^\s@]+@[^\s@]+$/.test(item.email ?? '') ||
  !domains.has(item.email.split('@')[1].toLowerCase()))) throw new Error('Use up to nine authorized addresses on explicitly allowed test domains');
if (!process.env.RCH__HEADER_SECRET) throw new Error('Configure the authenticated isolated service before benchmarking');

const client = createClient({ url: process.env.REACHER_URL, secret: process.env.RCH__HEADER_SECRET });
const { version } = await client.health();
for (const item of cases) {
  const result = await client.verify(item.email);
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), version, category: item.category,
    email: item.email, expected: item.expected ?? null, outvexaBaseline: item.outvexaBaseline ?? null, ...result }));
  await new Promise(resolve => setTimeout(resolve, 1000));
}
