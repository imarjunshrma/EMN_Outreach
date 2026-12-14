'use client';

import Link from 'next/link';
import { useState } from 'react';
import { mailboxGroups, type MailboxChoice, type MailboxReadiness } from '@/lib/mailbox-order';
import { useWs, useWsMutation, useWsQuery } from '@/lib/hooks';
import { fmtDate } from '@/lib/format';
import { Badge, Button, Card, ConfirmButton, Empty, Field, Input, Modal, Notice, PageHeader, QueryView, Table } from '@/components/ui';
import { SampleSheetButtons } from '@/components/sample-sheet-buttons';
import { AuthCodeBadge } from '@/components/domain-authentication';

/* eslint-disable @typescript-eslint/no-explicit-any */
export default function Domains() {
  const ws = useWs();
  const q = useWsQuery<any[]>('/domains');
  const accounts = useWsQuery<MailboxChoice[]>('/email-accounts');
  const health = useWsQuery<MailboxReadiness[]>('/mailbox-health');
  const groups = new Map(mailboxGroups(accounts.data ?? [], health.data ?? []).map((group, index) => [group.domain, { ...group, index }]));
  const [name, setName] = useState('');
  const [sel, setSel] = useState('');
  const [bulk, setBulk] = useState(false);
  const add = useWsMutation(() => ({ path: '/domains', body: { name, dkimSelectors: sel ? sel.split(',').map((s) => s.trim()).filter(Boolean) : undefined } }), { success: 'Domain added — check running', onSuccess: () => setName('') });
  const check = useWsMutation<string>((id) => ({ path: `/domains/${id}/check`, body: {} }), { success: 'Check complete' });
  const del = useWsMutation<string>((id) => ({ path: `/domains/${id}`, method: 'DELETE' }), { success: 'Removed' });
  return (
    <>
      <PageHeader title="Sending domains" subtitle="SPF, DKIM, DMARC and MX checks for the domains you send from. These are configuration checks; passing them does not guarantee inbox placement."
        actions={<Button variant="secondary" onClick={() => setBulk(true)}>Import from sheet</Button>} />
      <div className="grid gap-4 lg:grid-cols-4">
        <Card title="Add domain">
          <Field label="Domain"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="yourdomain.com" /></Field>
          <Field label="Candidate DKIM selectors (optional)" hint="Prefer adding your provider's exact records on the domain page after adding it"><Input value={sel} onChange={(e) => setSel(e.target.value)} /></Field>
          <Button className="mt-3" disabled={!name.trim()} loading={add.isPending} onClick={() => add.mutate()}>Add & check</Button>
        </Card>
        <div className="lg:col-span-3">
          <QueryView q={q} isEmpty={(d) => d.length === 0} empty={<Empty title="No domains">Domains are added automatically when you connect a mailbox.</Empty>}>
            {(rows) => <div className="card p-2"><Table head={['Domain', 'Health', 'SPF', 'DKIM', 'DMARC', 'MX', 'Mailboxes', 'Checked', '']}>{[...rows].sort((a, b) => (groups.get(a.name)?.index ?? Infinity) - (groups.get(b.name)?.index ?? Infinity) || a.name.localeCompare(b.name)).map((d) => <tr key={d.id}><td className="td"><Link className="font-medium text-brand-700 hover:underline" href={`/w/${ws}/domains/${d.id}`}>{d.name}</Link></td><td className="td"><Badge>{d.providerManaged ? 'Google-managed' : d.healthStatus}</Badge></td><td className="td"><Badge>{d.providerManaged ? 'Managed' : d.spfStatus}</Badge></td><td className="td"><Badge>{d.providerManaged ? 'Managed' : d.dkimStatus}</Badge>{!d.providerManaged && d.authSummary?.dkim?.code && d.authSummary.dkim.code !== 'VERIFIED' && <div className="mt-1"><AuthCodeBadge code={d.authSummary.dkim.code} /></div>}</td><td className="td"><Badge>{d.providerManaged ? 'Managed' : d.dmarcStatus}</Badge></td><td className="td"><Badge>{d.mxStatus}</Badge></td><td className="td">{d._count.emailAccounts}{groups.has(d.name) && <div className="text-xs text-slate-600">{groups.get(d.name)?.ready} ready · {groups.get(d.name)?.remaining} daily sends left</div>}</td><td className="td text-xs">{fmtDate(d.lastCheckedAt)}</td><td className="td whitespace-nowrap"><Button variant="ghost" loading={check.isPending} onClick={() => check.mutate(d.id)}>Check now</Button><ConfirmButton variant="ghost" confirm="Remove domain?" onConfirm={() => del.mutate(d.id)}>✕</ConfirmButton></td></tr>)}</Table></div>}
          </QueryView>
        </div>
      </div>
      {bulk && <DomainImportModal onClose={() => setBulk(false)} />}
    </>
  );
}

type DomainImport = { total: number; added: number; existing: number; skipped: number; failed: number;
  results: Array<{ row: number; domain: string; status: 'added' | 'existing' | 'skipped' | 'failed'; message: string | null }> };
const DOMAIN_BADGE = { added: 'green', existing: 'blue', skipped: 'yellow', failed: 'red' } as const;
const DOMAIN_LABEL = { added: 'Added', existing: 'Already added', skipped: 'Skipped', failed: 'Failed' } as const;

function DomainImportModal({ onClose }: { onClose: () => void }) {
  const ws = useWs();
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<DomainImport | null>(null);
  const upload = useWsMutation<void, DomainImport>(() => { const form = new FormData(); form.append('file', file!); return { path: '/domains/import', form }; },
    { onSuccess: setResult });
  return (
    <Modal open wide title="Import domains from a sheet" onClose={onClose}
      footer={result ? <Button onClick={onClose}>Done</Button> : <Button disabled={!file} loading={upload.isPending} onClick={() => upload.mutate()}>Import domains</Button>}>
      {!result ? (
        <div className="space-y-4">
          <p className="text-sm text-slate-700">Download the sample sheet, fill in one domain per row, then upload it (Excel or CSV). Each domain is added and its SPF, DKIM, DMARC and MX records are checked in the background.</p>
          <div className="rounded border border-slate-200 p-3 text-sm">
            <p className="font-medium text-slate-800">Columns</p>
            <p className="mt-1 text-slate-700">Required: <b>Domain</b>. Optional: Registrar, Expiry date (2027-03-31 or 31/03/2027) and Auto renew (Yes/No), used for renewal reminders. Up to 500 domains per file.</p>
            <div className="mt-3"><SampleSheetButtons href={`/api/v1/w/${ws}/domains/import/template`} /></div>
          </div>
          <Field label="Sheet (.xlsx or .csv)"><input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm" /></Field>
          <Notice>Domains are also added automatically when you connect a mailbox, so you only need this for domains you have not connected yet.</Notice>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-800" role="status">Import finished. <b>{result.added}</b> added, <b>{result.existing}</b> already added, <b>{result.skipped}</b> skipped{result.failed ? <>, <b>{result.failed}</b> failed</> : null}.</p>
          <div className="max-h-96 overflow-auto">
            <Table head={['Row', 'Domain', 'Result', 'Details']}>
              {result.results.map((r) => (
                <tr key={r.row}><td className="td text-slate-500">{r.row}</td><td className="td whitespace-nowrap">{r.domain}</td>
                  <td className="td"><Badge color={DOMAIN_BADGE[r.status]}>{DOMAIN_LABEL[r.status]}</Badge></td><td className="td text-xs text-slate-600">{r.message ?? ''}</td></tr>
              ))}
            </Table>
          </div>
          {result.skipped + result.failed > 0 && <p className="text-xs text-slate-600">Fix the skipped rows in your sheet and upload it again. Domains that are already added are not duplicated.</p>}
        </div>
      )}
    </Modal>
  );
}
