import { connect, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { Resolver as DefaultResolver, type Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { validateEmailSyntax } from './email-verification.js';

export type SmtpClassification = 'ACCEPTED_BUT_UNCONFIRMED' | 'USER_UNKNOWN' | 'TEMPORARY_FAILURE' | 'GREYLISTED' | 'POLICY_REJECTION' | 'SMTP_UNAVAILABLE' | 'CONNECTION_TIMEOUT' | 'CONNECTION_REFUSED' | 'CONNECTION_RESET' | 'AUTHENTICATION_REQUIRED' | 'INCONCLUSIVE';
export type SmtpResult = {
  classification: SmtpClassification; code?: number; enhancedCode?: string; response?: string; mx?: string; durationMs: number; reason?: string;
  /** Catch-all control recipient, checked in the same SMTP session right after an accepted target (when requested). */
  control?: SmtpResult;
  cached?: boolean;
};
export type MailboxEvidenceStatus = 'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNKNOWN';

/**
 * Only call an address VALID when its MX accepted RCPT TO and explicitly
 * rejected a randomized control address. A single SMTP acceptance is not
 * mailbox proof because many providers accept every recipient at the edge.
 */
export function classifyMailboxEvidence(target: SmtpResult, control?: SmtpResult): MailboxEvidenceStatus {
  if (target.classification === 'USER_UNKNOWN') return 'INVALID';
  if (target.classification !== 'ACCEPTED_BUT_UNCONFIRMED') return 'UNKNOWN';
  if (control?.classification === 'ACCEPTED_BUT_UNCONFIRMED') return 'CATCH_ALL';
  if (control?.classification === 'USER_UNKNOWN' && target.code !== 252) return 'VALID';
  return 'UNKNOWN';
}

export function classifySmtpReply(reply: string): Pick<SmtpResult, 'classification' | 'code' | 'enhancedCode' | 'response'> {
  const code = Number(reply.match(/^(\d{3})/)?.[1]);
  const enhancedCode = reply.match(/\b([245]\.\d{1,3}\.\d{1,3})\b/)?.[1];
  const response = reply.replace(/[\r\n\t]+/g, ' ').slice(0, 500);
  if ([250, 251, 252].includes(code)) return { classification: 'ACCEPTED_BUT_UNCONFIRMED', code, enhancedCode, response };
  if (code === 535 || code === 530) return { classification: 'AUTHENTICATION_REQUIRED', code, enhancedCode, response };
  if (code >= 400 && code < 500) return { classification: enhancedCode === '4.7.1' || /grey.?list|try again later/i.test(response) ? 'GREYLISTED' : 'TEMPORARY_FAILURE', code, enhancedCode, response };
  if (isUnknownRecipient(code, enhancedCode, response)) return { classification: 'USER_UNKNOWN', code, enhancedCode, response };
  if (code >= 500 && code < 600) return { classification: 'POLICY_REJECTION', code, enhancedCode, response };
  return { classification: 'INCONCLUSIVE', ...(Number.isFinite(code) ? { code } : {}), ...(enhancedCode ? { enhancedCode } : {}), response };
}

export const UNKNOWN_USER_TEXT = /user unknown|unknown user|no such (user|mailbox|recipient)|mailbox (was )?(not found|unavailable|does not exist)|recipient (not found|unknown|does not exist)|address (does not exist|not found|unknown)|does not exist|invalid (recipient|mailbox|address)|unknown (recipient|mailbox|address)|user not found|no mailbox here|not a valid mailbox|undeliverable address|account (has been )?(disabled|deactivated)|recipient address rejected: (user unknown|unknown user|undeliverable)/i;

/**
 * A recipient-level "this mailbox does not exist" answer. Covers RFC 3463 codes 5.1.1 (bad mailbox), 5.1.10
 * (Microsoft: recipient not found), 5.1.6 (moved), 5.2.1 (disabled), Microsoft 365 Directory-Based Edge Blocking
 * ("550 5.4.1 Recipient address rejected: Access denied") and the usual wording from Postfix, Exim and Exchange.
 * A bare "access denied" without 5.4.1 stays a policy rejection (it can mean the sender was blocked).
 */
function isUnknownRecipient(code: number, enhanced: string | undefined, text: string) {
  if (code < 500 || code >= 600) return false;
  if (enhanced && ['5.1.1', '5.1.10', '5.1.6', '5.2.1'].includes(enhanced)) return true;
  if (enhanced === '5.4.1' && /recipient address rejected/i.test(text)) return true;
  if (enhanced?.startsWith('5.7.')) return false; // security/policy class, even if worded like an unknown user
  return [550, 551, 553, 554].includes(code) && UNKNOWN_USER_TEXT.test(text);
}

function classifyNonRecipientReply(reply: string) {
  const result = classifySmtpReply(reply);
  return result.classification === 'USER_UNKNOWN' ? { ...result, classification: 'POLICY_REJECTION' as const } : result;
}

function ipv4Public(ip: string) {
  const n = ip.split('.').map(Number);
  if (n.length !== 4 || n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return false;
  const [a,b] = n;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 192 && b === 88 && n[2] === 99) || (a === 198 && (b === 18 || b === 19 || b === 51 && n[2] === 100)) || (a === 203 && b === 0 && n[2] === 113));
}

function ipv6Public(ip: string) {
  if (!ip.includes(':') || ip.startsWith('::ffff:')) return false;
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const zeros = 8 - left.length - right.length;
  if (zeros < 0) return false;
  const words = [...left, ...Array(zeros).fill('0'), ...right].map((x) => Number.parseInt(x || '0', 16));
  const [first, second] = words;
  // Only globally routed 2000::/3; exclude documentation, 6to4 and special 2001::/23 ranges.
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && first !== 0x3fff && !(first === 0x2001 && (second <= 0x1ff || second === 0x0db8));
}

export function isPublicMxAddress(ip: string) {
  const family = isIP(ip);
  return family === 4 ? ipv4Public(ip) : family === 6 ? ipv6Public(ip) : false;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' })), timeoutMs); })]);
  } finally { if (timer) clearTimeout(timer); }
}

type Reply = { code: number; text: string; lines?: string[] };
class SmtpConversation {
  private buffer = '';
  private replyLines: string[] = [];
  private replies: Array<{ reply: Reply; resolve: (r: Reply) => void; reject: (e: Error) => void }> = [];
  /** Replies that arrived before anyone asked for them (fast servers, multi-line bursts); never dropped. */
  private ready: Reply[] = [];
  private error: Error | null = null;
  private socket: Socket;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly onData = (chunk: Buffer) => {
    this.buffer += chunk.toString('utf8');
    if (this.buffer.length > 32_768) return this.socket.destroy(new Error('SMTP reply exceeds size limit'));
    this.drain();
  };

  constructor(host: string, port: number, private readonly timeoutMs: number, onConnect?: () => void) {
    this.socket = connect({ host, port });
    if (onConnect) this.socket.once('connect', onConnect);
    this.attach(this.socket);
    this.deadline = setTimeout(() => {
      this.socket.destroy(Object.assign(new Error('SMTP session exceeded its time limit'), { code: 'ETIMEDOUT' }));
    }, timeoutMs * 6);
    this.deadline.unref();
  }

  private attach(socket: Socket) {
    socket.setTimeout(this.timeoutMs);
    socket.on('data', this.onData);
    socket.on('timeout', () => socket.destroy(Object.assign(new Error('SMTP connection timed out'), { code: 'ETIMEDOUT' })));
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => { if (!this.closed) this.fail(Object.assign(new Error('SMTP connection closed'), { code: 'ECONNRESET' })); });
  }

  async startTls(servername: string) {
    const plain = this.socket;
    plain.off('data', this.onData);
    plain.setTimeout(0);
    this.buffer = '';
    this.ready.length = 0;
    this.replyLines.length = 0;
    const secure = connectTls({ socket: plain, servername, rejectUnauthorized: true });
    this.socket = secure;
    this.attach(secure);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => secure.destroy(Object.assign(new Error('STARTTLS negotiation timed out'), { code: 'ETIMEDOUT' })), this.timeoutMs);
      secure.once('error', reject);
      secure.once('close', () => reject(new Error('Connection closed during STARTTLS')));
      secure.once('secureConnect', resolve);
      secure.once('close', () => clearTimeout(timer));
      secure.once('secureConnect', () => clearTimeout(timer));
    });
  }

  private fail(e: Error) { this.error ??= e; const pending = this.replies.splice(0); for (const x of pending) x.reject(e); }
  private drain() {
    const lines = this.buffer.split(/\r?\n/); this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const match = line.match(/^(\d{3})([ -])(.*)$/); if (!match) continue;
      const code = Number(match[1]);
      if (match[2] === '-') {
        if (this.replyLines.length >= 64) {
          this.socket.destroy(new Error('SMTP reply has too many lines'));
          return;
        }
        this.replyLines.push(match[3]);
        continue;
      }
      const lines = [...this.replyLines, match[3]];
      this.replyLines.length = 0;
      const reply = { code, text: `${code} ${lines.join(' ')}`, lines };
      const pending = this.replies.shift(); if (pending) pending.resolve(reply); else if (this.ready.length < 10) this.ready.push(reply);
      else { this.socket.destroy(new Error('Too many unsolicited SMTP replies')); return; }
    }
  }
  async read(): Promise<Reply> {
    const queued = this.ready.shift();
    if (queued) return queued;
    if (this.error) throw this.error;
    return new Promise((resolve, reject) => this.replies.push({ reply: { code: 0, text: '' }, resolve, reject }));
  }
  write(command: string) { if (!this.socket.destroyed) this.socket.write(`${command}\r\n`); }
  end() { this.closed = true; clearTimeout(this.deadline); this.socket.end(); this.socket.destroy(); }
}

type ExchangeOptions = { mailFrom: string; timeoutMs: number; controlEmail?: string; heloName?: string; port?: number };

/** Name we greet with: the sender's own domain (servers that check HELO want a real hostname, not ".invalid"). */
function heloNameFor(mailFrom: string, override?: string) {
  const d = (override || mailFrom.split('@').at(-1) || '').trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? d : 'localhost';
}

function connectionFailure(e: unknown, mx: string, started: number): SmtpResult {
  const code = (e as NodeJS.ErrnoException).code;
  const classification: SmtpClassification = code === 'ETIMEDOUT' ? 'CONNECTION_TIMEOUT' : code === 'ECONNREFUSED' ? 'CONNECTION_REFUSED' : code === 'ECONNRESET' || code === 'EPIPE' ? 'CONNECTION_RESET' : 'SMTP_UNAVAILABLE';
  const what = code === 'ENETUNREACH' || code === 'EHOSTUNREACH' ? 'network unreachable (often IPv6 not available here)' : code === 'EADDRNOTAVAIL' ? 'no local address for this network' : code ?? (e as Error)?.message ?? 'unknown error';
  return { classification, mx, durationMs: Date.now() - started, reason: `${classification} at ${mx}: ${what}` };
}

/**
 * One SMTP session: greeting, EHLO (HELO fallback), MAIL FROM, RCPT TO target and — when the target was accepted and a
 * control address is given — RCPT TO a random control address in the SAME session. Doing both in one connection is
 * how catch-all detection is normally done: many providers throttle or drop a second connection from the same IP
 * seconds later, which used to leave the control check "unavailable". Never sends DATA.
 */
export async function smtpSession(host: string, mx: string, email: string, opts: ExchangeOptions): Promise<SmtpResult> {
  const started = Date.now();
  let smtp: SmtpConversation | undefined;
  try {
    smtp = new SmtpConversation(host, opts.port ?? 25, opts.timeoutMs);
    const greeting = await smtp.read();
    if (greeting.code !== 220) return { ...classifyNonRecipientReply(greeting.text), mx, durationMs: Date.now() - started, reason: `Greeting refused by ${mx}` };
    const helo = heloNameFor(opts.mailFrom, opts.heloName);
    smtp.write(`EHLO ${helo}`);
    let reply = await smtp.read();
    if ([500, 501, 502, 504].includes(reply.code)) { smtp.write(`HELO ${helo}`); reply = await smtp.read(); }
    if (reply.code !== 250) return { ...classifyNonRecipientReply(reply.text), mx, durationMs: Date.now() - started, reason: `HELO/EHLO refused by ${mx}` };
    if (reply.lines?.some((line) => /^STARTTLS(?:\s|$)/i.test(line))) {
      smtp.write('STARTTLS');
      const tlsReply = await smtp.read();
      if (tlsReply.code !== 220) return { ...classifyNonRecipientReply(tlsReply.text), mx, durationMs: Date.now() - started, reason: 'STARTTLS was refused' };
      try {
        await smtp.startTls(mx);
      } catch (error) {
        return { ...connectionFailure(error, mx, started), classification: 'INCONCLUSIVE', reason: `STARTTLS negotiation failed at ${mx}` };
      }
      smtp.write(`EHLO ${helo}`);
      reply = await smtp.read();
      if (reply.code !== 250) return { ...classifyNonRecipientReply(reply.text), mx, durationMs: Date.now() - started, reason: 'EHLO after STARTTLS was refused' };
    }
    smtp.write(`MAIL FROM:<${opts.mailFrom}>`);
    reply = await smtp.read();
    if (reply.code < 200 || reply.code >= 300) return { ...classifyNonRecipientReply(reply.text), mx, durationMs: Date.now() - started, reason: `Sender refused by ${mx}` };
    smtp.write(`RCPT TO:<${email}>`);
    reply = await smtp.read();
    const target: SmtpResult = { ...classifySmtpReply(reply.text), mx, durationMs: Date.now() - started };
    if (opts.controlEmail && target.classification === 'ACCEPTED_BUT_UNCONFIRMED') {
      const cStarted = Date.now();
      try {
        smtp.write(`RCPT TO:<${opts.controlEmail}>`);
        const c = await smtp.read();
        target.control = { ...classifySmtpReply(c.text), mx, durationMs: Date.now() - cStarted };
      } catch (e) {
        target.control = connectionFailure(e, mx, cStarted);
      }
    }
    return target;
  } catch (e) {
    return connectionFailure(e, mx, started);
  } finally {
    if (smtp) { try { smtp.write('QUIT'); await Promise.race([smtp.read().catch(() => undefined), new Promise((r) => setTimeout(r, 250))]); } catch { /* close below */ } smtp.end(); }
  }
}

const CONNECTION_LEVEL = ['SMTP_UNAVAILABLE', 'CONNECTION_REFUSED', 'CONNECTION_RESET', 'CONNECTION_TIMEOUT'];

/** Opt-in probe; only connects to publicly routable addresses returned for the recipient's MX records. Never sends DATA. */
export async function probeRecipientSmtp(input: { email: string; domain: string; mx: Array<{ exchange: string; priority: number; addresses: string[] }> }, options: { enabled: boolean; mailFrom?: string; timeoutMs?: number; resolver?: Pick<Resolver, 'resolveMx' | 'resolve4' | 'resolve6'>; controlEmail?: string; cachedCatchAllMx?: string; heloName?: string }): Promise<SmtpResult> {
  if (!options.enabled || !options.mailFrom) return { classification: 'SMTP_UNAVAILABLE', reason: 'SMTP verification is disabled or EMAIL_VERIFY_MAIL_FROM is not configured', durationMs: 0 };
  const recipient = validateEmailSyntax(input.email);
  const sender = validateEmailSyntax(options.mailFrom);
  const domain = domainToASCII(input.domain.trim().replace(/\.$/, '').toLowerCase());
  if (!recipient.valid || !sender.valid || recipient.domain !== domain) return { classification: 'INCONCLUSIVE', reason: 'SMTP envelope address or recipient domain failed validation', durationMs: 0 };
  if (!isAsciiLocalPart(recipient.normalizedEmail) || !isAsciiLocalPart(sender.normalizedEmail)) return { classification: 'INCONCLUSIVE', reason: 'SMTPUTF8 envelope addresses are not probed by this client', durationMs: 0 };
  let control: string | undefined;
  if (options.controlEmail) {
    const c = validateEmailSyntax(options.controlEmail);
    if (!c.valid || c.domain !== domain || !isAsciiLocalPart(c.normalizedEmail)) return { classification: 'INCONCLUSIVE', reason: 'Control address failed validation', durationMs: 0 };
    control = c.normalizedEmail;
  }
  const sorted = [...input.mx].sort((a,b) => a.priority-b.priority).slice(0, 10);
  // Try IPv4 first: many home and office networks cannot reach IPv6 mail servers.
  const candidates = sorted.flatMap((record) => [...record.addresses].sort((a, b) => isIP(a) - isIP(b)).slice(0, 2).map((address) => ({ record, address })));
  const failures: SmtpResult[] = [];
  let attempts = 0;
  for (const { record, address } of candidates) {
    if (!isPublicMxAddress(address)) continue;
    if (attempts++ >= 4) break;
    const cachedCatchAll = control && options.cachedCatchAllMx === record.exchange;
    const result = await smtpSession(address, record.exchange, recipient.normalizedEmail, {
      mailFrom: sender.normalizedEmail, timeoutMs: options.timeoutMs ?? 5000, controlEmail: cachedCatchAll ? undefined : control, heloName: options.heloName,
    });
    if (cachedCatchAll && result.classification === 'ACCEPTED_BUT_UNCONFIRMED') {
      result.control = { classification: 'ACCEPTED_BUT_UNCONFIRMED', mx: record.exchange, durationMs: 0, cached: true };
    }
    if (!CONNECTION_LEVEL.includes(result.classification)) return result;
    failures.push(result);
  }
  if (!failures.length) return { classification: 'SMTP_UNAVAILABLE', reason: 'No publicly routable MX address to connect to', durationMs: 0 };
  // Keep the real cause instead of a generic "unavailable": the most informative failure, with every host tried.
  const worst = failures.find((f) => f.classification === 'CONNECTION_TIMEOUT') ?? failures.find((f) => f.classification !== 'SMTP_UNAVAILABLE') ?? failures[0];
  return { ...worst, durationMs: failures.reduce((n, f) => n + f.durationMs, 0), reason: `Could not complete an SMTP session with any mail server: ${failures.map((f) => f.reason).join('; ')}${failures.some((f) => f.classification === 'CONNECTION_TIMEOUT') ? '. If every server times out, outbound port 25 is probably blocked on this network' : ''}` };
}

export async function diagnoseSmtpConnectivity(mailFrom: string | undefined, options: { enabled: boolean; timeoutMs?: number; resolver?: Pick<Resolver, 'resolveMx' | 'resolve4' | 'resolve6'> }) {
  if (!options.enabled || !mailFrom) return { status: 'DISABLED' as const, message: 'SMTP verification is disabled or no MAIL FROM address is configured' };
  const sender = validateEmailSyntax(mailFrom);
  if (!sender.valid) return { status: 'CONFIGURATION_ERROR' as const, message: 'MAIL FROM must be an email address' };
  const timeoutMs = options.timeoutMs ?? 5000;
  const resolver = options.resolver ?? new DefaultResolver({ timeout: timeoutMs, tries: 1 });
  const started = Date.now();
  const stages = { dns: false, tcp: false, greeting: false, ehlo: false, startTls: 'NOT_CHECKED' as 'NOT_CHECKED' | 'NOT_ADVERTISED' | 'VERIFIED' | 'FAILED' };
  try {
    const records = (await withTimeout(resolver.resolveMx(sender.domain), timeoutMs))
      .filter((record) => record.exchange && record.exchange !== '.').sort((a, b) => a.priority - b.priority).slice(0, 3);
    stages.dns = records.length > 0;
    for (const record of records) {
      const addresses = await Promise.allSettled([withTimeout(resolver.resolve4(record.exchange), timeoutMs), withTimeout(resolver.resolve6(record.exchange), timeoutMs)]);
      const ips = addresses.flatMap((result) => result.status === 'fulfilled' ? result.value : []).filter(isPublicMxAddress).slice(0, 2);
      for (const ip of ips) {
        const smtp = new SmtpConversation(ip, 25, timeoutMs, () => { stages.tcp = true; });
        try {
          const greeting = await smtp.read();
          if (greeting.code !== 220) continue;
          stages.greeting = true;
          const helo = heloNameFor(sender.normalizedEmail);
          smtp.write(`EHLO ${helo}`);
          const ehlo = await smtp.read();
          if (ehlo.code !== 250) continue;
          stages.ehlo = true;
          stages.startTls = 'NOT_ADVERTISED';
          if (ehlo.lines?.some((line) => /^STARTTLS(?:\s|$)/i.test(line))) {
            stages.startTls = 'FAILED';
            try {
              smtp.write('STARTTLS');
              if ((await smtp.read()).code === 220) {
                await smtp.startTls(record.exchange);
                smtp.write(`EHLO ${helo}`);
                if ((await smtp.read()).code === 250) stages.startTls = 'VERIFIED';
              }
            } catch { /* Report a failed TLS check separately from port connectivity. */ }
          }
          return {
            status: 'CONNECTED' as const, mx: record.exchange, responseCode: ehlo.code, stages,
            durationMs: Date.now() - started, message: 'Connected to the configured sender domain MX on port 25. No envelope commands or email were sent.',
          };
        } catch { /* Try the next public MX address. */ }
        finally { smtp.end(); }
      }
    }
    return { status: 'UNAVAILABLE' as const, stages, durationMs: Date.now() - started, message: 'The configured sender domain did not complete an SMTP handshake on port 25.' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { status: 'DNS_ERROR' as const, stages, durationMs: Date.now() - started, message: code === 'ETIMEOUT' ? 'MX lookup timed out' : 'Could not resolve the configured sender domain MX records' };
  }
}

/** True when the part before '@' is non-empty plain ASCII (SMTPUTF8 addresses are not probed). */
function isAsciiLocalPart(email: string) {
  const local = email.slice(0, email.lastIndexOf('@'));
  return local.length > 0 && [...local].every((c) => c.charCodeAt(0) < 0x80);
}
