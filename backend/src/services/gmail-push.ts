import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';
import { z } from 'zod';
import { config } from '../core/config.js';
import { AppError } from '../core/errors.js';
import { db } from '../core/db.js';
import { sha256 } from '../core/crypto.js';
import { enqueue, QUEUES } from '../core/queues.js';

type GoogleKey = JsonWebKey & { kid: string; alg?: string };
let keyCache: { expires: number; keys: Promise<GoogleKey[]> } | undefined;

async function googleKeys() {
  if (keyCache && keyCache.expires > Date.now()) return keyCache.keys;
  const keys = (async () => {
    const response = await fetch('https://www.googleapis.com/oauth2/v3/certs', { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw new Error('Google signing keys are unavailable');
    return (await response.json() as { keys: GoogleKey[] }).keys;
  })();
  keyCache = { expires: Date.now() + 300_000, keys };
  void keys.catch(() => { if (keyCache?.keys === keys) keyCache = undefined; });
  return keys;
}

export async function verifyGmailPushToken(authorization: string, audience: string, sender: string, keys = googleKeys) {
  const token = authorization.match(/^Bearer ([A-Za-z0-9._-]{1,8192})$/)?.[1];
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !part)) return false;
  const [header, payload, signature] = parts;
  let claims: Record<string, unknown>;
  let kid: string;
  try {
    const parsed = JSON.parse(Buffer.from(header, 'base64url').toString());
    if (parsed?.alg !== 'RS256' || typeof parsed?.kid !== 'string') return false;
    kid = parsed.kid;
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!claims || typeof claims !== 'object') return false;
  } catch { return false; }
  const now = Math.floor(Date.now() / 1000);
  if (!(claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com')
    || claims.aud !== audience || claims.email !== sender || claims.email_verified !== true
    || typeof claims.exp !== 'number' || claims.exp <= now || typeof claims.iat !== 'number'
    || claims.iat > now + 60 || claims.iat < now - 3700 || claims.exp - claims.iat > 3700) return false;
  const key = (await keys()).find(item => item.kid === kid && item.kty === 'RSA' && (!item.alg || item.alg === 'RS256'));
  if (!key) return false;
  return verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'));
}

const Envelope = z.object({ subscription: z.string().max(250), message: z.object({ messageId: z.string().min(1).max(100), data: z.string().min(1).max(8192) }) });
const Change = z.object({ emailAddress: z.email().max(254), historyId: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]) });

export async function handleGmailPush(authorization: string, body: unknown) {
  const env = config();
  if (!env.GMAIL_PUSH_SUBSCRIPTION || !env.GMAIL_PUSH_AUDIENCE || !env.GMAIL_PUSH_SERVICE_ACCOUNT) throw new AppError('NOT_FOUND', 'Webhook unavailable', 404);
  if (!await verifyGmailPushToken(authorization, env.GMAIL_PUSH_AUDIENCE, env.GMAIL_PUSH_SERVICE_ACCOUNT)) throw new AppError('INVALID_SIGNATURE', 'Gmail push authentication failed', 401);
  const parsed = Envelope.safeParse(body);
  if (!parsed.success || parsed.data.subscription !== env.GMAIL_PUSH_SUBSCRIPTION) throw new AppError('VALIDATION_FAILED', 'Invalid Pub/Sub envelope', 400);
  let change: z.infer<typeof Change>;
  try { change = Change.parse(JSON.parse(Buffer.from(parsed.data.message.data, 'base64').toString('utf8'))); }
  catch { throw new AppError('VALIDATION_FAILED', 'Invalid Gmail change message', 400); }
  // Notifications only wake the existing authenticated mailbox sync. DSN content never comes from the webhook.
  const accounts = await db().emailAccount.findMany({
    where: { provider: 'GMAIL', watchExpiresAt: { gt: new Date() }, emailAddress: change.emailAddress.toLowerCase(), status: { in: ['CONNECTED', 'PAUSED'] } },
    select: { id: true, workspaceId: true },
  });
  for (const account of accounts) {
    const id = sha256(`${parsed.data.subscription}:${parsed.data.message.messageId}`);
    await enqueue(QUEUES.sync, 'sync.account', { workspaceId: account.workspaceId, accountId: account.id },
      { jobId: `gmail-push-${account.id}-${id}`, removeOnComplete: { age: 7 * 86_400, count: 100_000 } });
  }
}
