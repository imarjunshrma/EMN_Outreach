/**
 * Outvexa MCP server: lets an AI assistant (Claude custom connector, Claude Code, any MCP client) monitor and run a
 * workspace through the Model Context Protocol, over "streamable HTTP" with plain JSON responses.
 *
 * Security model
 * - Only workspace API keys are accepted (Authorization: Bearer emn_…). Cookie sessions are refused, so a web page
 *   cannot drive this endpoint with a signed-in user's browser.
 * - Every tool runs by calling the platform's own API routes with the same key, over an in-process loopback server.
 *   The key's role and scopes, validation, rate limits, tenant checks and audit logging therefore apply exactly as
 *   they do for the app and the REST API. Nothing here bypasses them.
 * - What would let a connection give itself more power, or move money or data elsewhere, is not reachable at all:
 *   API keys, team members and roles, billing, outbound webhooks, and third-party provider keys (AI, data,
 *   integrations). Mailboxes and domains can be connected (Admin connections), with confirmation.
 * - Anything that emails prospects or deletes data needs `confirm: true`. Without it the tool only explains what
 *   would happen, so the assistant has to check with the person first.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { routes, type RouteDef } from '../http/router.js';
import { rateLimit } from '../core/redis.js';
import { logger } from '../core/logger.js';

import { CHATGPT_INTERNAL_HEADER, CHATGPT_MCP_PATH, CHATGPT_SCOPE, chatgptAllows, chatgptInternalToken, redactChatgptCredentials } from './chatgpt-policy.js';

export const MCP_PATH = '/api/v1/mcp';
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const CHATGPT_INSTRUCTIONS = `Use the tools to operate the Outvexa workspace authorized during sign-in. Start with list_campaigns, get_dashboard or get_performance_report. Use list_api_operations, describe_api_operation and call_api for other workspace operations, and list_uploads, upload_file and download_file for files. Handle provider and mailbox credentials in Outvexa settings. For tools that require confirm: true, first explain the specific effect and wait for the person's explicit approval. Estimate AI generation costs first when an estimate is available. For campaigns created with contentSource "claude" (written by the connected AI client), get prospects and the writing prompt with get_claude_prospects (page with nextAfter), write finished emails without {{variables}}, and save them with save_claude_emails in batches of up to 50; saving never sends, and emails edited in the panel are kept unless force is true.`;
const LATEST_VERSION = '2025-06-18';
const MAX_RESULT_CHARS = 60_000;

const INSTRUCTIONS = `Outvexa is an AI cold-email platform. These tools act on one workspace (the one the API key belongs to).
Start with get_dashboard or get_performance_report to see how things stand, and list_campaigns to find ids.
For Claude-written campaigns (campaign.claudeWritten = true, created with contentSource "claude"): read the writingPrompt and steps from get_claude_prospects, write finished emails (no {{variables}}) for each returned lead, and save them with save_claude_emails in batches of up to 50 (steps[0] = initial email, then follow-ups, up to the campaign's step count). Page with nextAfter until it is null. It returns only VALID, never-contacted leads in no other campaign. Saving never sends and never needs re-approval; leads without saved emails are never emailed. Emails edited in the panel are preserved unless force: true. Use get_claude_progress to check coverage.
For client-authored personalization, use list_campaigns (query.q searches names), get_campaign for campaign instructions and steps, get_campaign_prospects for paginated enrollment and research data, then upsert_campaign_personalized_drafts in batches of up to 50. The connected AI client researches and writes the content; this save operation stores drafts only and never sends email. Use get_campaign_personalization_progress and list_personalizations to verify results. Do not call generate_ai_drafts for this workflow.
Rules:
- Anything that emails prospects (starting or resuming a campaign, approving a campaign, approving drafts or reply suggestions, sending a reply, resuming a mailbox, enrolling someone into a running campaign) and every delete needs confirm: true. Call without it first: the tool answers with what would happen. Tell the person, wait for their clear yes in the conversation, then call again with confirm: true. Never set confirm on your own initiative.
- Campaign changes made with update/set tools invalidate an existing approval; the campaign must be submitted and approved again before it can send.
- AI generation tools (personalization batches, research) cost money; estimate first when the tool offers it.
- Files: upload_file sends a CSV/Excel/text file to any upload in Outvexa (leads, email-sequence sheets, mailbox and domain sheets, suppressions, knowledge). Use list_uploads to see them. download_file fetches sample sheets and exports.
- For anything without its own tool, use list_api_operations, describe_api_operation and call_api.`;

// ---------------------------------------------------------------- route catalogue

type Gate = 'send' | 'delete' | 'approve' | 'disconnect';

/** Routes that can never be reached through MCP (credentials, administration, money). Matched on the route template. */
const BLOCKED_TAGS = new Set(['API keys', 'Team', 'Webhooks', 'Integrations', 'Billing', 'Platform', 'AI subscriptions', 'Auth', 'Account', 'Organizations', 'Data providers']);
const BLOCKED_ROUTES = new Set([
  'delete /w/:workspaceId', 'get /w/:workspaceId/export',
  'get /w/:workspaceId/ai/providers', 'put /w/:workspaceId/ai/providers', 'delete /w/:workspaceId/ai/providers/:provider',
  'post /w/:workspaceId/ai/providers/:provider/test', 'get /w/:workspaceId/ai/providers/:provider/models',
])

/** Routes whose effect is that email goes to prospects (or that unlock sending). */
const SEND_ROUTES = new Map<string, string>([
  ['post /w/:workspaceId/campaigns/:id/start', 'start (or resume) this campaign: it will begin emailing its prospects on the next scheduler run'],
  ['post /w/:workspaceId/campaigns/:id/approve', 'approve this campaign version, which allows it to send once started'],
  ['post /w/:workspaceId/campaigns/:id/enroll', 'enroll this prospect; if the campaign is running they will be emailed'],
  ['post /w/:workspaceId/outbound/:id/review', 'approve or reject this email; an approved email is sent to the prospect'],
  ['post /w/:workspaceId/personalizations/approve', 'approve these drafts; approved drafts are sent when their step is due'],
  ['post /w/:workspaceId/conversations/:id/reply', 'send this reply to the prospect now'],
  ['post /w/:workspaceId/conversations/:id/forward', 'forward this conversation by email'],
  ['post /w/:workspaceId/reply-suggestions/:id/approve', 'send this reply suggestion to the prospect'],
  ['post /w/:workspaceId/reply-templates/:id/approve', 'approve this template for automatic replies'],
  ['post /w/:workspaceId/email-accounts/:id/resume', 'resume sending from this mailbox'],
  ['post /w/:workspaceId/email-accounts/:id/delivery-diagnostic', 'send a diagnostic email from this mailbox to itself'],
  ['post /w/:workspaceId/campaigns/:id/export-smartlead', 'push this campaign’s leads to Smartlead'],
  ['post /w/:workspaceId/campaigns/:id/test-email', 'send a test email to a workspace member’s own address'],
  ['post /w/:workspaceId/email-accounts/smtp', 'connect this mailbox with the password given (it is tested, then stored encrypted) so campaigns can send from it'],
  ['post /w/:workspaceId/email-accounts/import', 'connect every mailbox in this sheet with the passwords in it (each is tested, then stored encrypted) so campaigns can send from them'],
  ['post /w/:workspaceId/privacy/requests', 'create a data export or erasure request; an erasure permanently deletes that person’s data'],
  ['post /w/:workspaceId/email-verification/bulk.csv', 'verify every address in this file (external verification providers may charge per address)'],
]);

const key = (method: string, path: string) => `${method.toLowerCase()} ${path}`;

function routeFor(method: string, template: string) {
  return routes.find((r) => r.method === method.toLowerCase() && r.path === template);
}

/** Workspace routes reachable through MCP: workspace auth, JSON in and out, not blocked. */
export function mcpRoutes(chatgpt = false) {
  if (chatgpt) return routes.filter((r) => chatgptAllows(r) && !r.raw && !r.prepare && !multipartRoute(r));
  return routes.filter((r) => r.auth === 'workspace' && r.path.startsWith('/w/:workspaceId') && !r.raw && !r.prepare && !r.aiOwnerOnly
    && !BLOCKED_TAGS.has(r.tag) && !BLOCKED_ROUTES.has(key(r.method, r.path)));
}

/** File downloads (sample sheets, CSV exports): raw GET workspace routes that are not blocked. */
export function downloadRoutes(chatgpt = false) {
  if (chatgpt) return routes.filter((r) => chatgptAllows(r) && r.method === 'get' && r.raw);
  return routes.filter((r) => r.auth === 'workspace' && r.method === 'get' && r.raw && r.path.startsWith('/w/:workspaceId') && !r.aiOwnerOnly
    && !BLOCKED_TAGS.has(r.tag) && !BLOCKED_ROUTES.has(key(r.method, r.path)));
}

export function gateOf(def: Pick<RouteDef, 'method' | 'path'>): Gate | null {
  const k = key(def.method, def.path);
  if (SEND_ROUTES.has(k)) return k.endsWith('/approve') && k.includes('/campaigns/') ? 'approve' : 'send';
  return def.method === 'delete' ? 'delete' : null;
}

function jsonSchemaOf(schema: z.ZodType | undefined) {
  if (!schema) return undefined;
  try {
    const out = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    delete out.$schema;
    return out;
  } catch {
    return { type: 'object', additionalProperties: true };
  }
}

/** Path parameters of a template other than the workspace, e.g. ["id"] for /w/:workspaceId/campaigns/:id. */
const pathParams = (template: string) => [...template.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]).filter((p) => p !== 'workspaceId');

/** Match a workspace-relative concrete path ("/campaigns/abc") to a route template. */
export function matchRoute(method: string, relPath: string, allowFiles = false, chatgpt = false) {
  const clean = `/${relPath.replace(/^\/+/, '').replace(/\?.*$/, '').replace(/\/+$/, '')}`;
  const parts = clean.split('/').filter(Boolean);
  // Literal segments beat parameters (".../import/template" before ".../:id").
  const candidates = (allowFiles ? downloadRoutes(chatgpt) : mcpRoutes(chatgpt)).filter((r) => r.method === method.toLowerCase()).map((r) => ({ r, tpl: r.path.replace(/^\/w\/:workspaceId/, '').split('/').filter(Boolean) }))
    .filter(({ tpl }) => tpl.length === parts.length && tpl.every((seg, i) => seg.startsWith(':') || seg === parts[i]))
    .sort((a, b) => b.tpl.filter((s) => !s.startsWith(':')).length - a.tpl.filter((s) => !s.startsWith(':')).length);
  const hit = candidates[0];
  if (!hit) return null;
  if (parts.some((p) => p === '..' || p === '.' || /[^A-Za-z0-9._~@:-]/.test(p))) return null;
  return { def: hit.r, path: `/${parts.join('/')}` };
}

// ---------------------------------------------------------------- loopback calls into the API

let loopback: Promise<string> | null = null;

/** A private listener on 127.0.0.1 for this process, so tools go through the normal middleware chain. */
function loopbackBase(app: Express) {
  loopback ??= new Promise<string>((resolve, reject) => {
    const server = http.createServer(app);
    server.on('error', (e) => { loopback = null; reject(e); });
    server.listen(0, '127.0.0.1', () => { server.unref(); resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); });
  });
  return loopback;
}

type Caller = { app: Express; authorization: string; workspaceId: string; clientIp: string; chatgpt?: boolean };

async function callApi(c: Caller, method: string, relPath: string, opts: { query?: Record<string, unknown>; body?: unknown; form?: FormData; binary?: boolean } = {}) {
  const url = new URL(`${await loopbackBase(c.app)}/api/v1/w/${c.workspaceId}${relPath}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const headers: Record<string, string> = { authorization: c.authorization, 'x-forwarded-for': c.clientIp, 'user-agent': 'outvexa-mcp' };
  if (c.chatgpt) headers[CHATGPT_INTERNAL_HEADER] = chatgptInternalToken;
  let body: string | FormData | undefined;
  if (opts.form) body = opts.form;
  else if (method.toLowerCase() !== 'get' && opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(c.chatgpt ? redactChatgptCredentials(opts.body, false, false) : opts.body); }
  const res = await fetch(url, { method: method.toUpperCase(), headers, body, redirect: 'manual' });
  if (opts.binary) return { status: res.status, data: null as unknown, bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') };
  const text = await res.text();
  let data: unknown = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  if (c.chatgpt) {
    if (res.status >= 400) {
      const code = (data as { error?: { code?: string } } | null)?.error?.code;
      data = { error: { code, message: 'Check the operation inputs, the workspace role and the current record state.' } };
    } else {
      data = redactChatgptCredentials(data, relPath === '/webhooks');
    }
  }
  return { status: res.status, data, bytes: undefined as Uint8Array | undefined, contentType: res.headers.get('content-type') };
}

// ---------------------------------------------------------------- tools

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean; structuredContent?: unknown };
type Tool = {
  name: string; title: string; description: string; inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (args: Record<string, unknown>, c: Caller) => Promise<ToolResult>;
};

const text = (value: unknown, isError = false): ToolResult => {
  let s = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  if (s.length > MAX_RESULT_CHARS) s = `${s.slice(0, MAX_RESULT_CHARS)}\n… (truncated; narrow the request with filters or paging)`;
  return { content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) };
};

function apiResult(r: { status: number; data: unknown }, fullDrafts = false): ToolResult {
  if (r.status >= 400) {
    const err = (r.data as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
    return text(`Outvexa refused this request (HTTP ${r.status}${err?.code ? `, ${err.code}` : ''}): ${err?.message ?? (typeof r.data === 'string' ? r.data.slice(0, 500) : 'unknown error')}${err?.details ? `\nDetails: ${JSON.stringify(err.details).slice(0, 2000)}` : ''}`, true);
  }
  if (fullDrafts) {
    const value = JSON.stringify(r.data ?? { ok: true });
    const page = r.data as { data?: unknown[] } | null;
    if (value.length > MAX_RESULT_CHARS && (page?.data?.length ?? 0) > 1) {
      return text('This draft page is too large to return intact. Retry with a smaller pageSize, or use leadId to retrieve one complete draft.', true);
    }
    return { content: [{ type: 'text', text: value }] };
  }
  return text(r.data ?? { ok: true });
}

function confirmNotice(gate: Gate, effect: string, def: RouteDef, relPath: string, chatgpt = false) {
  if (chatgpt && gate === 'delete' && def.path === '/w/:workspaceId/email-accounts/:id') {
    gate = 'disconnect';
    effect = 'disconnect this mailbox from Outvexa and pause its active sequence enrollments';
  }
  return text(`Not done yet: confirmation needed. This would ${effect} (${def.method.toUpperCase()} ${relPath}).\n`
    + `${gate === 'delete' ? 'Deleting cannot be undone. ' : ''}Tell the person exactly what will happen and ask them. Only if they clearly say yes, call this again with the same arguments plus confirm: true.`);
}

function effectOf(def: RouteDef) {
  return SEND_ROUTES.get(key(def.method, def.path)) ?? (def.method === 'delete' ? `delete it (${def.summary.toLowerCase()})` : def.summary);
}

/** A tool that wraps one API route; its input schema is generated from the route's own validation. */
function routeTool(name: string, title: string, method: RouteDef['method'], template: string, extra = ''): Tool | null {
  const def = routeFor(method, template);
  if (!def || !mcpRoutes().includes(def)) { logger.warn({ name, template }, 'mcp: route for tool not found'); return null; }
  const params = pathParams(def.path);
  const gate = gateOf(def);
  const properties: Record<string, unknown> = {};
  for (const p of params) properties[p] = { type: 'string', description: `The ${p === 'id' ? 'record' : p} id` };
  const q = jsonSchemaOf(def.query); if (q) properties.query = { ...q, description: 'Query parameters' };
  const b = jsonSchemaOf(def.body); if (b) properties.body = { ...b, description: 'Request body' };
  if (gate) properties.confirm = { type: 'boolean', description: 'Set to true only after the person has explicitly agreed in the conversation.' };
  const required = [...params, ...(b && def.body && !def.body.safeParse(undefined).success ? ['body'] : [])];
  return {
    name, title,
    description: `${def.summary}.${extra ? ` ${extra}` : ''}${gate ? ' Needs confirm: true after the person agrees.' : ''} [${def.method.toUpperCase()} ${def.path.replace('/w/:workspaceId', '')}; role ${def.role ?? 'VIEWER'}]`,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: def.method === 'get', destructiveHint: gate === 'delete' || gate === 'send', idempotentHint: def.method === 'get' || def.method === 'put', openWorldHint: gate === 'send' },
    run: async (args, c) => {
      let rel = def.path.replace('/w/:workspaceId', '');
      for (const p of params) {
        const v = String(args[p] ?? '');
        if (!/^[A-Za-z0-9._~@:-]{1,200}$/.test(v)) return text(`Missing or invalid "${p}".`, true);
        rel = rel.replace(`:${p}`, encodeURIComponent(v));
      }
      if (gate && args.confirm !== true) return confirmNotice(gate, effectOf(def), def, rel, c.chatgpt);
      return apiResult(await callApi(c, def.method, rel, { query: args.query as Record<string, unknown> | undefined, body: args.body }));
    },
  };
}

function genericTools(chatgpt: boolean): Tool[] {
  return [
    {
      name: 'list_api_operations', title: 'List Outvexa API operations',
      description: 'Search every workspace operation available through this connector (method, path, summary, minimum role). Use it to find an operation that has no dedicated tool, then describe_api_operation and call_api.',
      inputSchema: { type: 'object', properties: { search: { type: 'string', description: 'Words to match in the path, tag or summary' }, ...(chatgpt ? { offset: { type: 'integer', minimum: 0, description: 'Offset from the previous page’s nextOffset' } } : {}) }, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true },
      run: async (args) => {
        const words = String(args.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const jsonRoutes = mcpRoutes(chatgpt);
        const catalog = chatgpt ? [...jsonRoutes, ...downloadRoutes(true)] : jsonRoutes;
        const list = catalog.filter((r) => words.every((w) => `${r.path} ${r.tag} ${r.summary}`.toLowerCase().includes(w)))
          .map((r) => ({ method: r.method.toUpperCase(), path: r.path.replace('/w/:workspaceId', '') || '/', tag: r.tag, summary: r.summary, role: r.role ?? 'VIEWER', needsConfirm: !!gateOf(r), ...(chatgpt ? { tool: r.raw ? 'download_file' : 'call_api' } : {}) }));
        if (!chatgpt) return text({ count: list.length, operations: list.slice(0, 150) });
        const offset = typeof args.offset === 'number' && Number.isSafeInteger(args.offset) ? Math.max(args.offset, 0) : 0;
        const end = offset + 75;
        return text({ count: list.length, operations: list.slice(offset, end), nextOffset: end < list.length ? end : null });
      },
    },
    {
      name: 'describe_api_operation', title: 'Describe an API operation',
      description: 'Show the exact query and body JSON schema of one operation from list_api_operations.',
      inputSchema: { type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string', description: 'Template path from list_api_operations, e.g. /campaigns/:id' } }, required: ['method', 'path'], additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true },
      run: async (args) => {
        const def = routeFor(String(args.method), `/w/:workspaceId${String(args.path).replace(/\/+$/, '')}`);
        if (!def || !(mcpRoutes(chatgpt).includes(def) || (chatgpt && downloadRoutes(true).includes(def)))) return text('No such operation is available through this connector. Use list_api_operations.', true);
        return text({ method: def.method.toUpperCase(), path: def.path.replace('/w/:workspaceId', '') || (chatgpt ? '/' : ''), summary: def.summary, role: def.role ?? 'VIEWER', needsConfirm: !!gateOf(def), query: jsonSchemaOf(def.query) ?? null, body: jsonSchemaOf(def.body) ?? null, ...(chatgpt ? { tool: def.raw ? 'download_file' : 'call_api' } : {}) });
      },
    },
    {
      name: 'call_api', title: 'Call an Outvexa API operation',
      description: 'Run any operation from list_api_operations with a concrete path (ids filled in), e.g. GET /campaigns/<id>/recipients. Operations that email prospects or delete need confirm: true after the person agrees.',
      inputSchema: { type: 'object', properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string', description: 'Workspace-relative path with real ids, e.g. /campaigns/3f…/pause' },
        query: { type: 'object', additionalProperties: true }, body: { description: 'JSON body, as described by describe_api_operation' },
        confirm: { type: 'boolean', description: 'Set to true only after the person has explicitly agreed in the conversation.' },
      }, required: ['method', 'path'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      run: async (args, c) => {
        const hit = matchRoute(String(args.method), String(args.path ?? ''), false, chatgpt);
        if (!hit) return text('That operation is not available through this connector (unknown, blocked for safety, or a file upload/download). Use list_api_operations.', true);
        const gate = gateOf(hit.def);
        if (gate && args.confirm !== true) return confirmNotice(gate, effectOf(hit.def), hit.def, hit.path, c.chatgpt);
        return apiResult(await callApi(c, hit.def.method, hit.path, { query: args.query as Record<string, unknown> | undefined, body: args.body }), (hit.def.method === 'get' && hit.def.path.endsWith('/claude-emails'))
          || (hit.def.method === 'put' && hit.def.path.endsWith('/claude-emails/:leadId')));
      },
    },
    {
      name: 'upload_leads_csv', title: 'Upload leads (CSV)',
      description: 'Upload leads as CSV text (first row = headers, e.g. email,first_name,last_name,company,title,website). Returns an import id, the detected columns and a suggested column mapping. Then call start_lead_import with that id and mapping (and a list), and get_lead_import to follow progress.',
      inputSchema: { type: 'object', properties: { csv: { type: 'string', description: 'CSV text, UTF-8, at most about 5 MB' }, filename: { type: 'string', description: 'Name to show for this import, e.g. dentists-texas.csv' } }, required: ['csv'], additionalProperties: false },
      annotations: { readOnlyHint: false, idempotentHint: false },
      run: async (args, c) => {
        const csv = String(args.csv ?? '');
        if (!csv.trim() || !csv.includes('\n')) return text('Provide CSV text with a header row and at least one lead row.', true);
        if (csv.length > 5_000_000) return text('This CSV is too large for one upload; split it into parts under 5 MB.', true);
        const name = String(args.filename ?? 'leads.csv').replace(/[^\w .-]/g, '_').slice(0, 100) || 'leads.csv';
        const form = new FormData();
        form.append('file', new Blob([csv], { type: 'text/csv' }), name.endsWith('.csv') ? name : `${name}.csv`);
        return apiResult(await callApi(c, 'post', '/imports', { form }));
      },
    },
  ];
}

// ---------------------------------------------------------------- files

/** Every place Outvexa accepts a file. The tool sends the file exactly as the app's own upload form does. */
const UPLOADS: Array<{ path: string; field: 'file' | 'files'; title: string; fields?: string; confirm?: boolean }> = [
  { path: '/imports', field: 'file', title: 'Lead list (CSV). Returns the import id, detected columns and a suggested mapping; then call start_lead_import.' },
  { path: '/email-sequence-uploads/preview', field: 'file', title: 'Read the column headers of a pre-written email sheet (CSV), to build its mapping.' },
  { path: '/email-sequence-uploads', field: 'file', title: 'Import a pre-written email sheet (CSV) as an uploaded sequence set.', fields: 'mapping: JSON text mapping each email-sheet column name (see the preview) to its 0-based column index' },
  { path: '/email-accounts/import', field: 'file', title: 'Connect many SMTP/IMAP mailboxes from a CSV/Excel sheet (columns Email, Password, Sender name, Daily limit, optional server columns). Returns an import id; follow it with GET /email-accounts/import/<id>.', fields: 'preset: hostinger (default) or custom', confirm: true },
  { path: '/domains/import', field: 'file', title: 'Add many sending domains from a CSV/Excel sheet (Domain, optional Registrar, Expiry date, Auto renew).' },
  { path: '/suppressions/import', field: 'file', title: 'Add addresses or @domains to the do-not-contact list (CSV, first column).' },
  { path: '/email-verification/bulk.csv', field: 'file', title: 'Verify every address in a CSV in the background.', fields: 'emailColumn (header name), hasHeader: true|false', confirm: true },
  { path: '/ai-studio/imports', field: 'files', title: 'Upload knowledge files (Outreach Brain workbook, PDFs, documents) for review before they are applied.' },
  { path: '/ai-studio/documents', field: 'file', title: 'Add a knowledge document (.txt .md .csv .json .html, up to 5 MB).', fields: 'title' },
];

const MIME: Record<string, string> = { csv: 'text/csv', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', txt: 'text/plain', md: 'text/markdown', json: 'application/json', html: 'text/html', pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };

function multipartRoute(route: RouteDef) {
  return route.method === 'post' && UPLOADS.some((upload) => route.path === '/w/:workspaceId' + upload.path);
}

function fileTools(chatgpt: boolean): Tool[] {
  const uploads = chatgpt ? UPLOADS.filter((u) => {
    const route = routeFor('post', '/w/:workspaceId' + u.path);
    return route && chatgptAllows(route);
  }) : UPLOADS;
  return [
    {
      name: 'list_uploads', title: 'Where files can be uploaded',
      description: 'List every Outvexa upload that upload_file can send a file to, with the extra fields each one takes.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true },
      run: async () => text(uploads.map((u) => ({ path: u.path, what: u.title, fields: u.fields ?? null, needsConfirm: !!u.confirm }))),
    },
    {
      name: 'upload_file', title: 'Upload a file to Outvexa',
      description: chatgpt ? 'Upload a file to a destination shown in list_uploads. Send text files as text and binary files as base64.' : 'Send a file to one of the uploads from list_uploads: lead CSVs, pre-written email sheets, mailbox and domain sheets, suppression lists, knowledge files. Give text files as text, binary files (.xlsx, .pdf, .docx) as base64. Mailbox sheets and bulk verification need confirm: true after the person agrees.',
      inputSchema: { type: 'object', properties: {
        path: { type: 'string', enum: uploads.map((u) => u.path), description: 'Which upload (see list_uploads)' },
        filename: { type: 'string', description: 'File name with extension, e.g. mailboxes.xlsx or dentists.csv' },
        content: { type: 'string', description: 'The file content: plain text, or base64 when encoding is base64' },
        encoding: { type: 'string', enum: ['text', 'base64'], default: 'text' },
        fields: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra form fields this upload takes (see list_uploads)' },
        confirm: { type: 'boolean', description: 'Set to true only after the person has explicitly agreed in the conversation.' },
      }, required: ['path', 'filename', 'content'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: async (args, c) => {
        const u = uploads.find((x) => x.path === args.path);
        if (!u) return text('Unknown upload. Use list_uploads.', true);
        if (u.confirm && args.confirm !== true) {
          const effect = SEND_ROUTES.get(`post /w/:workspaceId${u.path}`) ?? u.title;
          return text(`Not done yet: confirmation needed. This would ${effect}.\nTell the person exactly what will happen and ask them. Only if they clearly say yes, call this again with the same arguments plus confirm: true.`);
        }
        const name = String(args.filename ?? '').replace(/[^\w .()-]/g, '_').slice(0, 120);
        if (!/\.[A-Za-z0-9]{2,5}$/.test(name)) return text('filename needs an extension, e.g. leads.csv or mailboxes.xlsx', true);
        const raw = String(args.content ?? '');
        const bytes = args.encoding === 'base64' ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
        if (!bytes.length) return text('The file is empty.', true);
        if (bytes.length > 20 * 1024 * 1024) return text('The file is larger than 20 MB; split it into parts.', true);
        const ext = name.split('.').pop()!.toLowerCase();
        const form = new FormData();
        for (const [k, v] of Object.entries((args.fields ?? {}) as Record<string, unknown>)) if (typeof v === 'string' && k.length < 50) form.append(k, v);
        form.append(u.field, new Blob([new Uint8Array(bytes)], { type: MIME[ext] ?? 'application/octet-stream' }), name);
        return apiResult(await callApi(c, 'post', u.path, { form }));
      },
    },
    {
      name: 'download_file', title: 'Download a file from Outvexa',
      description: chatgpt ? 'Download a workspace export, attachment, or template by API path, for example /leads/export. For chunked results, pass nextOffset to retrieve the rest.' : 'Fetch a sample sheet or export, e.g. /email-accounts/import/template?preset=hostinger&format=csv, /domains/import/template?format=csv, /leads/export, /analytics/sent/export, /suppressions/export. Text files come back as text; other files as base64. Use list_api_operations with "export" or "template" to find more.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative path' }, query: { type: 'object', additionalProperties: true }, ...(chatgpt ? { offset: { type: 'integer', minimum: 0, description: 'Byte offset from the previous chunk’s nextOffset' } } : {}) }, required: ['path'], additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true },
      run: async (args, c) => {
        const rel = String(args.path ?? '').replace(/\?.*$/, '');
        const hit = matchRoute('get', rel, true, chatgpt);
        if (!hit) return text('That download is not available through this connector. Use list_api_operations with "export" or "template".', true);
        const inline = Object.fromEntries(new URLSearchParams(String(args.path ?? '').split('?')[1] ?? ''));
        const r = await callApi(c, 'get', hit.path, { query: { ...inline, ...((args.query ?? {}) as Record<string, unknown>) }, binary: true });
        if (r.status >= 400) return apiResult({ status: r.status, data: (() => { try { return JSON.parse(Buffer.from(r.bytes!).toString('utf8')); } catch { return null; } })() });
        const type = r.contentType ?? '';
        const buf = Buffer.from(r.bytes!);
        const isText = /^(text\/|application\/(json|csv))/.test(type);
        if (buf.length > 5 * 1024 * 1024) return text(`The file is ${Math.round(buf.length / 1024)} KB, too large to return here; narrow it with filters.`, true);
        if (chatgpt) {
          const safe = /^application\/json/.test(type)
            ? Buffer.from(JSON.stringify(redactChatgptCredentials(JSON.parse(buf.toString('utf8')))))
            : buf;
          if (args.offset === undefined && isText && safe.length < MAX_RESULT_CHARS) return text(safe.toString('utf8'));
          const offset = args.offset ?? 0;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > safe.length) {
            return text('Invalid download offset. Use nextOffset from the previous response.', true);
          }
          const end = Math.min(offset + 32 * 1024, safe.length);
          return text({
            contentType: type, encoding: 'base64', content: safe.subarray(offset, end).toString('base64'),
            offset, nextOffset: end < safe.length ? end : null,
          });
        }
        return text(isText ? buf.toString('utf8') : `Binary file (${type || 'unknown type'}, ${buf.length} bytes), base64:\n${buf.toString('base64')}`);
      },
    },
  ];
}

const toolCache = new Map<boolean, Tool[]>();

export function mcpTools(chatgpt = false): Tool[] {
  const cached = toolCache.get(chatgpt);
  if (cached) return cached;
  const t = (name: string, title: string, method: RouteDef['method'], path: string, extra = '') => routeTool(name, title, method, `/w/:workspaceId${path}`, extra);
  const curated = [
    // Monitor
    t('get_dashboard', 'Dashboard', 'get', '/dashboard', 'Today’s counters, items needing attention and setup status.'),
    t('get_performance_report', 'Performance report', 'get', '/analytics/report', 'Sends, replies, positive replies, bounces with previous-period comparison, breakdowns by campaign, mailbox and step, and why prospects were held. Filter with query.days or from/to, campaignIds, mailboxIds.'),
    t('list_sent_emails', 'Sent emails', 'get', '/analytics/sent', 'Search sent emails and their outcomes.'),
    t('list_campaigns', 'Campaigns', 'get', '/campaigns'),
    t('get_campaign', 'Campaign details', 'get', '/campaigns/:id', 'Includes sequence steps, campaign settings, selected lists and services, plus workspace writing instructions used when drafting.'),
    t('get_campaign_diagnostics', 'Campaign diagnostics', 'get', '/campaigns/:id/diagnostics', 'Use this when a campaign is not sending: it shows what the scheduler is waiting on.'),
    t('get_campaign_activity', 'Campaign activity', 'get', '/campaigns/:id/activity'),
    t('get_step_performance', 'Step performance', 'get', '/campaigns/:id/steps'),
    t('list_campaign_recipients', 'Campaign recipients', 'get', '/campaigns/:id/recipients'),
    t('get_claude_prospects', 'Prospects for Claude-written emails', 'get', '/campaigns/:id/claude-prospects', 'Claude-written campaigns only. Compact, cursor-paged list (pass nextAfter as after) of sendable leads that still need emails, plus the campaign writingPrompt and step timing. Excludes unverified, contacted, suppressed and other-campaign leads. No AI call, no writing.'),
    t('save_claude_emails', 'Save Claude-written emails', 'post', '/campaigns/:id/claude-emails', 'Claude-written campaigns only. Saves finished per-lead emails (1-4 steps each, up to 50 leads per call). Never sends, never invokes Outvexa AI and never invalidates approval. Leads that are not sendable are skipped; panel edits are preserved unless force: true.'),
    t('get_claude_progress', 'Claude-written email progress', 'get', '/campaigns/:id/claude-progress', 'Counts of list members and leads that already have Claude-written emails.'),
    t('set_writing_prompt', 'Save campaign writing prompt', 'put', '/campaigns/:id/writing-prompt', 'Stores the prompt Claude should follow for this campaign. Does not affect approval.'),
    t('get_campaign_prospects', 'Campaign prospects for external personalization', 'get', '/campaigns/:id/external-prospects', 'Use page/pageSize to retrieve prospects in manageable batches. Includes stable enrollment and lead ids, available profile fields, existing draft states, and research evidence. No writing or AI call occurs.'),
    t('list_personalizations', 'AI drafts for a campaign', 'get', '/campaigns/:id/personalizations', 'Generated emails per prospect with status, quality checks and hold reasons.'),
    t('get_prospect_drafts', 'One prospect’s drafts', 'get', '/campaigns/:id/personalizations/lead/:leadId', 'Research, evidence, every step’s draft and warnings for one prospect.'),
    t('get_campaign_personalization_progress', 'External draft progress', 'get', '/campaigns/:id/external-personalization-progress', 'Counts externally saved drafts and drafts requiring attention.'),
    t('preview_email', 'Preview an email', 'get', '/campaigns/:id/preview'),
    t('list_conversations', 'Inbox conversations', 'get', '/conversations', 'Replies from prospects. Filter to find ones that need an answer.'),
    t('get_conversation', 'Conversation', 'get', '/conversations/:id'),
    t('list_reply_suggestions', 'Reply suggestions', 'get', '/reply-suggestions'),
    t('list_mailboxes', 'Mailboxes', 'get', '/email-accounts', 'Connected mailboxes with today’s usage, limits and health.'),
    t('list_domains', 'Domains', 'get', '/domains'),
    t('search_leads', 'Search leads', 'get', '/leads'),
    t('get_lead', 'Lead profile', 'get', '/leads/:id'),
    t('list_lead_lists', 'Lead lists', 'get', '/lists'),
    t('get_lead_import', 'Lead import progress', 'get', '/imports/:id'),
    t('list_services', 'Services', 'get', '/ai-studio/services', 'The agency services and approved versions campaigns can pitch.'),
    // Set up
    t('create_campaign', 'Create campaign', 'post', '/campaigns', 'Creates a DRAFT; nothing is sent.'),
    t('update_campaign', 'Update campaign settings', 'patch', '/campaigns/:id', 'Limits, schedule, review mode, safety stops. Invalidates approval.'),
    t('set_campaign_sequence', 'Set email sequence', 'put', '/campaigns/:id/sequence', 'Steps, delays and A/B variants. Invalidates approval.'),
    t('set_campaign_lists', 'Set target lists', 'put', '/campaigns/:id/lists'),
    t('set_campaign_mailboxes', 'Set sending mailboxes', 'put', '/campaigns/:id/accounts'),
    t('set_campaign_services', 'Set campaign services', 'put', '/campaigns/:id/services'),
    t('set_campaign_ai', 'Set campaign AI settings', 'put', '/campaigns/:id/ai'),
    t('duplicate_campaign', 'Duplicate campaign', 'post', '/campaigns/:id/duplicate'),
    t('create_lead_list', 'Create lead list', 'post', '/lists'),
    t('create_lead', 'Create lead', 'post', '/leads'),
    t('start_lead_import', 'Start lead import', 'post', '/imports/:id/start', 'Use after upload_leads_csv, with its suggested mapping.'),
    t('estimate_ai_drafts', 'Estimate AI draft cost', 'post', '/campaigns/:id/personalizations/estimate'),
    t('generate_ai_drafts', 'Generate AI drafts', 'post', '/campaigns/:id/personalizations/batches', 'Queues AI research and writing for the campaign’s prospects (costs money; estimate first). Nothing is sent.'),
    t('edit_draft', 'Edit a draft', 'patch', '/personalizations/:pid'),
    t('upsert_campaign_personalized_drafts', 'Save externally written campaign drafts', 'post', '/campaigns/:id/external-personalized-drafts', 'Stores subject/body written by the connected AI client. Supports 1–50 drafts, per-prospect results and retries. Existing manually edited or approved drafts are preserved unless that individual draft explicitly sets force: true. This operation never invokes AI, approves content, changes campaign state, or sends email.'),
    // Act
    t('validate_campaign', 'Validate campaign', 'post', '/campaigns/:id/validate', 'Checks everything needed to send and previews eligible recipients.'),
    t('submit_campaign', 'Submit for approval', 'post', '/campaigns/:id/submit'),
    t('approve_campaign', 'Approve campaign', 'post', '/campaigns/:id/approve'),
    t('prepare_campaign', 'Prepare campaign (no sending)', 'post', '/campaigns/:id/prepare', 'Runs AI research and drafting with delivery switched off.'),
    t('start_campaign', 'Start or resume campaign', 'post', '/campaigns/:id/start'),
    t('pause_campaign', 'Pause campaign', 'post', '/campaigns/:id/pause'),
    t('send_test_email', 'Send test email', 'post', '/campaigns/:id/test-email'),
    t('approve_drafts', 'Approve drafts', 'post', '/personalizations/approve'),
    t('review_email', 'Approve or reject an email awaiting review', 'post', '/outbound/:id/review'),
    t('stop_prospect', 'Stop one prospect’s sequence', 'post', '/enrollments/:id/stop'),
    t('update_conversation', 'Update conversation', 'patch', '/conversations/:id', 'Mark read, change status or labels.'),
    t('draft_reply', 'Draft a reply (not sent)', 'post', '/conversations/:id/draft'),
    t('send_reply', 'Send a reply', 'post', '/conversations/:id/reply'),
    t('approve_reply_suggestion', 'Send a reply suggestion', 'post', '/reply-suggestions/:id/approve'),
    t('dismiss_reply_suggestion', 'Dismiss a reply suggestion', 'post', '/reply-suggestions/:id/dismiss'),
    t('pause_mailbox', 'Pause mailbox', 'post', '/email-accounts/:id/pause'),
    t('resume_mailbox', 'Resume mailbox', 'post', '/email-accounts/:id/resume'),
    chatgpt ? t('remove_mailbox', 'Remove a connected mailbox', 'delete', '/email-accounts/:id',
      'Find the mailbox by email with list_mailboxes. Disconnects it from Outvexa and pauses its active sequence enrollments. The mailbox itself and its history are retained.') : null,
  ].filter((x): x is Tool => !!x);
  const tools = [...curated, ...genericTools(chatgpt), ...fileTools(chatgpt)];
  toolCache.set(chatgpt, tools);
  return tools;
}

// ---------------------------------------------------------------- JSON-RPC over HTTP

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
const rpcError = (id: RpcRequest['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handleMessage(msg: RpcRequest, c: Caller) {
  const id = msg.id;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(id, -32600, 'Invalid request');
  if (id === undefined) return null; // notifications (initialized, cancelled …) need no answer
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '');
      return { jsonrpc: '2.0', id, result: {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : LATEST_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'outvexa', title: 'Outvexa', version: '1.0.0' },
        instructions: c.chatgpt ? CHATGPT_INSTRUCTIONS : INSTRUCTIONS,
      } };
    }
    case 'ping': return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: mcpTools(c.chatgpt).map(({ run: _run, ...tool }) => tool) } };
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const tool = mcpTools(c.chatgpt).find((x) => x.name === name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof args !== 'object' || Array.isArray(args)) return rpcError(id, -32602, 'Arguments must be an object');
      try {
        return { jsonrpc: '2.0', id, result: await tool.run(args, c) };
      } catch (error) {
        logger.error({ tool: name, err: (error as Error).message }, 'mcp tool failed');
        return { jsonrpc: '2.0', id, result: text(`The tool failed: ${(error as Error).message.slice(0, 300)}`, true) };
      }
    }
    case 'resources/list': return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'prompts/list': return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default: return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export function mountMcp(app: Express) {
  mountMcpEndpoint(app, MCP_PATH, false);
  mountMcpEndpoint(app, CHATGPT_MCP_PATH, true);
}

function mountMcpEndpoint(app: Express, path: string, chatgpt: boolean) {
  const reject = (res: Response, status: number, message: string) => { res.status(status).json(rpcError(null, -32000, message)); };
  app.get(path, (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).json(rpcError(null, -32000, 'This MCP server answers POST requests only (no event stream).')); });
  app.delete(path, (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).end(); });
  app.post(path, async (req: Request, res: Response) => {
    try {
      const auth = res.locals.auth as { apiKeyWorkspaceId: string | null; apiKeyScopes?: string[] } | undefined;
      const authorization = String(req.headers.authorization ?? '');
      // Only API keys: a browser session must never be able to drive this endpoint.
      if (!auth?.apiKeyWorkspaceId || !authorization.startsWith('Bearer emn_') || Boolean(auth.apiKeyScopes?.includes(CHATGPT_SCOPE)) !== chatgpt) {
        // Points OAuth-capable clients (Claude custom connectors) at the sign-in flow in ./oauth.ts.
        res.setHeader('WWW-Authenticate', `Bearer realm="outvexa", resource_metadata="${new URL(process.env.APP_URL ?? 'http://localhost:3000').origin}/.well-known/oauth-protected-resource${path}"`);
        return reject(res, 401, 'Sign in to Outvexa, or send a workspace API key as "Authorization: Bearer emn_…" (Settings → API keys).');
      }
      // DNS-rebinding protection: requests from browsers carry an Origin; allow only the app's own.
      const origin = req.headers.origin;
      if (origin && origin !== new URL(process.env.APP_URL ?? 'http://localhost:3000').origin) return reject(res, 403, 'Cross-origin requests are not allowed');
      const limit = await rateLimit(`mcp:${authorization.slice(7, 20)}`, 240, 60);
      if (!limit.allowed) return reject(res, 429, 'Too many requests, slow down');

      const c: Caller = { app, authorization, workspaceId: auth.apiKeyWorkspaceId, clientIp: req.ip ?? '127.0.0.1', chatgpt };
      const body = req.body as RpcRequest | RpcRequest[] | undefined;
      if (!body || typeof body !== 'object') { res.status(400).json(rpcError(null, -32700, 'Parse error: send a JSON-RPC message')); return; }
      if (Array.isArray(body)) {
        if (!body.length || body.length > 20) { res.status(400).json(rpcError(null, -32600, 'Send between 1 and 20 messages')); return; }
        const out = (await Promise.all(body.map((m) => handleMessage(m, c)))).filter(Boolean);
        if (!out.length) { res.status(202).end(); return; }
        res.json(out); return;
      }
      const out = await handleMessage(body, c);
      if (!out) { res.status(202).end(); return; }
      res.json(out);
    } catch (error) {
      logger.error({ err: (error as Error).message }, 'mcp request failed');
      if (!res.headersSent) reject(res, 500, 'Internal error');
    }
  });
}
