'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, describeError } from '@/lib/api';
import { AuthShell } from '@/components/auth-shell';
import { Button, Field, Loading, Notice, Select } from '@/components/ui';

type Context = { clientName: string; redirectHost: string; workspaces: Array<{ id: string; name: string; organizationName: string; role: string }>; roles: string[]; chatgpt?: boolean };

const ROLE_TEXT: Record<string, string> = {
  ADMIN: 'Everything: also mailboxes, domains, services and knowledge (recommended to run Outvexa from Claude)',
  MANAGER: 'Campaigns: set up, approve and start campaigns, handle replies',
  MEMBER: 'Set up campaigns and handle replies, but not approve or start them',
  VIEWER: 'Read only: dashboards, campaigns and replies',
};
const RANK: Record<string, number> = { OWNER: 5, ADMIN: 4, MANAGER: 3, MEMBER: 2, VIEWER: 1 };
/** The highest access level available for this connection and workspace. */
const topRole = (own: string, chatgpt?: boolean) => chatgpt && own === 'OWNER' ? 'OWNER' : (RANK[own] >= RANK.ADMIN ? 'ADMIN' : own === 'MANAGER' ? 'MANAGER' : own === 'MEMBER' ? 'MEMBER' : 'VIEWER');

/** Approval page for an app (such as Claude) asking to connect to Outvexa through the MCP connector. */
export default function AuthorizePage() {
  return <Suspense fallback={<Loading />}><Authorize /></Suspense>;
}

function Authorize() {
  const params = useSearchParams();
  const [ctx, setCtx] = useState<Context | null>(null);
  const [error, setError] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [role, setRole] = useState('ADMIN');
  const [busy, setBusy] = useState(false);
  const request = Object.fromEntries(['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']
    .map((k) => [k, params.get(k) ?? undefined]).filter(([, v]) => v !== undefined));

  useEffect(() => {
    (async () => {
      const res = await fetch(`/api/v1/oauth/authorize/context?${params.toString()}`, { credentials: 'same-origin' });
      if (res.status === 401) { window.location.href = `/login?next=${encodeURIComponent(`/oauth/authorize?${params.toString()}`)}`; return; }
      const data = await res.json().catch(() => null);
      if (!res.ok) { setError(data?.error?.message ?? 'This connection request is not valid. Start again from Claude.'); return; }
      setCtx(data as Context);
      const first = (data as Context).workspaces[0];
      if (first) { setWorkspaceId(first.id); setRole(topRole(first.role, (data as Context).chatgpt)); }
    })().catch(() => setError('Could not load this request. Check your connection and try again.'));
  }, [params]);

  async function decide(approve: boolean) {
    setBusy(true); setError('');
    try {
      const r = await api<{ redirect: string }>('/oauth/authorize', { body: { ...request, approve, workspaceId: approve ? workspaceId : undefined, role: approve ? role : undefined } });
      window.location.href = r.redirect;
    } catch (x) { setError(describeError(x)); setBusy(false); }
  }

  if (error && !ctx) return <AuthShell title="Connect to Outvexa"><Notice kind="danger">{error}</Notice></AuthShell>;
  if (!ctx) return <Loading />;
  const ws = ctx.workspaces.find((w) => w.id === workspaceId);
  const roles = ctx.roles.filter((r) => ws && RANK[ws.role] >= RANK[r]);
  return (
    <AuthShell title={`Connect ${ctx.clientName} to Outvexa`}>
      <div className="space-y-4">
        {ctx.chatgpt ? <p className="text-sm text-slate-700"><b>{ctx.clientName}</b> is requesting access to one Outvexa workspace. It can read workspace data and perform operations allowed by the role you select. Access to API keys and credentials is excluded.</p> : <p className="text-sm text-slate-700"><b>{ctx.clientName}</b> is asking to work in one of your workspaces. It will act with the access level you choose, everything it does is recorded in the audit log, and it must ask you in the chat before anything that emails prospects, connects mailboxes or deletes data. It can never manage API keys, your team, billing or provider keys.</p>}
        {error && <Notice kind="danger">{error}</Notice>}
        {ctx.workspaces.length === 0 ? <Notice kind="warning">You are not a member of any workspace you can connect.</Notice> : <>
          <Field label="Workspace"><Select value={workspaceId} onChange={(e) => { setWorkspaceId(e.target.value); const w = ctx.workspaces.find((x) => x.id === e.target.value); if (w) setRole(topRole(w.role, ctx.chatgpt)); }}
            options={ctx.workspaces.map((w) => ({ value: w.id, label: `${w.name} · ${w.organizationName}` }))} /></Field>
          <Field label="Access level" hint="Limited to your own role in this workspace."><Select value={role} onChange={(e) => setRole(e.target.value)} options={roles.map((r) => ({ value: r, label: ctx.chatgpt && r === 'OWNER' ? 'Owner' : ctx.chatgpt && r === 'ADMIN' ? 'Admin' : ROLE_TEXT[r] }))} /></Field>
        </>}
        <p className="text-xs text-slate-500">After approving you return to {ctx.redirectHost}. To disconnect later, revoke the “{ctx.clientName} (connector)” key under Settings → API keys.</p>
        <div className="flex gap-2">
          <Button loading={busy} disabled={!workspaceId} onClick={() => void decide(true)}>Allow access</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void decide(false)}>Cancel</Button>
        </div>
      </div>
    </AuthShell>
  );
}
