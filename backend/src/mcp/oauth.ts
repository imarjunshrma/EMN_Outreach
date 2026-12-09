/**
 * OAuth 2.1 sign-in for the MCP connector, so Claude (and other MCP clients) can connect with a "Sign in to
 * Outvexa" flow instead of a pasted key.
 *
 * - Discovery: protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414).
 * - Clients register themselves (dynamic client registration, RFC 7591). Registrations are stateless: the client id
 *   is a signed record of the client's name and redirect URIs, so nothing is stored and a forged id is rejected.
 * - Authorization code with PKCE (S256 only). The person signs in to Outvexa, picks a workspace and an access level
 *   no higher than their own, and approves. Approval creates an ordinary workspace API key; the access token is that
 *   key. Revoking it under Settings → API keys disconnects the client, and everything the client does goes through
 *   the same role checks and audit log as any other API key.
 */
import { createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { hasRole, type Role } from '../../../shared/src/permissions.js';
import { randomToken, safeEqual, sha256, signPayload, verifyPayload } from '../core/crypto.js';
import { rateLimit, redis } from '../core/redis.js';
import { AppError } from '../core/errors.js';
import { logger } from '../core/logger.js';
import type { Actor } from '../core/audit.js';
import { createApiKey } from '../services/workspace.js';
import { CHATGPT_MCP_PATH, CHATGPT_SCOPE } from './chatgpt-policy.js';
import { MCP_PATH } from './server.js';

const CODE_TTL_SECONDS = 600;
const ROLES_OFFERED: Role[] = ['ADMIN', 'MANAGER', 'MEMBER', 'VIEWER'];

const origin = () => new URL(process.env.APP_URL ?? 'http://localhost:3000').origin;
const secret = () => `${process.env.SESSION_SECRET ?? ''}:mcp-oauth-client`;
export const resourceUrl = () => `${origin()}${MCP_PATH}`;
export const resourceMetadataUrl = () => `${origin()}/.well-known/oauth-protected-resource${MCP_PATH}`;

type Client = { v: 1; n: string; r: string[]; chatgpt?: true };
const chatgptIssuer = () => origin() + CHATGPT_MCP_PATH;
const issuerFor = (client: Client) => client.chatgpt ? chatgptIssuer() : origin();

/** Redirect URIs must be HTTPS, or loopback HTTP for desktop tools. No fragments. */
function redirectAllowed(uri: string) {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

export function readClient(clientId: string): Client | null {
  const c = verifyPayload<Client>(secret(), clientId);
  return c && c.v === 1 && Array.isArray(c.r) ? c : null;
}

function authorizationServerMetadata(chatgpt = false) {
  const o = origin();
  return {
    issuer: chatgpt ? chatgptIssuer() : o,
    ...(chatgpt ? { authorization_response_iss_parameter_supported: true } : {}),
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/api/v1/oauth/token`,
    registration_endpoint: `${o}/api/v1/oauth/register${chatgpt ? '/chatgpt' : ''}`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['outvexa'],
    service_documentation: `${o}/docs`,
  };
}

const RegisterSchema = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
}).passthrough();

const AuthorizeParams = z.object({
  client_id: z.string().min(10).max(8000),
  redirect_uri: z.string().max(2000),
  response_type: z.literal('code').default('code'),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256').default('S256'),
  state: z.string().max(2000).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(2000).optional(),
});

/** Check the client, its redirect URI and the requested resource; returns the client's display name. */
function validateAuthorizeRequest(p: z.infer<typeof AuthorizeParams>) {
  const client = readClient(p.client_id);
  if (!client) throw new AppError('OAUTH_INVALID_CLIENT', 'This app is not registered with Outvexa. Remove the connector in Claude and add it again.', 400);
  if (!client.r.includes(p.redirect_uri)) throw new AppError('OAUTH_INVALID_REDIRECT', 'The app asked to return to an address it did not register.', 400);
  if (p.resource && p.resource.replace(/\/+$/, '') !== (client.chatgpt ? chatgptIssuer() : resourceUrl())) throw new AppError('OAUTH_INVALID_RESOURCE', 'The app asked for access to a different server.', 400);
  return client;
}

type Membership = { role: Role; via?: string } | null;

async function workspacesFor(req: Request, res: Response) {
  const userId = (res.locals.auth as { userId: string | null; apiKeyWorkspaceId: string | null } | undefined);
  if (!userId?.userId || userId.apiKeyWorkspaceId) throw new AppError('UNAUTHENTICATED', 'Sign in to Outvexa first', 401);
  const tenancy = await import('../services/tenancy.js');
  const resolve = res.locals.resolveMembership as (id: string) => Promise<Membership>;
  const orgs = await tenancy.myOrganizations(userId.userId);
  const out: Array<{ id: string; name: string; organizationName: string; role: Role }> = [];
  for (const o of orgs) for (const w of o.workspaces as Array<{ id: string; name: string }>) {
    const m = await resolve(w.id);
    // Only real members can grant access; staff support access is read-only and cannot create keys.
    if (m && m.via !== 'support' && hasRole(m.role, 'MEMBER')) out.push({ id: w.id, name: w.name, organizationName: o.name, role: m.role });
  }
  return { userId: userId.userId, workspaces: out };
}

const oauthError = (res: Response, status: number, error: string, description: string) => { res.status(status).json({ error, error_description: description }); };

export function mountMcpOAuth(app: Express) {
  const prm = (_req: Request, res: Response) => {
    res.json({ resource: resourceUrl(), authorization_servers: [origin()], bearer_methods_supported: ['header'], scopes_supported: ['outvexa'], resource_name: 'Outvexa' });
  };
  app.get('/.well-known/oauth-protected-resource', prm);
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, prm);
  app.get('/.well-known/oauth-authorization-server', (_req, res) => { res.json(authorizationServerMetadata()); });

  app.get(`/.well-known/oauth-protected-resource${CHATGPT_MCP_PATH}`, (_req, res) => {
    res.json({ resource: chatgptIssuer(), authorization_servers: [chatgptIssuer()], bearer_methods_supported: ['header'], scopes_supported: ['outvexa'], resource_name: 'Outvexa for ChatGPT' });
  });
  app.get(`/.well-known/oauth-authorization-server${CHATGPT_MCP_PATH}`, (_req, res) => { res.json(authorizationServerMetadata(true)); });

  // Dynamic client registration (public; rate limited). Nothing is stored.
  const register = (chatgpt: boolean) => async (req: Request, res: Response) => {
    try {
      if (!(await rateLimit(`oauth-register:${req.ip}`, 30, 3600)).allowed) return oauthError(res, 429, 'slow_down', 'Too many registrations');
      const p = RegisterSchema.safeParse(req.body);
      if (!p.success) return oauthError(res, 400, 'invalid_client_metadata', 'redirect_uris is required');
      if (!p.data.redirect_uris.every(redirectAllowed)) return oauthError(res, 400, 'invalid_redirect_uri', 'Redirect URIs must use https (or http on localhost)');
      const name = (p.data.client_name ?? 'MCP client').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 80) || 'MCP client';
      const clientId = signPayload(secret(), { v: 1, n: name, r: p.data.redirect_uris, ...(chatgpt ? { chatgpt: true } : {}) } satisfies Client);
      res.status(201).json({ client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: p.data.redirect_uris,
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] });
    } catch (e) { logger.error({ err: (e as Error).message }, 'oauth register failed'); oauthError(res, 500, 'server_error', 'Registration failed'); }
  };
  app.post('/api/v1/oauth/register', register(false));
  app.post('/api/v1/oauth/register/chatgpt', register(true));

  // What the approval page shows: the app, where it returns to, and the workspaces this person can connect.
  app.get('/api/v1/oauth/authorize/context', async (req, res, next) => {
    try {
      const p = AuthorizeParams.safeParse(req.query);
      if (!p.success) throw new AppError('OAUTH_INVALID_REQUEST', 'The sign-in link is incomplete or invalid. Start again from Claude.', 400);
      const client = validateAuthorizeRequest(p.data);
      const { workspaces } = await workspacesFor(req, res);
      res.json({ clientName: client.n, redirectHost: new URL(p.data.redirect_uri).host, workspaces, roles: client.chatgpt ? ['OWNER', ...ROLES_OFFERED] : ROLES_OFFERED, ...(client.chatgpt ? { chatgpt: true } : {}) });
    } catch (e) { next(e); }
  });

  // Approve or deny. Cookie session + CSRF (enforced by the authenticate middleware for POST).
  app.post('/api/v1/oauth/authorize', async (req, res, next) => {
    try {
      const body = AuthorizeParams.extend({ approve: z.boolean(), workspaceId: z.string().uuid().optional(), role: z.enum(['OWNER', 'ADMIN', 'MANAGER', 'MEMBER', 'VIEWER']).optional() }).safeParse(req.body);
      if (!body.success) throw new AppError('OAUTH_INVALID_REQUEST', 'The sign-in request is invalid. Start again from Claude.', 400);
      const p = body.data;
      const client = validateAuthorizeRequest(p);
      const back = new URL(p.redirect_uri);
      if (p.state) back.searchParams.set('state', p.state);
      back.searchParams.set('iss', issuerFor(client));
      if (!p.approve) { back.searchParams.set('error', 'access_denied'); res.json({ redirect: back.toString() }); return; }
      const { userId, workspaces } = await workspacesFor(req, res);
      const ws = workspaces.find((w) => w.id === p.workspaceId);
      if (!ws) throw new AppError('FORBIDDEN', 'You cannot connect that workspace', 403);
      const role = (p.role ?? 'MANAGER') as Role;
      if (role === 'OWNER' && !client.chatgpt) throw new AppError('OAUTH_INVALID_REQUEST', 'This connection cannot request Owner access.', 400);
      if (!hasRole(ws.role, role)) throw new AppError('FORBIDDEN', `Your own role in this workspace (${ws.role}) is lower than ${role}. Choose a lower access level.`, 403);
      const actor: Actor = { type: 'USER', userId, ip: req.ip, requestId: String(res.locals.requestId ?? '') };
      const key = await createApiKey(ws.id, { name: `${client.n} (connector)`.slice(0, 100), role, ...(client.chatgpt ? { scopes: [CHATGPT_SCOPE] } : {}) }, ws.role, actor);
      const code = randomToken(32);
      await redis().set(`mcp-oauth-code:${sha256(code)}`, JSON.stringify({ token: key.token, clientId: p.client_id, redirectUri: p.redirect_uri, challenge: p.code_challenge }), 'EX', CODE_TTL_SECONDS);
      back.searchParams.set('code', code);
      res.json({ redirect: back.toString() });
    } catch (e) { next(e); }
  });

  // Code → token. Public clients with PKCE; the code works once.
  app.post('/api/v1/oauth/token', async (req, res) => {
    try {
      if (!(await rateLimit(`oauth-token:${req.ip}`, 60, 60)).allowed) return oauthError(res, 429, 'slow_down', 'Too many requests');
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      if (b.grant_type !== 'authorization_code') return oauthError(res, 400, 'unsupported_grant_type', 'Only authorization_code is supported');
      if (!b.code || !b.code_verifier || !b.redirect_uri) return oauthError(res, 400, 'invalid_request', 'code, code_verifier and redirect_uri are required');
      const raw = await redis().getdel(`mcp-oauth-code:${sha256(b.code)}`);
      if (!raw) return oauthError(res, 400, 'invalid_grant', 'The code is invalid, expired or already used');
      const saved = JSON.parse(raw) as { token: string; clientId: string; redirectUri: string; challenge: string };
      const clientId = b.client_id ?? basicClientId(req);
      const challenge = createHash('sha256').update(b.code_verifier).digest('base64url');
      if ((readClient(saved.clientId)?.chatgpt && !clientId) || (clientId && clientId !== saved.clientId) || b.redirect_uri !== saved.redirectUri || !safeEqual(challenge, saved.challenge)) {
        return oauthError(res, 400, 'invalid_grant', 'The code does not match this client, redirect URI or PKCE verifier');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ access_token: saved.token, token_type: 'Bearer', scope: 'outvexa' });
    } catch (e) { logger.error({ err: (e as Error).message }, 'oauth token failed'); oauthError(res, 500, 'server_error', 'Token exchange failed'); }
  });
}

function basicClientId(req: Request) {
  const h = String(req.headers.authorization ?? '');
  if (!h.startsWith('Basic ')) return undefined;
  const [id] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return id ? decodeURIComponent(id) : undefined;
}
