'use client';

import { useEffect, useState } from 'react';
import { useWsMutation, useWsQuery } from '@/lib/hooks';
import { Badge, Button, Card, Field, Input, Notice, Pagination, QueryView, Select, Textarea } from '@/components/ui';

type Message = { subject: string; body: string; by?: 'claude' | 'user'; at?: string };
type Row = { leadId: string; email: string; lead: { firstName: string | null; lastName: string | null; emailNormalized: string }; messages?: Message[] };
type Prospect = { leadId: string; email: string; firstName: string | null; lastName: string | null; title: string | null; company: string | null; website: string | null; linkedinUrl: string | null; city: string | null };
type Progress = { listMembers: number; leadsWithEmails: number; editedInPanel: number; writingPrompt: string | null };

/** Claude-written campaign: the writing prompt, coverage, and every lead's emails, editable in place. */
export function ClaudeEmailsPanel({ campaign }: { campaign: { id: string; name: string; status: string; writingPrompt?: string | null; sequence?: { steps: unknown[] } } }) {
  const id = campaign.id;
  const progress = useWsQuery<Progress>(`/campaigns/${id}/claude-progress`, { refetchInterval: 30_000 });
  const [prompt, setPrompt] = useState(campaign.writingPrompt ?? '');
  const savePrompt = useWsMutation(() => ({ path: `/campaigns/${id}/writing-prompt`, method: 'PUT', body: { writingPrompt: prompt.trim() || null } }), { success: 'Prompt saved' });

  const [page, setPage] = useState(1);
  const [leadId, setLeadId] = useState('');
  const base = `/campaigns/${id}/uploaded-sequences`;
  const list = useWsQuery<{ items: Row[]; total: number }>(`${base}?page=${page}&pageSize=50`);
  const one = useWsQuery<{ items: Row[] }>(leadId ? `${base}?leadId=${leadId}` : null);
  const [draft, setDraft] = useState<Message[]>([]);
  useEffect(() => { setDraft(one.data?.items?.[0]?.messages?.map(m => ({ subject: m.subject, body: m.body, by: m.by })) ?? []); }, [one.data]);

  // Write manually: leads that can be emailed but have no email yet.
  const [cursor, setCursor] = useState<string[]>([]);
  const after = cursor[cursor.length - 1];
  const todo = useWsQuery<{ items: Prospect[]; nextAfter: string | null }>(`/campaigns/${id}/claude-prospects?pageSize=25${after ? `&after=${after}` : ''}`);
  const [newLead, setNewLead] = useState<Prospect | null>(null);
  const [fresh, setFresh] = useState<Message[]>([{ subject: '', body: '' }]);
  const writeNew = useWsMutation(() => ({ path: `/campaigns/${id}/claude-emails/${newLead!.leadId}`, method: 'PUT', body: { steps: fresh.map(m => ({ subject: m.subject, body: m.body })) } }),
    { success: 'Email saved', onSuccess: () => { setNewLead(null); setFresh([{ subject: '', body: '' }]); } });
  const save = useWsMutation(() => ({ path: `/campaigns/${id}/claude-emails/${leadId}`, method: 'PUT', body: { steps: draft.map(m => ({ subject: m.subject, body: m.body })) } }), { success: 'Email saved' });
  const remove = useWsMutation(() => ({ path: `/campaigns/${id}/claude-emails/${leadId}`, method: 'DELETE' }), { success: 'Emails removed', onSuccess: () => setLeadId('') });
  const maxSteps = Math.max(1, campaign.sequence?.steps?.length ?? 4);

  return <div className="space-y-4">
    <Card title="Written by Claude">
      <QueryView q={progress}>{p => <div className="mb-3 flex flex-wrap gap-2 text-sm">
        <Badge>{p.leadsWithEmails} of {p.listMembers} leads have emails</Badge>
        {p.editedInPanel > 0 && <Badge>{p.editedInPanel} edited by you</Badge>}
      </div>}</QueryView>
      <Notice>Ask Claude in chat, for example: “Write the emails for the {campaign.name} campaign.” Claude writes a personal email for every sendable lead (verified, never contacted, in no other campaign) and saves it here. Saving never sends, and leads without emails are never emailed. Your edits here are kept even if Claude writes again.</Notice>
      <Field label="Writing prompt" hint="Claude follows this for every lead. Changing it does not need re-approval.">
        <Textarea className="min-h-28 w-full" maxLength={20000} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="Angle, offer, tone, length, sign-off…" />
      </Field>
      <Button loading={savePrompt.isPending} onClick={() => savePrompt.mutate(undefined)}>Save prompt</Button>
    </Card>

    <Card title="Write manually">
      <p className="mb-3 text-sm text-slate-600">Leads that can be emailed (verified, never contacted, in no other campaign) and have no email yet. Pick one and write it yourself.</p>
      <QueryView q={todo}>{data => data.items.length === 0 && !cursor.length ? <p className="text-sm text-slate-600">Every sendable lead already has an email.</p> : <>
        <Field label="Lead without an email"><Select value={newLead?.leadId ?? ''} onChange={e => { setNewLead(data.items.find(p => p.leadId === e.target.value) ?? null); setFresh([{ subject: '', body: '' }]); }} options={[
          { value: '', label: 'Select a lead' },
          ...data.items.map(p => ({ value: p.leadId, label: `${[p.firstName, p.lastName].filter(Boolean).join(' ')} · ${p.company ?? p.email}` })),
        ]} /></Field>
        <div className="flex gap-2">
          {cursor.length > 0 && <Button variant="secondary" size="sm" onClick={() => { setCursor(cursor.slice(0, -1)); setNewLead(null); }}>Previous</Button>}
          {data.nextAfter && <Button variant="secondary" size="sm" onClick={() => { setCursor([...cursor, data.nextAfter!]); setNewLead(null); }}>More leads</Button>}
        </div>
      </>}</QueryView>
      {newLead && <div className="mt-4 space-y-3">
        <div className="rounded border bg-slate-50 p-3 text-sm">
          <div className="font-semibold">{[newLead.firstName, newLead.lastName].filter(Boolean).join(' ')} · {newLead.email}</div>
          <div>{[newLead.title, newLead.company, newLead.city].filter(Boolean).join(' · ')}</div>
          <div className="flex flex-wrap gap-3">
            {newLead.website && <a className="underline" href={newLead.website.startsWith('http') ? newLead.website : `https://${newLead.website}`} target="_blank" rel="noreferrer">Website</a>}
            {newLead.linkedinUrl && <a className="underline" href={newLead.linkedinUrl} target="_blank" rel="noreferrer">LinkedIn</a>}
          </div>
        </div>
        {fresh.map((m, i) => <section key={i} className="space-y-2 rounded border p-3">
          <h3 className="font-semibold">{i === 0 ? 'Initial email' : `Follow-up ${i}`}</h3>
          <Field label="Subject"><Input maxLength={300} value={m.subject} onChange={e => setFresh(fresh.map((x, j) => j === i ? { ...x, subject: e.target.value } : x))} /></Field>
          <Field label="Body"><Textarea className="min-h-40 w-full" maxLength={10000} value={m.body} onChange={e => setFresh(fresh.map((x, j) => j === i ? { ...x, body: e.target.value } : x))} /></Field>
          {i > 0 && <Button variant="secondary" size="sm" onClick={() => setFresh(fresh.filter((_, j) => j !== i))}>Remove this step</Button>}
        </section>)}
        <div className="flex flex-wrap gap-2">
          {fresh.length < maxSteps && <Button variant="secondary" onClick={() => setFresh([...fresh, { subject: fresh[0]?.subject ? `Re: ${fresh[0].subject}` : '', body: '' }])}>Add follow-up</Button>}
          <Button disabled={fresh.some(m => !m.subject.trim() || !m.body.trim())} loading={writeNew.isPending} onClick={() => writeNew.mutate(undefined)}>Save email</Button>
        </div>
      </div>}
    </Card>

    <Card title="Emails by lead">
      <QueryView q={list}>{data => data.total === 0 ? <p className="text-sm text-slate-600">No emails written yet.</p> : <>
        <Field label="Lead"><Select value={leadId} onChange={e => setLeadId(e.target.value)} options={[
          { value: '', label: `Select a lead (${data.total} with emails)` },
          ...data.items.map(r => ({ value: r.leadId, label: `${[r.lead.firstName, r.lead.lastName].filter(Boolean).join(' ')} · ${r.email}` })),
        ]} /></Field>
        {data.total > 50 && <Pagination page={page} totalPages={Math.ceil(data.total / 50)} total={data.total} onPage={v => { setPage(v); setLeadId(''); }} />}
      </>}</QueryView>
      {leadId && <QueryView q={one}>{() => <div className="mt-4 space-y-4">
        {draft.map((m, i) => <section key={i} className="space-y-2 rounded border p-3">
          <div className="flex items-center gap-2"><h3 className="font-semibold">{i === 0 ? 'Initial email' : `Follow-up ${i}`}</h3>{m.by === 'user' ? <Badge>edited by you</Badge> : <Badge>Claude</Badge>}</div>
          <Field label="Subject"><Input maxLength={300} value={m.subject} onChange={e => setDraft(draft.map((x, j) => j === i ? { ...x, subject: e.target.value } : x))} /></Field>
          <Field label="Body"><Textarea className="min-h-40 w-full" maxLength={10000} value={m.body} onChange={e => setDraft(draft.map((x, j) => j === i ? { ...x, body: e.target.value } : x))} /></Field>
          {draft.length > 1 && <Button variant="secondary" size="sm" onClick={() => setDraft(draft.filter((_, j) => j !== i))}>Remove this step</Button>}
        </section>)}
        <div className="flex flex-wrap gap-2">
          {draft.length < maxSteps && <Button variant="secondary" onClick={() => setDraft([...draft, { subject: draft[0]?.subject ? `Re: ${draft[0].subject}` : '', body: '' }])}>Add follow-up</Button>}
          <Button disabled={!draft.length || draft.some(m => !m.subject.trim() || !m.body.trim())} loading={save.isPending} onClick={() => save.mutate(undefined)}>Save changes</Button>
          <Button variant="secondary" loading={remove.isPending} onClick={() => remove.mutate(undefined)}>Don’t email this lead</Button>
        </div>
      </div>}</QueryView>}
    </Card>
  </div>;
}
