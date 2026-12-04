/**
 * Client for a self-hosted Reacher backend (https://github.com/reacherhq/check-if-email-exists, MIT licence),
 * run beside Outvexa and reached over an internal address such as http://127.0.0.1:8080.
 *
 * Reacher asks the recipient's mail server about the mailbox, like Outvexa's built-in SMTP probe, and also
 * checks catch-all itself with a random address. It needs outbound port 25 (or a SOCKS5 proxy configured in
 * Reacher) and a sending IP that is not on a blocklist, exactly like the built-in probe.
 *
 * Contract (v0.11.x): POST /v1/check_email with {to_email, from_email?, hello_name?}; header x-reacher-secret when
 * the backend has RCH__HEADER_SECRET; 429 when its throttle is reached. The body has is_reachable
 * (safe|risky|invalid|unknown), syntax, mx, misc {is_disposable, is_role_account} and smtp, which is either
 * {can_connect_smtp, has_full_inbox, is_catch_all, is_deliverable, is_disabled} or
 * {error: {type, message}, description?: 'IpBlacklisted' | 'NeedsRDNS'}.
 */
import type { SmtpClassification, SmtpResult } from './email-verification-smtp.js';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type ReacherEvidence = { isReachable: string; smtp: Json; misc: Json; verifMethod?: string };

export type ReacherConfig = { url: string; secret?: string; timeoutMs: number; fetchImpl?: typeof fetch };

type ReacherSmtpOk = { can_connect_smtp?: boolean; has_full_inbox?: boolean; is_catch_all?: boolean; is_deliverable?: boolean; is_disabled?: boolean };
type ReacherSmtpErr = { error?: { type?: string; message?: unknown }; description?: string };
export type ReacherResponse = {
  input?: string;
  is_reachable?: 'safe' | 'risky' | 'invalid' | 'unknown';
  syntax?: { is_valid_syntax?: boolean; suggestion?: string | null };
  mx?: { accepts_mail?: boolean; records?: string[] } | ReacherSmtpErr;
  misc?: { is_disposable?: boolean; is_role_account?: boolean; is_b2c?: boolean } | ReacherSmtpErr;
  smtp?: ReacherSmtpOk & ReacherSmtpErr;
  debug?: { smtp?: { verif_method?: { type?: string } }; duration?: { secs?: number; nanos?: number }; server_name?: string };
};

/** The service itself failed (not the mailbox): unreachable, wrong secret, throttled or a broken reply. Retry later. */
export class ReacherServiceError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterSeconds?: number) { super(message); this.name = 'ReacherServiceError'; }
}

export type ReacherVerdict = {
  /** The mailbox verdict, in Outvexa's terms. */
  status: 'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNKNOWN';
  smtp: SmtpResult;
  catchAll?: { status: 'SUSPECTED' | 'NOT_CATCH_ALL'; reason: string; controlClassification: string };
  /** A temporary answer worth retrying later (timeouts, refused connections, 4xx replies, proxy hiccups). */
  transient: boolean;
  disposable?: boolean;
  roleBased?: boolean;
  /** The useful part of Reacher's answer, kept as evidence. */
  evidence: ReacherEvidence;
};

export const REACHER_IP_BLOCKED = 'The recipient server refused the verification server itself because its IP address is on a blocklist. This says nothing about the mailbox. Route Reacher through a clean IP or a SOCKS5 proxy (RCH__PROXY__HOST).';
export const REACHER_NEEDS_RDNS = 'The recipient server requires reverse DNS (PTR) for the verification server\'s IP. Set a PTR record for the IP Reacher sends from, matching RCH__HELLO_NAME.';

const messageOf = (e?: { type?: string; message?: unknown }) => {
  const m = e?.message;
  return typeof m === 'string' ? m : m == null ? '' : JSON.stringify(m);
};

/** Turn Reacher's answer into Outvexa's mailbox evidence. Pure, so it is easy to test. */
export function interpretReacher(raw: ReacherResponse, durationMs: number): ReacherVerdict {
  const misc = raw.misc && !('error' in raw.misc) ? raw.misc as { is_disposable?: boolean; is_role_account?: boolean } : undefined;
  const smtp = raw.smtp ?? {};
  const evidence: ReacherEvidence = { isReachable: raw.is_reachable ?? 'unknown', smtp: (raw.smtp ?? null) as Json, misc: (raw.misc ?? null) as Json, ...(raw.debug?.smtp?.verif_method?.type ? { verifMethod: raw.debug.smtp.verif_method.type } : {}) };
  const base = { disposable: misc?.is_disposable, roleBased: misc?.is_role_account, evidence };
  const result = (classification: SmtpClassification, status: ReacherVerdict['status'], reason: string, extra: Partial<ReacherVerdict> = {}): ReacherVerdict => ({
    status, transient: false, ...base, ...extra, smtp: { classification, durationMs, reason: `Reacher: ${reason}`, ...(extra.smtp ?? {}) },
  });

  if (raw.syntax?.is_valid_syntax === false) return result('USER_UNKNOWN', 'INVALID', 'the address is not valid syntax');

  // Outvexa only calls Reacher after its own DNS lookup found mail servers. If Reacher finds none, its own DNS failed
  // (it then reports "invalid" for every address), so this must never become INVALID.
  const mx = raw.mx as { accepts_mail?: boolean; error?: unknown } | undefined;
  if (mx && (mx.error || mx.accepts_mail === false)) {
    return result('SMTP_UNAVAILABLE', 'UNKNOWN', 'Reacher could not look up the mail servers for this domain although Outvexa found them; check DNS inside the Reacher container', { transient: true });
  }

  if (smtp.error) {
    const type = smtp.error.type ?? 'Error';
    const msg = messageOf(smtp.error);
    const text = `${type}: ${msg}`.slice(0, 300);
    if (smtp.description === 'IpBlacklisted') return result('POLICY_REJECTION', 'UNKNOWN', REACHER_IP_BLOCKED, { smtp: { classification: 'POLICY_REJECTION', durationMs, response: msg.slice(0, 300), reason: REACHER_IP_BLOCKED } });
    if (smtp.description === 'NeedsRDNS') return result('POLICY_REJECTION', 'UNKNOWN', REACHER_NEEDS_RDNS, { smtp: { classification: 'POLICY_REJECTION', durationMs, response: msg.slice(0, 300), reason: REACHER_NEEDS_RDNS } });
    if (type === 'Timeout' || /timed? ?out/i.test(msg)) return result('CONNECTION_TIMEOUT', 'UNKNOWN', `the mail server did not answer in time (${text})`, { transient: true });
    if (/refused/i.test(msg)) return result('CONNECTION_REFUSED', 'UNKNOWN', `the mail server refused the connection (${text})`, { transient: true });
    if (/reset|broken pipe|unexpected eof|network is unreachable|no route to host/i.test(msg)) return result('CONNECTION_RESET', 'UNKNOWN', `the connection failed (${text})`, { transient: true });
    if (type === 'Socks5') return result('SMTP_UNAVAILABLE', 'UNKNOWN', `the SOCKS5 proxy failed (${text})`, { transient: true });
    if (/\b4\d\d\b|\btransient\b|try again|temporar/i.test(msg)) return result(/greylist/i.test(msg) ? 'GREYLISTED' : 'TEMPORARY_FAILURE', 'UNKNOWN', `temporary mail server answer (${text})`, { transient: true });
    return result('INCONCLUSIVE', 'UNKNOWN', `no mailbox answer (${text})`);
  }

  if (smtp.can_connect_smtp === false) return result('SMTP_UNAVAILABLE', 'UNKNOWN', 'could not connect to the mail server', { transient: true });
  if (smtp.is_catch_all) {
    return result('ACCEPTED_BUT_UNCONFIRMED', 'CATCH_ALL', 'the server accepts every address at this domain (catch-all), so the mailbox cannot be confirmed', {
      catchAll: { status: 'SUSPECTED', reason: 'Reacher found that this domain accepts a random address (catch-all)', controlClassification: 'ACCEPTED_BUT_UNCONFIRMED' },
    });
  }
  if (smtp.is_disabled) return result('USER_UNKNOWN', 'INVALID', 'the mailbox is disabled or blocked by the provider');
  if (smtp.has_full_inbox) return result('INCONCLUSIVE', 'UNKNOWN', 'the mailbox exists but its inbox is full, so mail would bounce for now');
  if (smtp.is_deliverable === true) {
    return result('ACCEPTED_BUT_UNCONFIRMED', 'VALID', 'the mail server confirmed this mailbox and rejected a random address at the same domain', {
      catchAll: { status: 'NOT_CATCH_ALL', reason: 'Reacher found that this domain rejects random addresses', controlClassification: 'USER_UNKNOWN' },
    });
  }
  if (smtp.is_deliverable === false) return result('USER_UNKNOWN', 'INVALID', 'the mail server says this mailbox does not exist');
  return result('INCONCLUSIVE', 'UNKNOWN', `no clear mailbox answer (is_reachable: ${raw.is_reachable ?? 'missing'})`);
}

const endpoint = (base: string, path: string) => new URL(path, base.endsWith('/') ? base : `${base}/`).toString();

/** Ask Reacher about one address. Throws ReacherServiceError when the service (not the mailbox) failed. */
export async function checkWithReacher(email: string, cfg: ReacherConfig, opts: { fromEmail?: string; helloName?: string } = {}): Promise<ReacherVerdict> {
  const started = Date.now();
  const doFetch = cfg.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(endpoint(cfg.url, 'v1/check_email'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: { 'content-type': 'application/json', ...(cfg.secret ? { 'x-reacher-secret': cfg.secret } : {}) },
      body: JSON.stringify({ to_email: email, ...(opts.fromEmail ? { from_email: opts.fromEmail } : {}), ...(opts.helloName ? { hello_name: opts.helloName } : {}) }),
    });
  } catch (e) {
    const err = e as Error;
    throw new ReacherServiceError(err.name === 'TimeoutError' ? `Reacher did not answer within ${Math.round(cfg.timeoutMs / 1000)}s` : `Cannot reach Reacher at ${cfg.url} (${err.message})`);
  }
  const text = await res.text();
  if (res.status === 429) {
    // Body looks like {"error":"Rate limit per minute exceeded, please wait 31.4s"}.
    const after = /wait\s+([\d.]+)\s*s/i.exec(text)?.[1] ?? res.headers.get('retry-after');
    throw new ReacherServiceError('Reacher is at its request limit (RCH__THROTTLE__*); retrying later', 429, after ? Math.ceil(Number(after)) : undefined);
  }
  if (res.status === 400 && /header/i.test(text)) throw new ReacherServiceError('Reacher refused the request: the x-reacher-secret does not match RCH__HEADER_SECRET', 400);
  if (res.status === 401 || res.status === 403) throw new ReacherServiceError('Reacher refused the request: check REACHER_SECRET', res.status);
  if (!res.ok) throw new ReacherServiceError(`Reacher returned HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`, res.status);
  let raw: ReacherResponse;
  try { raw = JSON.parse(text) as ReacherResponse; } catch { throw new ReacherServiceError('Reacher returned a reply that is not JSON'); }
  if (typeof raw.is_reachable !== 'string') throw new ReacherServiceError('Reacher returned an unexpected reply (no is_reachable)');
  return interpretReacher(raw, Date.now() - started);
}

/** Liveness and version, for the settings page and diagnostics. Never throws. */
export async function reacherStatus(cfg: ReacherConfig) {
  const started = Date.now();
  try {
    const res = await (cfg.fetchImpl ?? fetch)(endpoint(cfg.url, 'version'), { redirect: 'error', signal: AbortSignal.timeout(Math.min(cfg.timeoutMs, 5000)) });
    const body = (await res.text()).trim();
    if (!res.ok) return { reachable: false, error: `HTTP ${res.status}`, durationMs: Date.now() - started };
    let version = body;
    try { const j = JSON.parse(body) as { version?: string }; version = j.version ?? body; } catch { /* plain text */ }
    return { reachable: true, version: version.slice(0, 40), durationMs: Date.now() - started };
  } catch (e) {
    return { reachable: false, error: (e as Error).name === 'TimeoutError' ? 'no answer within 5s' : (e as Error).message.slice(0, 200), durationMs: Date.now() - started };
  }
}
