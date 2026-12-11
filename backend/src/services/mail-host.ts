import { adapters } from '../core/container.js';
import { lookup, normalizeHost } from '../../../integrations/src/research/dns.js';

// Identifies recipient domains whose mail is hosted by Microsoft. Microsoft 365 commonly accepts every recipient
// during an SMTP verification probe and rejects unknown mailboxes only after the message is sent (5.1.10, 5.4.1,
// 5.4.14 loops), so paid verifiers report those addresses as deliverable. Outlook.com/Hotmail behaves the same way.
// Campaign eligibility uses this to hold Microsoft-hosted recipients when the workspace policy is "block".

export type MailHostKind = 'microsoft365' | 'microsoft_consumer' | 'other' | 'none' | 'unknown';

const M365_MX = /(?:\.mail\.protection\.outlook\.com|\.mail\.protection\.partner\.outlook\.cn|\.protection\.office365\.us|\.mx\.microsoft)$/;
const CONSUMER_MX = /\.olc\.protection\.outlook\.com$/;
// Security gateways that often sit in front of Microsoft 365; the SPF record then reveals the real mailbox host.
const GATEWAY_MX = /(?:\.pphosted\.com|\.ppe-hosted\.com|\.mimecast\.com|\.mimecast-offshore\.com|\.barracudanetworks\.com|\.iphmx\.com|\.messagelabs\.com|\.trendmicro\.com|\.trendmicro\.eu|\.mailcontrol\.com|\.sophos\.com|\.hornetsecurity\.com|\.spamtitan\.com|\.antispamcloud\.com|\.cloud-sec-av\.com)$/;
const M365_SPF = /\binclude:spf\.protection\.outlook\.com\b/i;
const CONSUMER_DOMAINS = /^(?:hotmail|outlook|live|msn|windowslive|passport)\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;

/** Pure classification of MX hosts (and SPF records when the MX is a security gateway). */
export function classifyMailHost(domain: string, mxHosts: string[] | null, spf: string[] | null = null): MailHostKind {
  const d = normalizeHost(domain);
  if (CONSUMER_DOMAINS.test(d)) return 'microsoft_consumer';
  if (mxHosts === null) return 'unknown';
  const hosts = mxHosts.map(normalizeHost).filter(Boolean);
  if (!hosts.length) return 'none';
  if (hosts.some(h => CONSUMER_MX.test(h))) return 'microsoft_consumer';
  if (hosts.some(h => M365_MX.test(h))) return 'microsoft365';
  if (hosts.some(h => GATEWAY_MX.test(h)) && spf?.some(r => M365_SPF.test(r))) return 'microsoft365';
  return 'other';
}

const cache = new Map<string, { kind: MailHostKind; expires: number }>();
const FOUND_TTL_MS = 12 * 3_600_000;
const FAILED_TTL_MS = 15 * 60_000;
const LOOKUP_TIMEOUT_MS = 5_000;

export function resetMailHostCache() { cache.clear(); }

function withTimeout<T>(run: () => Promise<T>): () => Promise<T> {
  return () => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' })), LOOKUP_TIMEOUT_MS);
    run().then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

/** Looks up who hosts mail for a domain. Lookup failures return 'unknown' and are retried after a short delay. */
export async function resolveMailHost(domain: string, now = Date.now()): Promise<MailHostKind> {
  const d = normalizeHost(domain);
  if (!d) return 'unknown';
  const hit = cache.get(d);
  if (hit && hit.expires > now) return hit.kind;
  let kind: MailHostKind;
  if (CONSUMER_DOMAINS.test(d)) kind = 'microsoft_consumer';
  else {
    const dns = adapters().dns;
    const mx = await lookup(withTimeout(() => dns.resolveMx(d)));
    if (mx.kind === 'error') kind = 'unknown';
    else if (mx.kind === 'missing') kind = 'none';
    else {
      const hosts = mx.value.map(r => r.exchange);
      let spf: string[] | null = null;
      if (hosts.some(h => GATEWAY_MX.test(normalizeHost(h)))) {
        const txt = await lookup(withTimeout(() => dns.resolveTxt(d)));
        spf = txt.kind === 'found' ? txt.value.map(parts => parts.join('')).filter(r => /^v=spf1\b/i.test(r)) : [];
      }
      kind = classifyMailHost(d, hosts, spf);
    }
  }
  cache.set(d, { kind, expires: now + (kind === 'unknown' ? FAILED_TTL_MS : FOUND_TTL_MS) });
  if (cache.size > 20_000) cache.delete(cache.keys().next().value as string);
  return kind;
}

export const MICROSOFT_HOLD_REASONS = {
  microsoft365: 'Microsoft 365 mailbox cannot be verified before sending (blocked in email verification settings)',
  microsoft_consumer: 'Outlook/Hotmail mailbox cannot be verified before sending (blocked in email verification settings)',
  unknown: 'recipient mail host could not be checked; will retry',
} as const;
