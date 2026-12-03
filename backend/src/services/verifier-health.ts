import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { db, Prisma } from '../core/db.js';
import { config } from '../core/config.js';
import { redis } from '../core/redis.js';
import { enqueue, QUEUES } from '../core/queues.js';
import { audit, notifyWorkspace, WORKER_ACTOR } from '../core/audit.js';
import { readSettings } from './workspace.js';
import { verificationDictionaries } from './email-verification-datasets.js';
import { validateEmailSyntax } from '../../../integrations/src/email-verification.js';
import { diagnoseSmtpConnectivity, isPublicMxAddress } from '../../../integrations/src/email-verification-smtp.js';
import { checkSpf, checkDmarc, verifyDkimRequirement } from '../../../integrations/src/research/dns.js';

type State = 'HEALTHY' | 'WARNING' | 'FAILED' | 'UNKNOWN' | 'NOT_CONFIGURED';
type Check = { id: string; state: State; critical: boolean; message: string; evidence?: unknown };
const list = (input: string) => [...new Set(input.toLowerCase().split(/[\s,]+/).filter(Boolean))].slice(0, 8);
const domainName = (name: string) => validateEmailSyntax(`verify@${name}`).valid;
const missing = (code: string) => code === 'ENODATA' || code === 'ENOTFOUND';

export function overallVerifierHealth(checks: Check[]) {
  if (checks.some(check => check.critical && ['FAILED', 'NOT_CONFIGURED'].includes(check.state))) return 'UNHEALTHY';
  if (checks.some(check => check.critical && check.state === 'UNKNOWN')) return 'UNKNOWN';
  return checks.every(check => check.state === 'HEALTHY') ? 'HEALTHY' : 'DEGRADED';
}

async function lookup<T>(query: () => Promise<T>) {
  try { return { value: await query(), error: null }; }
  catch (error) { return { value: null, error: (error as NodeJS.ErrnoException).code ?? 'LOOKUP_FAILED' }; }
}

function sameIp(a: string, b: string) {
  const version = isIP(a);
  if (!version || version !== isIP(b)) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const addresses = new BlockList();
  addresses.addAddress(a, family);
  return addresses.check(b, family);
}

export function reverseIpLabel(ip: string) {
  if (isIP(ip) === 4) return ip.split('.').reverse().join('.');
  // URL normalizes compressed IPv6 and embedded IPv4 into hexadecimal groups.
  const normalized = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const [before, after] = normalized.split('::');
  const left = before ? before.split(':') : [];
  const right = after ? after.split(':') : [];
  const groups = after === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.map(group => group.padStart(4, '0')).join('').split('').reverse().join('.');
}

export function directSpfVerdict(record: string, ip: string) {
  for (const token of record.trim().toLowerCase().split(/\s+/).slice(1)) {
    const match = /^([+~?-]?)(all|ip[46]:[^\s]+)$/.exec(token);
    if (!match) return 'UNKNOWN'; // Includes, macros and redirects require full RFC evaluation.
    const [, qualifier, mechanism] = match;
    if (mechanism !== 'all') {
      const [address, mask] = mechanism.slice(4).split('/');
      const version = Number(mechanism[2]);
      if (isIP(address) !== version) return 'UNKNOWN';
      if (isIP(ip) !== version) continue;
      const family = version === 4 ? 'ipv4' : 'ipv6';
      const subnet = new BlockList();
      try { subnet.addSubnet(address, mask === undefined ? (version === 4 ? 32 : 128) : Number(mask), family); }
      catch { return 'UNKNOWN'; }
      if (!subnet.check(ip, family)) continue;
    }
    return qualifier === '' || qualifier === '+' ? 'AUTHORIZED' : qualifier === '?' ? 'UNKNOWN' : 'NOT_AUTHORIZED';
  }
  return 'UNKNOWN';
}

async function dnsbl(resolver: Resolver, ip: string, zone: string) {
  const name = `${reverseIpLabel(ip)}.${zone}`;
  const key = `verifier-dnsbl:${createHash('sha256').update(name).digest('hex')}`;
  const cached = await redis().get(key);
  if (cached) return JSON.parse(cached) as { state: State; message: string; queriedAt: string; response: unknown };
  const response = await lookup(() => resolver.resolve4(name, { ttl: true }));
  const listed = !!response.value?.some(row => /^127\.0\.0\.(?:[2-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/.test(row.address));
  const state: State = listed ? 'WARNING' : response.error && missing(response.error) ? 'HEALTHY' : 'UNKNOWN';
  const message = listed ? 'DNSBL returned a listing code' : state === 'HEALTHY' ? 'DNSBL returned no listing' : 'DNSBL result unavailable or returned an unrecognized code';
  const evidence = { state, message, queriedAt: new Date().toISOString(), response };
  await redis().set(key, JSON.stringify(evidence), 'EX', 3600);
  return evidence;
}

export async function runVerifierHealth(workspaceId: string, kind: 'full' | 'connectivity', jobId: string) {
  const previousJob = await db().verifierHealthRun.findUnique({ where: { jobId } });
  if (previousJob) return { id: previousJob.id };
  const env = config();
  const workspace = await db().workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = readSettings(workspace.settings);
  const sender = settings.verificationSmtpMailFrom || env.EMAIL_VERIFY_MAIL_FROM;
  const parsed = validateEmailSyntax(sender ?? '');
  const domain = parsed.domain;
  const resolver = new Resolver({ timeout: env.EMAIL_VERIFY_DNS_TIMEOUT_MS, tries: 1 });
  const checks: Check[] = [];
  const add = (id: string, state: State, message: string, evidence?: unknown, critical = false) => checks.push({ id, state, critical, message, evidence });
  const placeholder = !domain || /(?:^|\.)(?:localhost|example|test|invalid)$/.test(domain) || /(?:^|\.)example\.(?:com|net|org)$/.test(domain);
  const configuredDomain = settings.verifierHealthDomain.toLowerCase().replace(/\.$/, '');
  const identityOk = parsed.valid && !placeholder && (!configuredDomain || configuredDomain === domain);
  add('Sender identity', identityOk ? 'HEALTHY' : sender ? 'FAILED' : 'NOT_CONFIGURED',
    identityOk ? 'Configured sender matches the verifier domain' : 'Configure a real sender and matching verifier domain',
    { sender, domain, configuredDomain }, true);
  add('SMTP probing configuration', settings.verificationSmtpProbeEnabled && env.EMAIL_VERIFY_SMTP_ENABLED ? 'HEALTHY' : 'NOT_CONFIGURED',
    'Both the workspace and worker must enable SMTP probing', undefined, true);

  const smtp = identityOk ? await diagnoseSmtpConnectivity(sender, { enabled: true, timeoutMs: env.EMAIL_VERIFY_SMTP_TIMEOUT_MS, resolver }) : null;
  for (const [label, key] of [['Outbound TCP 25', 'tcp'], ['SMTP greeting', 'greeting'], ['EHLO', 'ehlo']] as const) {
    add(label, smtp?.stages?.[key] ? 'HEALTHY' : smtp?.status === 'UNAVAILABLE' ? 'FAILED' : 'UNKNOWN',
      smtp?.stages?.[key] ? 'Worker check passed' : 'Check the worker firewall, routing, hosting SMTP policy and configured MX', smtp, true);
  }
  add('STARTTLS and certificate', smtp?.stages?.startTls === 'VERIFIED' ? 'HEALTHY' : smtp?.stages?.startTls === 'FAILED' || smtp?.stages?.startTls === 'NOT_ADVERTISED' ? 'WARNING' : 'UNKNOWN',
    'Verified requires a successful certificate- and hostname-validated handshake', smtp?.stages?.startTls);
  const ips = list(env.VERIFIER_HEALTH_OUTBOUND_IPS).filter(isPublicMxAddress);
  if (kind === 'full' && identityOk) {
    const dictionaries = await verificationDictionaries(workspaceId);
    const disposable = !dictionaries.disposableExclusions?.has(domain) && (dictionaries.disposableDomains?.has(domain) || dictionaries.disposableInclusions?.has(domain));
    add('Disposable domain', disposable ? 'FAILED' : 'HEALTHY', disposable ? 'Use a controlled, non-disposable sender domain' : 'Domain is absent from the configured disposable dataset', { domain }, true);
    const mailbox = await db().emailAccount.findFirst({ where: { workspaceId, emailAddress: { equals: sender, mode: 'insensitive' }, status: 'CONNECTED', lastSyncedAt: { not: null } }, select: { lastSyncedAt: true, provider: true } });
    add('Mailbox control', mailbox ? 'HEALTHY' : 'UNKNOWN', mailbox ? 'A connected workspace mailbox has authenticated sync evidence' : 'Connect this exact mailbox and complete an authenticated sync', mailbox);

    const [mx, ipv4, ipv6, spf, dmarc] = await Promise.all([
      lookup(() => resolver.resolveMx(domain)), lookup(() => resolver.resolve4(domain, { ttl: true })),
      lookup(() => resolver.resolve6(domain, { ttl: true })), checkSpf(domain, resolver), checkDmarc(domain, resolver),
    ]);
    add('Sender domain MX', mx.value?.some(row => row.exchange && row.exchange !== '.') ? 'HEALTHY' : mx.error && !missing(mx.error) ? 'UNKNOWN' : 'FAILED', 'Publish a usable MX for the verifier sender domain', mx, true);
    add('Sender domain A/AAAA', ipv4.value?.length || ipv6.value?.length ? 'HEALTHY' : [ipv4.error, ipv6.error].some(error => error && !missing(error)) ? 'UNKNOWN' : 'WARNING', 'These records describe the domain and may differ from its MX', { ipv4, ipv6 });
    add('SPF', spf.status === 'PASS' ? 'HEALTHY' : spf.status === 'UNKNOWN' ? 'UNKNOWN' : 'WARNING', 'Review SPF syntax and the sender authorization policy', spf);
    add('DMARC', dmarc.status === 'PASS' ? 'HEALTHY' : dmarc.status === 'UNKNOWN' ? 'UNKNOWN' : 'WARNING', 'Publish and validate the sender domain DMARC policy', dmarc);

    const hostname = settings.verifierHealthHostname.toLowerCase().replace(/\.$/, '');
    const expected = list(settings.verifierHealthExpectedIps);
    if (hostname && domainName(hostname)) {
      const [a, aaaa] = await Promise.all([lookup(() => resolver.resolve4(hostname, { ttl: true })), lookup(() => resolver.resolve6(hostname, { ttl: true }))]);
      const observed = [...(a.value ?? []), ...(aaaa.value ?? [])].map(row => row.address);
      const matches = expected.length && expected.every(ip => observed.some(address => sameIp(ip, address))) && observed.every(ip => expected.some(address => sameIp(ip, address)));
      add('Verifier hostname', matches ? 'HEALTHY' : observed.length ? 'WARNING' : 'UNKNOWN', 'Compare every address with the configured host IPs. SMTP EHLO uses the sender domain.', { hostname, expected, a, aaaa, ehloIdentity: domain });
    } else add('Verifier hostname', hostname ? 'WARNING' : 'NOT_CONFIGURED', 'Configure the hostname and expected host IPs');
    if (!ips.length) add('Outbound IP', 'NOT_CONFIGURED', 'Set the public SMTP egress IPs confirmed by the hosting provider');
    const zones = list(settings.verifierHealthDnsblZones).filter(zone => list(env.VERIFIER_HEALTH_DNSBL_ZONES).includes(zone) && domainName(zone));
    if (!zones.length) add('DNSBL', 'NOT_CONFIGURED', 'Select deployment-approved IP DNSBL zones');
    for (const ip of ips) {
      const ptr = await lookup(() => resolver.reverse(ip));
      const forward = await Promise.all((ptr.value ?? []).slice(0, 8).map(async name => {
        const [a, aaaa] = await Promise.all([lookup(() => resolver.resolve4(name, { ttl: true })), lookup(() => resolver.resolve6(name, { ttl: true }))]);
        return { name, a, aaaa, confirmed: [...(a.value ?? []), ...(aaaa.value ?? [])].some(row => sameIp(row.address, ip)) };
      }));
      add(`PTR for ${ip}`, forward.some(row => row.confirmed) ? 'HEALTHY' : ptr.error && !missing(ptr.error) || forward.some(row => [row.a.error, row.aaaa.error].some(error => error && !missing(error))) ? 'UNKNOWN' : 'WARNING',
        'Configure reverse DNS at the hosting provider and point a PTR hostname back to this IP', { ip, ptr, forward });
      const authorization = spf.record && spf.status !== 'FAIL' ? directSpfVerdict(spf.record, ip) : 'UNKNOWN';
      add(`SPF authorization for ${ip}`, authorization === 'AUTHORIZED' ? 'HEALTHY' : authorization === 'NOT_AUTHORIZED' ? 'WARNING' : 'UNKNOWN',
        'Direct IP mechanisms are evaluated in order. Complex SPF policies require a full SPF evaluation.', { authorization });
      for (const zone of zones) {
        const evidence = await dnsbl(resolver, ip, zone);
        add(`DNSBL ${zone} for ${ip}`, evidence.state, evidence.message, evidence);
      }
    }
    const selectors = list(settings.verifierHealthDkimSelectors).filter(selector => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(selector));
    if (!selectors.length) add('DKIM selectors', 'NOT_CONFIGURED', 'Enter selectors used by your sending provider');
    for (const selector of selectors) {
      const evidence = await verifyDkimRequirement({ hostname: `${selector}._domainkey.${domain}`, expectedValue: null, recordType: 'TXT' }, resolver);
      const { observed: _publicKey, ...summary } = evidence;
      add(`DKIM ${selector}`, evidence.outcome === 'VERIFIED' ? 'HEALTHY' : evidence.outcome === 'LOOKUP_FAILED' ? 'UNKNOWN' : 'WARNING',
        'This checks published DNS evidence. SMTP probes do not sign or send messages.', summary);
    }
  }
  const status = overallVerifierHealth(checks);
  const last = await db().verifierHealthRun.findFirst({ where: { workspaceId, kind }, orderBy: { createdAt: 'desc' } });
  const fingerprint = createHash('sha256').update(JSON.stringify({
    ips, records: checks.filter(check => /^(PTR|Sender domain MX|SPF$)/.test(check.id)).map(check =>
      JSON.stringify(check.evidence, (key, value) => key === 'ttl' ? undefined : value)),
  })).digest('hex');
  const lastFingerprint = (last?.evidence as { fingerprint?: string } | undefined)?.fingerprint;
  const evidence = { environment: env.VERIFIER_HEALTH_ENVIRONMENT, executor: 'worker', resolver: resolver.getServers(),
    checkedAt: new Date().toISOString(), outboundIps: ips, outboundIpSource: 'operator-configured', checks, fingerprint,
    changed: !!lastFingerprint && lastFingerprint !== fingerprint };
  const row = await db().verifierHealthRun.create({ data: { workspaceId, kind, jobId, status, evidence: evidence as unknown as Prisma.InputJsonValue } });
  await audit(workspaceId, WORKER_ACTOR, 'verification.infrastructure_health', { type: 'verifier_health', id: row.id }, { kind, status, changed: evidence.changed });
  if (status === 'UNHEALTHY' && last?.status !== 'UNHEALTHY') {
    await notifyWorkspace(workspaceId, 'ADMIN', { type: 'verification.infrastructure_unhealthy', title: 'Verifier infrastructure needs attention', body: checks.filter(check => check.critical && check.state === 'FAILED').map(check => check.id).join(', ') || 'Check verifier configuration.', link: '/settings/email-verification' });
  }
  return { id: row.id };
}

export async function scheduleVerifierHealth(kind: 'full' | 'connectivity', scheduleId: string) {
  const rows = await db().workspace.findMany({ where: { settings: { path: ['verificationSmtpProbeEnabled'], equals: true } }, select: { id: true } });
  const slot = createHash('sha256').update(scheduleId).digest('hex').slice(0, 24);
  for (const row of rows) await enqueue(QUEUES.verify, 'verify.infrastructure', { workspaceId: row.id, kind }, { jobId: `infra-${kind}-${row.id}-${slot}` });
  return { queued: rows.length };
}
