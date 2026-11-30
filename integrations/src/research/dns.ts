import { promises as dns } from 'node:dns';
import { createPublicKey } from 'node:crypto';

// DNS authentication checks (SPF, DKIM, DMARC, MX). These are technical configuration checks only; passing them does
// not guarantee inbox placement. Every lookup distinguishes "the record does not exist" from "the lookup failed", and
// DKIM is only reported valid after its public key has been decoded and checked.

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'UNKNOWN';

export interface DnsLike {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolveCname?(name: string): Promise<string[]>;
}

export type Lookup<T> = { kind: 'found'; value: T } | { kind: 'missing'; code: string } | { kind: 'error'; code: string };

// NXDOMAIN / no data of this type. Everything else (timeouts, SERVFAIL, refused, network) is a lookup failure.
const MISSING_CODES = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME', 'ENOTIMP_NODATA']);

export async function lookup<T>(run: () => Promise<T>): Promise<Lookup<T>> {
  try {
    return { kind: 'found', value: await run() };
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown };
    const code = typeof err?.code === 'string' ? err.code : String(err?.message ?? '').match(/\b(E[A-Z_]+|NXDOMAIN)\b/)?.[1] ?? 'EUNKNOWN';
    return MISSING_CODES.has(code) ? { kind: 'missing', code } : { kind: 'error', code };
  }
}

export const normalizeHost = (name: string) => name.trim().toLowerCase().replace(/\.+$/, '');
const joinTxt = (rows: string[][]) => rows.map(parts => parts.join(''));

// ---------------------------------------------------------------------------------------------------- DKIM

export type DkimKey = { ok: true; keyType: 'rsa' | 'ed25519'; bits: number; publicKey: string } | { ok: false; reason: string };

/** Parses a DKIM tag list (RFC 6376 §3.6.1). Values may contain '=' and folding whitespace. */
export function parseDkimTags(record: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return null;
    const name = trimmed.slice(0, eq).trim().toLowerCase();
    if (tags.has(name)) return null;
    tags.set(name, trimmed.slice(eq + 1).trim());
  }
  return tags;
}

export const looksLikeDkim = (record: string) => /(^|;)\s*(v\s*=\s*DKIM1|p\s*=)/i.test(record);

/** Normalizes an expected key given either as a bare base64 key or as a full DKIM record. */
export function normalizeDkimPublicKey(value: string): string {
  const v = value.replace(/^"|"$/g, '');
  const p = /(^|;)\s*p\s*=/i.test(v) ? parseDkimTags(v)?.get('p') ?? '' : v;
  return p.replace(/[\s"]/g, '');
}

export function validateDkimRecord(record: string): DkimKey {
  const tags = parseDkimTags(record);
  if (!tags) return { ok: false, reason: 'The DKIM record is not a valid tag list (expected tag=value pairs separated by ";").' };
  const version = tags.get('v');
  if (version !== undefined && version.toUpperCase() !== 'DKIM1') return { ok: false, reason: `Unsupported DKIM version "${version}" (expected v=DKIM1).` };
  if (!tags.has('p')) return { ok: false, reason: 'The DKIM record has no public key (p= tag).' };
  const publicKey = (tags.get('p') ?? '').replace(/\s/g, '');
  if (!publicKey) return { ok: false, reason: 'The DKIM key is revoked (p= is empty).' };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(publicKey) || publicKey.length % 4 === 1) return { ok: false, reason: 'The DKIM public key is not valid base64.' };
  const der = Buffer.from(publicKey, 'base64');
  const keyType = (tags.get('k') ?? 'rsa').toLowerCase();
  if (keyType === 'ed25519') {
    return der.length === 32 ? { ok: true, keyType: 'ed25519', bits: 256, publicKey } : { ok: false, reason: 'The Ed25519 DKIM key must be 32 bytes.' };
  }
  if (keyType !== 'rsa') return { ok: false, reason: `Unsupported DKIM key type "${keyType}".` };
  for (const type of ['spki', 'pkcs1'] as const) {
    try {
      const bits = createPublicKey({ key: der, format: 'der', type }).asymmetricKeyDetails?.modulusLength ?? 0;
      if (bits < 1024) return { ok: false, reason: `The RSA DKIM key is ${bits} bits; at least 1024 bits are required.` };
      return { ok: true, keyType: 'rsa', bits, publicKey };
    } catch { /* try the next encoding */ }
  }
  return { ok: false, reason: 'The DKIM public key could not be decoded as an RSA key (it may be truncated or corrupted).' };
}

export interface DkimRequirementSpec { hostname: string; recordType: 'TXT' | 'CNAME'; expectedValue: string | null }
export type DkimOutcome = 'VERIFIED' | 'MISSING' | 'INVALID_RECORD' | 'MISMATCH' | 'LOOKUP_FAILED';
export interface DkimCheck { outcome: DkimOutcome; observed: string | null; error: string | null; keyBits?: number }

async function verifyDkimKeyAt(name: string, expectedKey: string | null, resolver: DnsLike, via?: string): Promise<DkimCheck> {
  const res = await lookup(() => resolver.resolveTxt(name));
  const prefix = via ? `CNAME target ${name}` : name;
  if (res.kind === 'error') return { outcome: 'LOOKUP_FAILED', observed: via ?? null, error: `DNS lookup for ${prefix} failed (${res.code}).` };
  if (res.kind === 'missing') return { outcome: 'MISSING', observed: via ?? null, error: via ? `${prefix} has no DKIM key yet. Enable DKIM signing at the provider.` : `No TXT record at ${name}.` };
  const records = joinTxt(res.value);
  const dkim = records.filter(looksLikeDkim);
  if (!dkim.length) return { outcome: 'INVALID_RECORD', observed: records[0]?.slice(0, 500) ?? null, error: `The TXT record at ${prefix} is not a DKIM key.` };
  if (dkim.length > 1) return { outcome: 'INVALID_RECORD', observed: dkim.join(' | ').slice(0, 500), error: `${prefix} has ${dkim.length} DKIM records; exactly one is allowed.` };
  const key = validateDkimRecord(dkim[0]);
  const observed = via ? `${via} → ${dkim[0]}`.slice(0, 1000) : dkim[0].slice(0, 1000);
  if (!key.ok) return { outcome: 'INVALID_RECORD', observed, error: key.reason };
  if (expectedKey && normalizeDkimPublicKey(expectedKey) !== key.publicKey) {
    return { outcome: 'MISMATCH', observed, error: 'The published DKIM key differs from the key your provider expects. Copy the current value from the provider.', keyBits: key.bits };
  }
  return { outcome: 'VERIFIED', observed, error: null, keyBits: key.bits };
}

/** Verifies exactly one expected DKIM record: the named host, the expected type, and a usable (and matching) key. */
export async function verifyDkimRequirement(req: DkimRequirementSpec, resolver: DnsLike = dns): Promise<DkimCheck> {
  const host = normalizeHost(req.hostname);
  if (req.recordType === 'TXT') return verifyDkimKeyAt(host, req.expectedValue, resolver);
  if (!resolver.resolveCname) return { outcome: 'LOOKUP_FAILED', observed: null, error: 'This resolver cannot query CNAME records.' };
  const cname = await lookup(() => resolver.resolveCname!(host));
  if (cname.kind === 'error') return { outcome: 'LOOKUP_FAILED', observed: null, error: `DNS lookup for ${host} failed (${cname.code}).` };
  if (cname.kind === 'missing' || !cname.value.length) {
    const direct = await lookup(() => resolver.resolveTxt(host));
    if (direct.kind === 'found' && joinTxt(direct.value).some(looksLikeDkim)) {
      return { outcome: 'MISMATCH', observed: joinTxt(direct.value).find(looksLikeDkim)!.slice(0, 500), error: `${host} is published as a TXT record, but the provider expects a CNAME.` };
    }
    return { outcome: 'MISSING', observed: null, error: `No CNAME record at ${host}.` };
  }
  const target = normalizeHost(cname.value[0]);
  if (req.expectedValue && normalizeHost(req.expectedValue) !== target) {
    return { outcome: 'MISMATCH', observed: target, error: `${host} points to ${target}, but the provider expects ${normalizeHost(req.expectedValue)}.` };
  }
  return verifyDkimKeyAt(target, null, resolver, target);
}

// ---------------------------------------------------------------------------------------------------- SPF

const SPF_LOOKUP_LIMIT = 10; // RFC 7208 §4.6.4

export interface SpfResult {
  status: CheckStatus;
  record: string | null;
  lookupFailed: boolean;
  /** Mechanisms reachable from the domain's SPF record, including through nested include: records. */
  mechanisms: string[];
  issues: DomainIssue[];
}

export interface DomainIssue { code: string; severity: 'warning' | 'critical'; message: string }

const spfRecordsOf = (rows: string[][]) => joinTxt(rows).filter(t => /^v=spf1(\s|$)/i.test(t.trim()));

export async function checkSpf(domain: string, resolver: DnsLike = dns): Promise<SpfResult> {
  const issues: DomainIssue[] = [];
  const top = await lookup(() => resolver.resolveTxt(domain));
  if (top.kind === 'error') {
    return { status: 'UNKNOWN', record: null, lookupFailed: true, mechanisms: [], issues: [{ code: 'SPF_LOOKUP_FAILED', severity: 'warning', message: `SPF lookup for ${domain} failed (${top.code}); the previous result is kept.` }] };
  }
  const records = top.kind === 'found' ? spfRecordsOf(top.value) : [];
  if (!records.length) {
    issues.push({ code: 'SPF_MISSING', severity: 'critical', message: 'No SPF record. Add one that includes your sending provider.' });
    return { status: 'FAIL', record: null, lookupFailed: false, mechanisms: [], issues };
  }
  if (records.length > 1) {
    issues.push({ code: 'SPF_MULTIPLE', severity: 'critical', message: `${records.length} SPF records found; a domain may publish only one. Merge them into a single record.` });
    return { status: 'FAIL', record: records.join(' | '), lookupFailed: false, mechanisms: [], issues };
  }
  const record = records[0].trim();
  const mechanisms: string[] = [];
  const queue = [record];
  const visited = new Set([normalizeHost(domain)]);
  let lookups = 0;
  let nestedFailure = false;
  while (queue.length) {
    for (const term of queue.shift()!.split(/\s+/).slice(1)) {
      const t = term.toLowerCase();
      mechanisms.push(t.replace(/^\+/, ''));
      // include: adds another record's mechanisms; the redirect= modifier delegates the whole policy (RFC 7208 §6.1).
      const include = t.match(/^\+?include:(.+)$/)?.[1] ?? t.match(/^redirect=(.+)$/)?.[1];
      if (!include || visited.has(normalizeHost(include))) continue;
      visited.add(normalizeHost(include));
      if (++lookups > SPF_LOOKUP_LIMIT) { issues.push({ code: 'SPF_TOO_MANY_LOOKUPS', severity: 'critical', message: 'SPF needs more than 10 DNS lookups; receivers treat it as a permanent error.' }); break; }
      const nested = await lookup(() => resolver.resolveTxt(include));
      if (nested.kind === 'error') { nestedFailure = true; continue; }
      const nestedRecord = nested.kind === 'found' ? spfRecordsOf(nested.value)[0] : undefined;
      if (nestedRecord) queue.push(nestedRecord);
    }
  }
  const weak = /(^|\s)[+?]all(\s|$)/i.test(record);
  if (weak) issues.push({ code: 'SPF_WEAK', severity: 'warning', message: 'SPF ends with +all or ?all; use ~all or -all.' });
  const tooMany = issues.some(i => i.code === 'SPF_TOO_MANY_LOOKUPS');
  return { status: tooMany ? 'FAIL' : weak ? 'WARN' : 'PASS', record, lookupFailed: nestedFailure, mechanisms, issues };
}

/** Whether an SPF mechanism (e.g. include:_spf.google.com, ip4:1.2.3.4) is authorised by the domain's SPF tree. */
export const spfAuthorises = (spf: SpfResult, mechanism: string) => spf.mechanisms.includes(mechanism.trim().toLowerCase().replace(/^\+/, ''));

// ---------------------------------------------------------------------------------------------------- DMARC, MX

export interface DmarcResult { status: CheckStatus; record: string | null; policy: string | null; lookupFailed: boolean; issues: DomainIssue[] }

export async function checkDmarc(domain: string, resolver: DnsLike = dns): Promise<DmarcResult> {
  const res = await lookup(() => resolver.resolveTxt(`_dmarc.${domain}`));
  if (res.kind === 'error') return { status: 'UNKNOWN', record: null, policy: null, lookupFailed: true, issues: [{ code: 'DMARC_LOOKUP_FAILED', severity: 'warning', message: `DMARC lookup failed (${res.code}); the previous result is kept.` }] };
  const record = res.kind === 'found' ? joinTxt(res.value).find(t => t.trim().toLowerCase().startsWith('v=dmarc1')) ?? null : null;
  if (!record) return { status: 'FAIL', record: null, policy: null, lookupFailed: false, issues: [{ code: 'DMARC_MISSING', severity: 'critical', message: 'No DMARC record. Start with v=DMARC1; p=none; rua=mailto:dmarc@yourdomain and tighten later.' }] };
  const policy = record.match(/;\s*p\s*=\s*([a-z]+)/i)?.[1]?.toLowerCase() ?? null;
  if (policy === 'none') return { status: 'WARN', record, policy, lookupFailed: false, issues: [{ code: 'DMARC_P_NONE', severity: 'warning', message: 'DMARC policy is p=none (monitoring only). Consider quarantine/reject once aligned.' }] };
  return { status: 'PASS', record, policy, lookupFailed: false, issues: [] };
}

export interface MxResult { status: CheckStatus; records: Array<{ exchange: string; priority: number }>; lookupFailed: boolean; issues: DomainIssue[] }

export async function checkMx(domain: string, resolver: DnsLike = dns): Promise<MxResult> {
  const res = await lookup(() => resolver.resolveMx(domain));
  if (res.kind === 'error') return { status: 'UNKNOWN', records: [], lookupFailed: true, issues: [{ code: 'MX_LOOKUP_FAILED', severity: 'warning', message: `MX lookup failed (${res.code}).` }] };
  const records = res.kind === 'found' ? res.value : [];
  if (!records.length) return { status: 'FAIL', records, lookupFailed: false, issues: [{ code: 'MX_MISSING', severity: 'critical', message: 'No MX records; replies and bounces cannot be received.' }] };
  return { status: 'PASS', records, lookupFailed: false, issues: [] };
}

// ---------------------------------------------------------------------------------------------------- provider discovery

/** Records a provider reports for one domain. Public DNS data only. */
export interface DiscoveredDnsRecord {
  purpose: 'DKIM' | 'SPF_INCLUDE';
  recordType?: 'TXT' | 'CNAME';
  selector?: string;
  mechanism?: string;
  expectedValue?: string | null;
}

/**
 * A provider adapter that reads a domain's expected DNS records from the provider's own API. Register one per provider
 * only after its API has been reviewed; providers without an adapter use administrator-entered requirements.
 */
export interface DnsRequirementDiscovery {
  readonly provider: string;
  /** The adapter resolves its own workspace credential; a missing credential must throw, never return guesses. */
  discover(domain: string, ctx: { workspaceId: string }): Promise<{ version: string | null; records: DiscoveredDnsRecord[] }>;
}
