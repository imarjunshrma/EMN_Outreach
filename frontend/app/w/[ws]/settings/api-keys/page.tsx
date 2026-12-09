'use client';

import { useEffect, useState } from 'react';
import { useWsMutation, useWsQuery } from '@/lib/hooks';
import { fmtDate } from '@/lib/format';
import { ROLES } from '@/lib/constants';
import { Badge, Button, Card, ConfirmButton, Empty, Field, Input, Notice, PageHeader, QueryView, Select, Table } from '@/components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */
export default function ApiKeys() {
  const q = useWsQuery<any[]>('/api-keys');
  const [f, setF] = useState({ name: '', role: 'MEMBER', expiresInDays: '', scopes: '' });
  const [token, setToken] = useState<string | null>(null);
  const create = useWsMutation(() => ({ path: '/api-keys', body: { name: f.name, role: f.role, expiresInDays: f.expiresInDays ? Number(f.expiresInDays) : undefined, scopes: f.scopes.trim() ? f.scopes.split(/[\s,]+/).filter(Boolean) : undefined } }), { onSuccess: (r: any) => { setToken(r.token); setF({ ...f, name: '', scopes: '' }); } });
  const revoke = useWsMutation<string>((id) => ({ path: `/api-keys/${id}`, method: 'DELETE' }), { success: 'Revoked' });
  return (
    <>
      <PageHeader title="API keys" subtitle="Keys let other systems call the Outvexa API (Authorization: Bearer emn_…). A key acts with the role you give it, only inside this workspace. See API_DOCUMENTATION.md and /api/v1/openapi.json." />
      {token && <div className="mb-4"><Notice kind="warning"><b>Copy this key now — it will not be shown again:</b><div className="mt-1 break-all rounded bg-white p-2 font-mono text-xs">{token}</div><Button variant="secondary" className="mt-2" onClick={() => { void navigator.clipboard.writeText(token); }}>Copy</Button> <Button variant="ghost" onClick={() => setToken(null)}>Done</Button></Notice></div>}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Create key">
          <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Zapier" /></Field>
          <Field label="Role"><Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })} options={ROLES.filter((r) => r !== 'OWNER')} /></Field>
          <Field label="Scopes (optional)" hint="Limit the key further than its role, e.g. leads:read campaigns:write. Format <area>:read|write, *:read or *. Blank = everything the role allows."><Input value={f.scopes} onChange={(e) => setF({ ...f, scopes: e.target.value })} placeholder="leads:read inbox:read" /></Field>
          <Field label="Expires in days (optional)"><Input type="number" value={f.expiresInDays} onChange={(e) => setF({ ...f, expiresInDays: e.target.value })} /></Field>
          <Button className="mt-3" disabled={!f.name.trim()} loading={create.isPending} onClick={() => create.mutate()}>Create key</Button>
        </Card>
        <div className="lg:col-span-2"><QueryView q={q} isEmpty={(d) => d.length === 0} empty={<Empty title="No API keys" />}>
          {(rows) => <div className="card p-2"><Table head={['Name', 'Prefix', 'Role', 'Scopes', 'Last used', 'Expires', 'Status', '']}>{rows.map((k) => <tr key={k.id}><td className="td">{k.name}</td><td className="td font-mono text-xs">emn_{k.prefix}_…</td><td className="td"><Badge>{k.role}</Badge></td><td className="td text-xs">{k.scopes?.length ? k.scopes.join(' ') : 'all (role)'}</td><td className="td text-xs">{fmtDate(k.lastUsedAt)}</td><td className="td text-xs">{fmtDate(k.expiresAt)}</td><td className="td">{k.revokedAt ? <Badge color="red">revoked</Badge> : <Badge color="green">active</Badge>}</td><td className="td">{!k.revokedAt && <ConfirmButton variant="ghost" confirm="Revoke this key?" onConfirm={() => revoke.mutate(k.id)}>Revoke</ConfirmButton>}</td></tr>)}</Table></div>}
        </QueryView></div>
      </div>
      <ClaudeConnector />
      <ChatGptConnector />
    </>
  );
}

/** How to connect Claude (or any MCP client) to this workspace with an API key. */
function ClaudeConnector() {
  const [url, setUrl] = useState('');
  useEffect(() => { setUrl(`${window.location.origin}/api/v1/mcp`); }, []);
  return (
    <div className="mt-6">
      <Card title="Connect Claude">
        <p className="text-sm text-slate-700">Claude can monitor this workspace, set up campaigns and handle replies through a custom connector. It acts with the access level you grant, every action is in the audit log, and anything that emails prospects, connects mailboxes or deletes data needs your yes in the chat first. API keys, your team, billing and provider keys are never reachable.</p>
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-slate-700">
          <li>In Claude, open <b>Settings → Connectors → Add custom connector</b>.</li>
          <li>Name it <b>Outvexa</b> and enter this server URL, then save:<div className="mt-1 flex items-center gap-2"><code className="break-all rounded bg-slate-100 px-2 py-1 text-xs">{url}</code><Button variant="secondary" onClick={() => void navigator.clipboard?.writeText(url)}>Copy</Button></div></li>
          <li>Click <b>Connect</b>. You come back here to sign in, pick the workspace and an access level (<b>Everything</b> lets Claude also connect mailboxes and domains and manage services), and allow it.</li>
          <li>Ask Claude something like “How are my Outvexa campaigns doing this week?”</li>
        </ol>
        <p className="mt-3 text-xs text-slate-500">Each connection appears above as a “(connector)” key; revoke it to disconnect. Without the sign-in step (Claude Code, or a Claude organization with request headers): create a key here and send it as <code className="rounded bg-slate-100 px-1">Authorization: Bearer emn_…</code>, e.g. <code className="rounded bg-slate-100 px-1">claude mcp add --transport http outvexa {url || '<url>'} --header "Authorization: Bearer emn_…"</code></p>
      </Card>
    </div>
  );
}


function ChatGptConnector() {
  const [origin, setOrigin] = useState('');
  useEffect(() => { setOrigin(window.location.origin); }, []);
  const path = '/api/v1/mcp/chatgpt';
  const url = `${origin}${path}`;
  return (
    <div className="mt-6">
      <Card title="Connect ChatGPT">
        <p className="text-sm text-slate-700">Connect from ChatGPT web in a Business, Enterprise or Edu workspace with permission to add custom MCP servers. Outvexa uses the workspace role you grant and excludes access to API keys and credentials.</p>
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-slate-700">
          <li>In ChatGPT, open <b>Plugins → + → Add custom MCP server</b>.</li>
          <li>Name it <b>Outvexa</b> and enter this server URL.
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <code className="break-all rounded bg-slate-100 px-2 py-1 text-xs">{url}</code>
              <Button variant="secondary" disabled={!origin} onClick={() => void navigator.clipboard?.writeText(url)}>Copy URL</Button>
            </div>
          </li>
          <li>Choose <b>OAuth</b>. If asked how to register the client, select <b>Dynamic Client Registration (DCR)</b>, then create the plugin.</li>
          <li>Sign in to Outvexa, select your workspace and approve access. Choose <b>Owner</b> if available and you want the broadest workspace access.</li>
          <li>Install the plugin, select <b>@Outvexa</b> in a new chat and ask “List my active Outvexa campaigns.”</li>
        </ol>
        <p className="mt-3 text-xs text-slate-500">If ChatGPT can’t connect, open <a className="underline" href={`/.well-known/oauth-protected-resource${path}`} target="_blank" rel="noreferrer">the OAuth discovery URL</a>. It should show JSON. A 404 means the deployment or reverse proxy needs checking. To disconnect ChatGPT, revoke its connector entry above.</p>
      </Card>
    </div>
  );
}
