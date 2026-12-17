import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '../../backend/src/core/db.js';
import { MCP_PATH, downloadRoutes, matchRoute, mcpRoutes, mcpTools } from '../../backend/src/mcp/server.js';
import { routes } from '../../backend/src/http/router.js';
import { chatgptAllows } from '../../backend/src/mcp/chatgpt-policy.js';
import * as XLSX from 'xlsx';
import { addLead, addMailbox, resetDb, installFakes, createUserSession, getApp } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });

async function setup(role: 'OWNER' | 'ADMIN' | 'MANAGER' | 'MEMBER' | 'VIEWER' = 'MANAGER', scopes: string[] = [], email = 'mcp-owner@fixture.example') {
  const s = await createUserSession(email);
  const k = await s.agent.post(`/api/v1/w/${s.workspaceId}/api-keys`).set({ 'x-csrf-token': s.csrf }).send({ name: 'Claude', role, scopes });
  expect(k.status).toBe(201);
  const token = k.body.token as string;
  let id = 0;
  const rpc = async (method: string, params?: Record<string, unknown>) => {
    const res = await request(getApp()).post(MCP_PATH).set({ authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }).send({ jsonrpc: '2.0', id: ++id, method, params });
    return res;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    expect(res.status).toBe(200);
    const result = res.body.result as { content: Array<{ text: string }>; isError?: boolean };
    let data: unknown = result.content[0].text;
    try { data = JSON.parse(result.content[0].text); } catch { /* plain text */ }
    return { isError: !!result.isError, text: result.content[0].text, data: data as any };
  };
  return { s, token, rpc, call };
}

describe('MCP endpoint: access', () => {
  it('accepts only workspace API keys', async () => {
    const s = await createUserSession('mcp-cookie@fixture.example');
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    expect((await request(getApp()).post(MCP_PATH).send(body)).status).toBe(401);
    // A signed-in browser session (cookie + CSRF) must not be able to use it.
    const viaCookie = await s.agent.post(MCP_PATH).set({ 'x-csrf-token': s.csrf }).send(body);
    expect(viaCookie.status).toBe(401);
    expect((await request(getApp()).post(MCP_PATH).set({ authorization: 'Bearer emn_nope_nope' }).send(body)).status).toBe(401);
  });

  it('refuses requests from other web origins and does not offer an event stream', async () => {
    const { token } = await setup();
    const res = await request(getApp()).post(MCP_PATH).set({ authorization: `Bearer ${token}`, origin: 'https://evil.example' }).send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(res.status).toBe(403);
    expect((await request(getApp()).get(MCP_PATH).set({ authorization: `Bearer ${token}` })).status).toBe(405);
  });
});

describe('MCP endpoint: protocol', () => {
  it('initializes, answers notifications with 202 and lists tools', async () => {
    const { rpc, token } = await setup();
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.body.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'outvexa' }, capabilities: { tools: {} } });
    expect(init.body.result.instructions).toContain('confirm: true');
    const old = await rpc('initialize', { protocolVersion: '1999-01-01' });
    expect(old.body.result.protocolVersion).toBe('2025-06-18');
    const note = await request(getApp()).post(MCP_PATH).set({ authorization: `Bearer ${token}` }).send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    const list = await rpc('tools/list');
    const names = list.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_dashboard', 'create_campaign', 'start_campaign', 'send_reply', 'call_api', 'upload_leads_csv', 'get_campaign_prospects', 'upsert_campaign_personalized_drafts', 'get_campaign_personalization_progress']));
    const externalSave = list.body.result.tools.find((t: { name: string }) => t.name === 'upsert_campaign_personalized_drafts');
    expect(externalSave.description).toMatch(/never invokes AI.*sends email/i);
    expect(externalSave.inputSchema.properties.body.properties.drafts.maxItems).toBe(50);
    const chatgptToolNames = mcpTools(true).map(t => t.name);
    expect(chatgptToolNames).toEqual(expect.arrayContaining(['get_campaign_prospects', 'upsert_campaign_personalized_drafts', 'get_campaign_personalization_progress']));
    const start = list.body.result.tools.find((t: { name: string }) => t.name === 'start_campaign');
    expect(start.inputSchema.properties).toHaveProperty('confirm');
    expect(start.annotations).toMatchObject({ destructiveHint: true });
    expect((await rpc('nope/method')).body.error.code).toBe(-32601);
    expect((await rpc('tools/call', { name: 'no_such_tool', arguments: {} })).body.error.code).toBe(-32602);
  });

  it('answers a batch of messages', async () => {
    const { token } = await setup();
    const res = await request(getApp()).post(MCP_PATH).set({ authorization: `Bearer ${token}` })
      .send([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
    expect(res.status).toBe(200);
    expect(res.body.map((m: { id: number }) => m.id)).toEqual([1, 2]);
  });
});

describe('MCP tools', () => {
  it('creates and reads campaigns through the normal API, recorded as an API action', async () => {
    const { s, call } = await setup();
    const created = await call('create_campaign', { body: { name: 'US dentists — Dec' } });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({ name: 'US dentists — Dec', status: 'DRAFT' });
    const list = await call('list_campaigns');
    expect(JSON.stringify(list.data)).toContain('US dentists — Dec');
    const one = await call('get_campaign', { id: created.data.id });
    expect(one.data.id).toBe(created.data.id);
    const audit = await db().auditLog.findFirst({ where: { workspaceId: s.workspaceId, entityId: created.data.id } });
    expect(audit?.actorType).toBe('API');
    // Validation errors come back as tool errors with the reason, not as protocol failures.
    const bad = await call('create_campaign', { body: { name: '' } });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/HTTP 400/);
  });

  it('asks for confirmation before anything that emails prospects, and only acts with confirm: true', async () => {
    const { s, call } = await setup();
    const c = await call('create_campaign', { body: { name: 'Needs confirm' } });
    const before = await call('start_campaign', { id: c.data.id });
    expect(before.isError).toBe(false);
    expect(before.text).toMatch(/confirmation needed/i);
    expect(before.text).toContain('begin emailing');
    expect((await db().campaign.findUniqueOrThrow({ where: { id: c.data.id } })).status).toBe('DRAFT');
    // With confirm the request reaches the API, which applies its own rules (an unapproved draft cannot start).
    const after = await call('start_campaign', { id: c.data.id, confirm: true });
    expect(after.text).not.toMatch(/confirmation needed/i);
    expect(after.isError).toBe(true);
    expect((await db().campaign.findUniqueOrThrow({ where: { id: c.data.id } })).status).toBe('DRAFT');
    // Same rule through the generic tool, and for deletes.
    expect((await call('call_api', { method: 'POST', path: `/campaigns/${c.data.id}/start` })).text).toMatch(/confirmation needed/i);
    expect((await call('call_api', { method: 'DELETE', path: `/campaigns/${c.data.id}` })).text).toMatch(/cannot be undone/);
    expect(await db().campaign.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    const deleted = await call('call_api', { method: 'DELETE', path: `/campaigns/${c.data.id}`, confirm: true });
    expect(deleted.isError).toBe(false);
    expect(await db().campaign.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
  });

  it('keeps credentials and administration out of reach', async () => {
    const { s, call } = await setup('OWNER');
    for (const [method, path] of [['GET', '/api-keys'], ['POST', '/api-keys'], ['GET', '/members'], ['POST', '/webhooks'], ['PUT', '/ai/providers'], ['PUT', '/integrations'], ['GET', '/export']]) {
      const r = await call('call_api', { method, path, body: {}, confirm: true });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/not available through this connector/);
    }
    expect(await db().apiKey.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    const ops = await call('list_api_operations', { search: 'key' });
    expect(JSON.stringify(ops.data)).not.toContain('/api-keys');
    expect(mcpRoutes().some((r) => r.tag === 'API keys' || r.tag === 'Team' || r.tag === 'Billing' || r.path.includes('/ai/providers'))).toBe(false);
    // Path tricks do not reach other routes.
    expect(matchRoute('GET', '/campaigns/../api-keys')).toBeNull();
    expect(matchRoute('GET', '/campaigns/x%2F..%2Fy')).toBeNull();
  });

  it('respects the API key role and scopes', async () => {
    const viewer = await setup('VIEWER');
    expect((await viewer.call('list_campaigns')).isError).toBe(false);
    const denied = await viewer.call('create_campaign', { body: { name: 'Not allowed' } });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/HTTP 403/);
  });

  it('describes and calls operations without a dedicated tool', async () => {
    const { call } = await setup();
    const d = await call('describe_api_operation', { method: 'POST', path: '/lists' });
    expect(d.data).toMatchObject({ method: 'POST', path: '/lists' });
    expect(d.data.body.properties).toHaveProperty('name');
    const made = await call('call_api', { method: 'POST', path: '/lists', body: { name: 'Texas dentists' } });
    expect(made.isError).toBe(false);
    expect(JSON.stringify((await call('call_api', { method: 'GET', path: '/lists' })).data)).toContain('Texas dentists');
  });

  it('uploads leads as CSV and returns the import with a suggested mapping', async () => {
    const { s, call } = await setup();
    const up = await call('upload_leads_csv', { csv: 'email,first_name,company\njane@acme.example,Jane,Acme\nbob@beta.example,Bob,Beta\n', filename: 'dentists' });
    expect(up.isError).toBe(false);
    expect(await db().importJob.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    expect(JSON.stringify(up.data)).toContain('email');
  });
});

describe('MCP tools: files, mailboxes and domains', () => {
  it('uploads sheets to the app’s own imports, asking first for mailbox sheets', async () => {
    const { s, call } = await setup('ADMIN');
    const listed = await call('list_uploads');
    expect(listed.data.map((u: { path: string }) => u.path)).toEqual(expect.arrayContaining(['/imports', '/email-sequence-uploads', '/email-accounts/import', '/domains/import']));

    const domains = await call('upload_file', { path: '/domains/import', filename: 'domains.csv', content: 'Domain,Registrar\nbrand-one.example,Hostinger\nbrand-two.example,\n' });
    expect(domains.isError).toBe(false);
    expect(domains.data).toMatchObject({ added: 2 });
    expect(await db().domain.count({ where: { workspaceId: s.workspaceId } })).toBe(2);

    // Excel files go as base64.
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Domain'], ['brand-three.example']]), 'Domains');
    const xlsx = (XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer).toString('base64');
    expect((await call('upload_file', { path: '/domains/import', filename: 'more.xlsx', content: xlsx, encoding: 'base64' })).data).toMatchObject({ added: 1 });

    const sheet = 'Email,Password,Sender name\nhello@brand-one.example,secret-pw,Arjun\n';
    const ask = await call('upload_file', { path: '/email-accounts/import', filename: 'mailboxes.csv', content: sheet, fields: { preset: 'hostinger' } });
    expect(ask.text).toMatch(/confirmation needed/i);
    expect(ask.text).toContain('passwords');
    const started = await call('upload_file', { path: '/email-accounts/import', filename: 'mailboxes.csv', content: sheet, fields: { preset: 'hostinger' }, confirm: true });
    expect(started.isError).toBe(false);
    expect(started.data).toMatchObject({ status: 'running', total: 1 });
    expect(started.text).not.toContain('secret-pw');

    const leads = await call('upload_file', { path: '/imports', filename: 'leads.csv', content: 'email,first_name\njane@acme.example,Jane\n' });
    expect(leads.isError).toBe(false);
    expect(await db().importJob.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    expect((await call('upload_file', { path: '/imports', filename: 'noext', content: 'x' })).isError).toBe(true);
  });

  it('connects one SMTP mailbox only after confirmation', async () => {
    const { s, call } = await setup('ADMIN');
    const body = { emailAddress: 'hello@brand.example', password: 'pw', smtpHost: 'smtp.hostinger.com', smtpPort: 465, smtpSecure: true, imapHost: 'imap.hostinger.com', imapPort: 993, imapSecure: true, username: 'hello@brand.example' };
    expect((await call('call_api', { method: 'POST', path: '/email-accounts/smtp', body })).text).toMatch(/confirmation needed/i);
    expect(await db().emailAccount.count({ where: { workspaceId: s.workspaceId } })).toBe(0);
    const ok = await call('call_api', { method: 'POST', path: '/email-accounts/smtp', body, confirm: true });
    expect(ok.isError).toBe(false);
    expect(await db().emailAccount.count({ where: { workspaceId: s.workspaceId } })).toBe(1);
    expect(ok.text).not.toContain('"pw"');
    // A Manager-level connection cannot connect mailboxes: the app requires Admin.
    const manager = await setup('MANAGER', [], 'mcp-manager@fixture.example');
    expect((await manager.call('call_api', { method: 'POST', path: '/email-accounts/smtp', body: { ...body, emailAddress: 'x@brand.example' }, confirm: true })).text).toMatch(/HTTP 403/);
  });

  it('downloads sample sheets and exports, but not the full workspace export', async () => {
    const { call } = await setup('ADMIN');
    const csv = await call('download_file', { path: '/domains/import/template', query: { format: 'csv' } });
    expect(csv.text.startsWith('Domain,Registrar,Expiry date,Auto renew')).toBe(true);
    const inline = await call('download_file', { path: '/email-accounts/import/template?preset=hostinger&format=csv' });
    expect(inline.text).toContain('Email,Password');
    const xlsx = await call('download_file', { path: '/domains/import/template', query: { format: 'xlsx' } });
    expect(xlsx.text).toMatch(/^Binary file \(application\/vnd\.openxmlformats/);
    expect((await call('download_file', { path: '/export' })).isError).toBe(true);
  });
});

describe('MCP connector sign-in (OAuth)', () => {
  const pkce = () => { const verifier = randomBytes(40).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
  const redirect = 'https://claude.ai/api/mcp/auth_callback';

  async function register() {
    const r = await request(getApp()).post('/api/v1/oauth/register').send({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    expect(r.status).toBe(201);
    return r.body.client_id as string;
  }

  it('advertises how to sign in', async () => {
    const unauth = await request(getApp()).post(MCP_PATH).send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(unauth.status).toBe(401);
    const meta = /resource_metadata="([^"]+)"/.exec(String(unauth.headers['www-authenticate']))?.[1];
    expect(meta).toMatch(/\/\.well-known\/oauth-protected-resource\/api\/v1\/mcp$/);
    const prm = await request(getApp()).get(new URL(meta!).pathname);
    expect(prm.body).toMatchObject({ resource: expect.stringMatching(/\/api\/v1\/mcp$/), authorization_servers: [expect.any(String)] });
    const as = await request(getApp()).get('/.well-known/oauth-authorization-server');
    expect(as.body).toMatchObject({ code_challenge_methods_supported: ['S256'], registration_endpoint: expect.stringMatching(/\/api\/v1\/oauth\/register$/), authorization_endpoint: expect.stringMatching(/\/oauth\/authorize$/) });
  });

  it('registers clients only with safe redirect addresses', async () => {
    expect((await request(getApp()).post('/api/v1/oauth/register').send({ redirect_uris: ['http://evil.example/cb'] })).status).toBe(400);
    expect((await request(getApp()).post('/api/v1/oauth/register').send({ redirect_uris: ['http://localhost:33418/callback'] })).status).toBe(201);
  });

  it('signs in, approves a workspace and returns a working token', async () => {
    const s = await createUserSession('oauth-owner@fixture.example');
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const q = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };
    // Not signed in: the approval page sends the person to log in first.
    expect((await request(getApp()).get('/api/v1/oauth/authorize/context').query(q)).status).toBe(401);
    const ctx = await s.agent.get('/api/v1/oauth/authorize/context').query(q);
    expect(ctx.status).toBe(200);
    expect(ctx.body).toMatchObject({ clientName: 'Claude', redirectHost: 'claude.ai', workspaces: [{ id: s.workspaceId, role: 'OWNER' }] });
    // A POST without the CSRF header is refused.
    expect((await s.agent.post('/api/v1/oauth/authorize').send({ ...q, approve: true, workspaceId: s.workspaceId, role: 'MANAGER' })).status).toBe(403);
    const ok = await s.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': s.csrf }).send({ ...q, approve: true, workspaceId: s.workspaceId, role: 'MANAGER' });
    expect(ok.status).toBe(200);
    const back = new URL(ok.body.redirect);
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get('state')).toBe('xyz');
    const code = back.searchParams.get('code')!;
    // Wrong PKCE verifier fails, and the code is then spent.
    const bad = await request(getApp()).post('/api/v1/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: 'x'.repeat(50), redirect_uri: redirect, client_id: clientId });
    expect(bad.body.error).toBe('invalid_grant');
    expect((await request(getApp()).post('/api/v1/oauth/token').type('form').send({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect, client_id: clientId })).body.error).toBe('invalid_grant');

    // A fresh approval, exchanged correctly.
    const second = pkce();
    const ok2 = await s.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': s.csrf }).send({ ...q, code_challenge: second.challenge, approve: true, workspaceId: s.workspaceId, role: 'MANAGER' });
    const code2 = new URL(ok2.body.redirect).searchParams.get('code')!;
    const tok = await request(getApp()).post('/api/v1/oauth/token').type('form').send({ grant_type: 'authorization_code', code: code2, code_verifier: second.verifier, redirect_uri: redirect, client_id: clientId });
    expect(tok.status).toBe(200);
    expect(tok.body).toMatchObject({ token_type: 'Bearer', access_token: expect.stringMatching(/^emn_/) });
    const tools = await request(getApp()).post(MCP_PATH).set({ authorization: `Bearer ${tok.body.access_token}` }).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(tools.status).toBe(200);
    expect(tools.body.result.tools.length).toBeGreaterThan(40);
    const keys = await db().apiKey.findMany({ where: { workspaceId: s.workspaceId, name: 'Claude (connector)' } });
    expect(keys.map((k) => k.role)).toEqual(['MANAGER', 'MANAGER']);
  });

  it('cannot grant more than the person has, and rejects forged or redirected requests', async () => {
    const owner = await createUserSession('oauth-org@fixture.example');
    const member = await createUserSession('oauth-member@fixture.example', 'MEMBER', owner.workspaceId);
    const clientId = await register();
    const { challenge } = pkce();
    const q = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' };
    const adminByOwner = await owner.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': owner.csrf }).send({ ...q, approve: true, workspaceId: owner.workspaceId, role: 'ADMIN' });
    expect(adminByOwner.status).toBe(200);
    expect((await db().apiKey.findFirstOrThrow({ where: { workspaceId: owner.workspaceId, name: 'Claude (connector)' } })).role).toBe('ADMIN');
    expect((await owner.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': owner.csrf }).send({ ...q, approve: true, workspaceId: owner.workspaceId, role: 'OWNER' })).status).toBe(400);
    const tooHigh = await member.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': member.csrf }).send({ ...q, approve: true, workspaceId: owner.workspaceId, role: 'MANAGER' });
    expect(tooHigh.status).toBe(403);
    const asMember = await member.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': member.csrf }).send({ ...q, approve: true, workspaceId: owner.workspaceId, role: 'MEMBER' });
    expect(asMember.status).toBe(200);
    const denied = await member.agent.post('/api/v1/oauth/authorize').set({ 'x-csrf-token': member.csrf }).send({ ...q, approve: false });
    expect(new URL(denied.body.redirect).searchParams.get('error')).toBe('access_denied');
    const forged = `${clientId.split('.')[0]}.forgedsignature`;
    expect((await owner.agent.get('/api/v1/oauth/authorize/context').query({ ...q, client_id: forged })).status).toBe(400);
    expect((await owner.agent.get('/api/v1/oauth/authorize/context').query({ ...q, redirect_uri: 'https://attacker.example/cb' })).status).toBe(400);
  });
});

it('grants the ChatGPT OAuth client workspace operations while isolating its credential', async () => {
  const s = await createUserSession('chatgpt-owner@fixture.example');
  const app = () => request(getApp());
  const path = '/api/v1/mcp/chatgpt';
  const discovery = await app().get(`/.well-known/oauth-protected-resource${path}`);
  expect(discovery.status).toBe(200);
  const issuer = new URL(discovery.body.authorization_servers[0]);
  const metadata = await app().get(`/.well-known/oauth-authorization-server${issuer.pathname}`);
  expect(metadata.body.issuer).toBe(discovery.body.resource);

  const redirect = 'https://chatgpt.example/callback';
  const registration = await app().post(new URL(metadata.body.registration_endpoint).pathname)
    .send({ client_name: 'ChatGPT', redirect_uris: [redirect] });
  expect(registration.status).toBe(201);
  const verifier = randomBytes(40).toString('base64url');
  const params = {
    client_id: registration.body.client_id,
    redirect_uri: redirect,
    resource: discovery.body.resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
  const context = await s.agent.get('/api/v1/oauth/authorize/context').query(params);
  expect(context.body).toMatchObject({ chatgpt: true, roles: expect.arrayContaining(['OWNER']) });

  const consent = await s.agent.post('/api/v1/oauth/authorize').set('x-csrf-token', s.csrf)
    .send({ ...params, approve: true, workspaceId: s.workspaceId, role: 'OWNER' });
  expect(consent.status).toBe(200);
  const callback = new URL(consent.body.redirect);
  expect(callback.searchParams.get('iss')).toBe(issuer.href);
  const exchange = await app().post('/api/v1/oauth/token').type('form').send({
    grant_type: 'authorization_code', client_id: params.client_id, redirect_uri: redirect,
    code: callback.searchParams.get('code'), code_verifier: verifier,
  });
  expect(exchange.status).toBe(200);
  const auth = { authorization: `Bearer ${exchange.body.access_token}` };
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  expect((await app().post(MCP_PATH).set(auth).send(ping)).status).toBe(403);
  expect((await app().get(`/api/v1/w/${s.workspaceId}/api-keys`).set(auth)).status).toBe(403);
  expect((await app().get(`/api/v1/w/${s.workspaceId}/events`).set(auth)).status).toBe(403);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await app().post(path).set(auth).send({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    expect(response.status).toBe(200);
    return response.body.result;
  };
  expect((await call('call_api', { method: 'GET', path: '/members' })).isError).toBeUndefined();
  expect((await call('call_api', { method: 'GET', path: '/leads' })).isError).toBeUndefined();
  const campaign = await call('create_campaign', { body: { name: 'ChatGPT campaign' } });
  expect(campaign.isError).toBeUndefined();
  expect(campaign.content[0].text).toContain('ChatGPT campaign');
  const createdDraftCampaign = await call('create_campaign', { body: { name: 'Existing Claude drafts', contentSource: 'claude' } });
  const draftCampaignId = JSON.parse(createdDraftCampaign.content[0].text).id;
  const draftCampaign = await db().campaign.findUniqueOrThrow({ where: { id: draftCampaignId }, include: { sequence: true } });
  const originalSteps = await db().sequenceStep.findMany({ where: { sequenceId: draftCampaign.sequence!.id }, orderBy: { order: 'asc' } });
  expect(originalSteps).toHaveLength(4);
  const draftLeads = await Promise.all([addLead(s.workspaceId, 'fixture-one@example.test'), addLead(s.workspaceId, 'fixture-two@example.test')]);
  await db().researchReport.create({ data: {
    workspaceId: s.workspaceId, leadId: draftLeads[0].id, summary: 'Fixture prospect research',
  } });
  const unsaved = await addLead(s.workspaceId, 'no-draft@example.test');
  const steps = Array.from({ length: 4 }, (_, index) => ({
    subject: `Draft step ${index + 1}`, body: `Hello, here is a full draft for step ${index + 1}.
${'More context for this prospect. '.repeat(300)}Thanks for reading.`,
  }));
  const uploadId = draftCampaign.emailSequenceUploadId!;
  await db().uploadedEmailSequence.createMany({
    data: draftLeads.map(lead => ({ workspaceId: s.workspaceId, uploadId, leadId: lead.id, email: lead.email, messages: steps })),
  });
  const draftPath = `/campaigns/${draftCampaign.id}/claude-emails`;
  const catalog = await call('list_api_operations', { search: 'claude-emails' });
  expect(JSON.parse(catalog.content[0].text).operations).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'GET', path: '/campaigns/:id/claude-emails' })]));
  const uploadedCatalog = await call('list_api_operations', { search: 'uploaded-sequences bulk' });
  expect(JSON.parse(uploadedCatalog.content[0].text).operations).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'PATCH', path: '/campaigns/:id/uploaded-sequences/bulk' })]));
  const uploadedDescription = await call('describe_api_operation', { method: 'PATCH', path: '/campaigns/:id/uploaded-sequences/bulk' });
  expect(JSON.parse(uploadedDescription.content[0].text).body.properties).toHaveProperty('uploadId');
  const details = await call('describe_api_operation', { method: 'GET', path: '/campaigns/:id/claude-emails' });
  expect(JSON.parse(details.content[0].text).query.properties).toHaveProperty('leadId');
  const readDrafts = (query: Record<string, unknown>) => call('call_api', { method: 'GET', path: draftPath, query });
  const first = JSON.parse((await readDrafts({ pageSize: 1 })).content[0].text);
  const second = JSON.parse((await readDrafts({ page: 2, pageSize: 1 })).content[0].text);
  expect(first).toMatchObject({ total: 2, totalPages: 2, page: 1 });
  expect(second.data[0].leadId).not.toBe(first.data[0].leadId);
  expect((await readDrafts({})).isError).toBe(true);
  const filtered = JSON.parse((await readDrafts({ leadId: draftLeads[0].id })).content[0].text);
  expect(filtered.data[0].research.lead).toMatchObject([{ summary: 'Fixture prospect research' }]);
  expect(filtered.data[0].steps).toMatchObject(steps.map((step, index) => ({ ...step, order: index + 1 })));
  expect(JSON.parse((await readDrafts({ leadId: unsaved.id })).content[0].text).data).toEqual([]);
  const put = (leadId: string, body: unknown) => call('call_api', { method: 'PUT', path: `${draftPath}/${leadId}`, body });
  expect((await put(draftLeads[0].id, { steps: steps.slice(0, 3) })).isError).toBe(true);
  const updatedSteps = steps.map(step => ({ ...step, subject: `Updated ${step.subject}` }));
  const updated = JSON.parse((await put(draftLeads[0].id, { steps: updatedSteps })).content[0].text);
  expect(updated.emails).toMatchObject(updatedSteps.map((step, index) => ({ ...step, order: index + 1 })));
  expect(JSON.parse((await readDrafts({ leadId: draftLeads[0].id })).content[0].text).data[0].steps).toMatchObject(updatedSteps);
  const other = await createUserSession('other-claude-workspace@fixture.example');
  const foreign = await addLead(other.workspaceId, 'foreign@example.test');
  expect((await put(foreign.id, { steps })).isError).toBe(true);
  expect((await other.agent.get(`/api/v1/w/${other.workspaceId}${draftPath}`)).status).toBe(404);
  expect(await db().uploadedEmailSequence.count({ where: { workspaceId: s.workspaceId, uploadId } })).toBe(2);
  expect(await db().outboundEmail.count({ where: { campaignId: draftCampaign.id } })).toBe(0);
  expect(await db().sequenceEnrollment.count({ where: { campaignId: draftCampaign.id } })).toBe(0);
  expect(await db().sequenceStep.findMany({ where: { sequenceId: draftCampaign.sequence!.id }, orderBy: { order: 'asc' } })).toEqual(originalSteps);

  const mailbox = await addMailbox(s.workspaceId);
  expect(mcpTools(false).some((tool) => tool.name === 'remove_mailbox')).toBe(false);
  const preview = await call('remove_mailbox', { id: mailbox.id });
  expect(preview.content[0].text).toMatch(/confirmation needed/i);
  expect((await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).status).toBe('CONNECTED');
  expect((await call('remove_mailbox', { id: mailbox.id, confirm: true })).isError).toBeUndefined();
  expect((await db().emailAccount.findUniqueOrThrow({ where: { id: mailbox.id } })).status).toBe('DISCONNECTED');

  for (const operation of [
    { method: 'GET', path: '/api-keys' },
    { method: 'POST', path: '/email-accounts/smtp' },
    { method: 'POST', path: '/workflows/123/webhook-token' },
    { method: 'POST', path: '/copilot/voice/session' },
  ]) expect((await call('call_api', { ...operation, confirm: true })).isError).toBe(true);
  expect((await call('upload_file', { path: '/email-accounts/import' })).isError).toBe(true);
  const describeExport = await call('describe_api_operation', { method: 'GET', path: '/leads/export' });
  expect(JSON.parse(describeExport.content[0].text)).toMatchObject({ tool: 'download_file' });
  const file = await call('download_file', { path: '/domains/import/template', query: { format: 'xlsx' } });
  const download = JSON.parse(file.content[0].text);
  expect(download).toMatchObject({ encoding: 'base64', offset: 0, nextOffset: null });
  expect(XLSX.read(Buffer.from(download.content, 'base64')).SheetNames.length).toBeGreaterThan(0);

  const email = await call('call_api', { method: 'POST', path: '/notification-channels', body: {
    type: 'EMAIL', name: 'Ops', to: 'ops@fixture.example', events: ['*'],
  } });
  expect(email.isError).toBeUndefined();
  const slack = await call('call_api', { method: 'POST', path: '/notification-channels', body: {
    type: 'SLACK', name: 'Ops', webhookUrl: 'https://hooks.slack.com/services/fixture', events: ['*'],
  } });
  expect(slack.isError).toBe(true);

  vi.stubEnv('AI_SUBSCRIPTION_ACCESS', 'owners');
  vi.stubEnv('AI_SUBSCRIPTION_OWNER_EMAILS', 'chatgpt-owner@fixture.example');
  try {
    const aiRuns = () => call('call_api', { method: 'GET', path: '/ai-runs' });
    expect((await aiRuns()).isError).toBe(true);
    await db().user.update({ where: { id: s.userId }, data: { platformRole: 'SUPER_ADMIN', mfaEnabled: true } });
    expect((await aiRuns()).isError).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('maps every eligible workspace route to a ChatGPT tool', () => {
  const uploadTool = mcpTools(true).find((tool) => tool.name === 'upload_file');
  const schema = uploadTool?.inputSchema.properties as { path: { enum: string[] } };
  const uploads = schema.path.enum;
  const prefix = '/w/:workspaceId';
  const uncovered = routes.filter(chatgptAllows).filter((route) => {
    const path = route.path.slice(prefix.length);
    if (route.method === 'post' && uploads.includes(path)) return false;
    const downloads = downloadRoutes(true).includes(route);
    const concretePath = path.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000000');
    return matchRoute(route.method, concretePath, downloads, true)?.def !== route;
  });
  expect(uncovered.map(({ method, path }) => `${method} ${path}`)).toEqual([]);
});
