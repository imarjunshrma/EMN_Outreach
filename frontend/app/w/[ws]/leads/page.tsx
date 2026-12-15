'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { SavedFilters } from '@/components/saved-filters';
import { qs, type Paged } from '@/lib/api';
import { useWs, useWsMutation, useWsQuery } from '@/lib/hooks';
import { fmtDay, fullName } from '@/lib/format';
import { Badge, Button, Empty, Field, Input, Modal, PageHeader, Pagination, QueryView, Select, Table } from '@/components/ui';
import { VerificationTracker } from '@/components/verification-tracker';

import { LEAD_STATUSES, LAWFUL_BASES as BASES } from '@/lib/constants';

interface Lead { id: string; email: string; firstName: string | null; lastName: string | null; title: string | null; status: string; emailVerificationStatus: string; verifications?: Array<{ provider: string; createdAt: string }>;  currentScore: number | null; qualificationReview?: string | null; qualificationReviewReason?: string | null; country: string | null; createdAt: string; company: { id: string; name: string } | null; source: { name: string } | null; tags: string[] }

export default function LeadsPage() {
  return <Suspense fallback={<p role="status">Loading leads…</p>}><LeadListRoute /></Suspense>;
}

function LeadListRoute() {
  const listId = useSearchParams().get('listId') ?? '';
  return <LeadTable listId={listId} />;
}

function LeadTable({ listId }: { listId: string }) {
  const ws = useWs();
  const router = useRouter();
  const [f, setF] = useState({ q: '', status: '', qualificationReview: '', research: '', verification: '', minScore: '', country: '', sort: 'createdAt', page: 1 });
  const search = f.q.trim().replace(/\s+/g, ' ').toLowerCase();
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    if (!search) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(search), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const [selected, setSelected] = useState<string[]>([]);
  const [allMatching, setAllMatching] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [bulk, setBulk] = useState({ action: listId ? 'remove_from_list' : 'add_to_list', listId, tag: '', status: 'QUALIFIED', lawfulBasis: 'LEGITIMATE_INTEREST', icpId: '', review: 'NEEDS_REVIEW', reviewReason: '' });
  useEffect(() => {
    setSelected([]);
    setAllMatching(false);
    setF(current => ({ ...current, page: 1 }));
    setBulk(current => ({ ...current, action: listId ? 'remove_from_list' : 'add_to_list', listId }));
  }, [listId]);
  const query = qs({ ...f, q: search, listId, pageSize: 50 });
  const searchPending = search !== '' && search !== debouncedSearch;
  const q = useWsQuery<Paged<Lead>>(searchPending ? null : `/leads${query}`);
  const lists = useWsQuery<Array<{ id: string; name: string; memberCount: number }>>('/lists');
  const currentList = lists.data?.find(list => list.id === listId);
  const listUrl = `/w/${ws}/leads`;
  const importUrl = `${listUrl}/import${qs({ listId })}`;
  const icps = useWsQuery<Array<{ id: string; name: string }>>('/icps');
  const run = useWsMutation<void, { affected?: number; queued?: number }>(() => ({ path: '/leads/bulk', body: { ids: selected, ...bulk, reviewReason: bulk.action === 'review_qualification' ? bulk.reviewReason : undefined, listId: bulk.listId || undefined, icpId: bulk.icpId || undefined } }), {
    success: (r) => (r.queued !== undefined ? `${r.queued} queued` : `${r.affected ?? 0} updated`), onSuccess: () => setSelected([]),
  });
  // The last custom-verification batch started here; kept per tab so the tracker survives navigation.
  const trackerKey = `emn:verify-batch:${ws}`;
  const [trackedBatch, setTrackedBatch] = useState<string | null>(null);
  useEffect(() => { setTrackedBatch(window.sessionStorage.getItem(trackerKey)); }, [trackerKey]);
  const trackBatch = (id: string | null) => {
    setTrackedBatch(id);
    if (id) window.sessionStorage.setItem(trackerKey, id); else window.sessionStorage.removeItem(trackerKey);
  };
  const verify = useWsMutation<boolean, { queued: number; cached?: number; batchId?: string; mode: 'custom' | 'external' }>((force) => ({
    path: '/enrichment/verify-bulk',
    body: allMatching
      ? { force, filters: Object.fromEntries(Object.entries({
        q: search, status: f.status, qualificationReview: f.qualificationReview, research: f.research,
        verification: f.verification, minScore: f.minScore, country: f.country, listId,
      }).filter(([, value]) => value !== '')) }
      : { leadIds: selected, force },
  }), {
    success: r => r.mode === 'custom'
      ? `${r.queued} queued for verification${r.cached ? `, ${r.cached} already had a fresh result` : ''}. Progress is shown above the leads table.`
      : `${r.queued} verification request(s) queued with the external provider`,
    onSuccess: (r) => { setSelected([]); setAllMatching(false); if (r.batchId) trackBatch(r.batchId); },
  });
  const set = (k: keyof typeof f, v: string | number) => {
    if (k !== 'page' && k !== 'sort') { setSelected([]); setAllMatching(false); }
    setF(current => ({ ...current, [k]: v, page: k === 'page' ? Number(v) : 1 }));
  };

  return (
    <>
      <PageHeader title={currentList?.name ?? (listId ? 'Lead list' : 'Leads')} subtitle={listId ? "Manage the leads in this list." : "Browse your workspace contacts or open a lead list."}
        actions={<><Link className="inline-flex items-center rounded-md border border-slate-300 bg-white px-3 py-2 text-sm" href={`/w/${ws}/leads/lists`}>Lists</Link><a className="inline-flex items-center rounded-md border border-slate-300 bg-white px-3 py-2 text-sm" href={`/api/v1/w/${ws}/leads/export${query}`}>Export CSV</a><Link className="inline-flex items-center rounded-md border border-slate-300 bg-white px-3 py-2 text-sm" href={importUrl}>{listId ? "Upload to this list" : "Upload leads"}</Link>{!listId && <Button onClick={() => setShowNew(true)}>Add lead</Button>}</>} />
      <div className="card mb-4 grid gap-3 p-3 md:grid-cols-7">
        <Input aria-label="Search leads" placeholder="Search leads" value={f.q} onChange={(e) => set('q', e.target.value)} className="md:col-span-2" />
        <Select value={f.status} onChange={(e) => set('status', e.target.value)} options={[{ value: '', label: 'Any status' }, ...LEAD_STATUSES.map((s) => ({ value: s, label: s.replace(/_/g, ' ').toLowerCase() }))]} />
        <Select aria-label="Lead list" value={listId} onChange={(e) => router.push(`${listUrl}${qs({ listId: e.target.value })}`)} options={[{ value: '', label: 'All leads' }, ...(lists.data ?? []).map((l) => ({ value: l.id, label: `${l.name} (${l.memberCount})` }))]} />
        <Select aria-label="Email verification filter" value={f.verification} onChange={(e) => set('verification', e.target.value)} options={[
          { value: '', label: 'Any verification' },
          { value: 'EXCLUDE_UNKNOWN_INVALID', label: 'Hide Unknown and Invalid' },
          { value: 'VALID', label: 'Valid only' },
          { value: 'UNKNOWN_OR_INVALID', label: 'Unknown or Invalid only' },
          ...['UNVERIFIED', 'INVALID', 'RISKY', 'CATCH_ALL', 'UNKNOWN', 'PENDING', 'TEMPORARY_FAILURE'].map((status) => ({
            value: status, label: status.toLowerCase().replaceAll('_', ' '),
          })),
        ]} />
        <Select aria-label="Qualification review" value={f.qualificationReview} onChange={(e) => set('qualificationReview', e.target.value)} options={[
          { value: '', label: 'Any qualification review' }, { value: 'QUALIFIED', label: 'Approved qualification' },
          { value: 'NEEDS_REVIEW', label: 'Needs review' }, { value: 'DISQUALIFIED', label: 'Excluded from outreach' },
        ]} />
        <Select aria-label="Research status" value={f.research} onChange={(e) => set('research', e.target.value)} options={[
          { value: '', label: 'Any research status' }, { value: 'NOT_RESEARCHED', label: 'No completed research' }, { value: 'FAILED', label: 'Research failed' },
        ]} />
        <Input placeholder="Min score" type="number" value={f.minScore} onChange={(e) => set('minScore', e.target.value)} />
        <Select value={f.sort} onChange={(e) => set('sort', e.target.value)} options={[{ value: 'createdAt', label: 'Newest' }, { value: 'score', label: 'Highest score' }, { value: 'lastRepliedAt', label: 'Last reply' }, { value: 'email', label: 'Email A–Z' }]} />
        <div className="md:col-span-7"><SavedFilters entity="leads" current={{ ...f, listId }} onApply={({ listId: savedListId, ...q }) => {
          if (savedListId !== undefined && savedListId !== listId) router.push(`${listUrl}${qs({ listId: savedListId })}`);
          setSelected([]);
          setAllMatching(false);
          setF({ q: '', status: '', qualificationReview: '', research: '', verification: '', minScore: '', country: '', sort: 'createdAt', ...q, page: 1 });
        }} /></div>
      </div>
      {trackedBatch && <VerificationTracker key={trackedBatch} batchId={trackedBatch} onClose={() => trackBatch(null)} />}
      {!allMatching && selected.length > 0 && (
        <div className="card mb-4 flex flex-wrap items-end gap-3 p-3">
          <span className="text-sm font-medium">{selected.length} selected</span>
          <Select value={bulk.action} onChange={(e) => setBulk({ ...bulk, action: e.target.value })} className="w-48" options={[{ value: 'add_to_list', label: 'Add to list' }, { value: 'remove_from_list', label: 'Remove from list' }, { value: 'research', label: 'Research (AI)' }, { value: 'retry_research', label: 'Retry missing research sources' }, { value: 'score', label: 'Score vs ICP (AI)' }, { value: 'verify', label: 'Verify emails' }, { value: 'retry_verify', label: 'Retry verification' }, { value: 'review_qualification', label: 'Review qualification' }, { value: 'add_tag', label: 'Add tag' }, { value: 'set_status', label: 'Set status' }, { value: 'set_lawful_basis', label: 'Set lawful basis' }, { value: 'delete', label: 'Delete' }]} />
          {(bulk.action === 'add_to_list' || bulk.action === 'remove_from_list') && <Select className="w-48" value={bulk.listId} onChange={(e) => setBulk({ ...bulk, listId: e.target.value })} options={[{ value: '', label: 'Choose list…' }, ...(lists.data ?? []).map((l) => ({ value: l.id, label: l.name }))]} />}
          {bulk.action === 'add_tag' && <Input className="w-40" placeholder="tag" value={bulk.tag} onChange={(e) => setBulk({ ...bulk, tag: e.target.value })} />}
          {bulk.action === 'set_status' && <Select className="w-48" value={bulk.status} onChange={(e) => setBulk({ ...bulk, status: e.target.value })} options={LEAD_STATUSES} />}
          {bulk.action === 'set_lawful_basis' && <Select className="w-56" value={bulk.lawfulBasis} onChange={(e) => setBulk({ ...bulk, lawfulBasis: e.target.value })} options={BASES} />}
          {bulk.action === 'score' && <Select className="w-48" value={bulk.icpId} onChange={(e) => setBulk({ ...bulk, icpId: e.target.value })} options={[{ value: '', label: 'Default ICP' }, ...(icps.data ?? []).map((i) => ({ value: i.id, label: i.name }))]} />}
          {bulk.action === 'review_qualification' && <>
            <Select aria-label="Review decision" value={bulk.review} onChange={e => setBulk({ ...bulk, review: e.target.value })} options={[
              { value: 'NEEDS_REVIEW', label: 'Hold for review' }, { value: 'QUALIFIED', label: 'Approve qualification' },
              { value: 'DISQUALIFIED', label: 'Exclude from outreach' },
            ]} />
            <Input aria-label="Review reason" placeholder="Review reason" value={bulk.reviewReason} onChange={e => setBulk({ ...bulk, reviewReason: e.target.value })} />
          </>}
          <Button variant={bulk.action === 'delete' ? 'danger' : 'primary'} loading={run.isPending || verify.isPending}
            disabled={(bulk.action === 'review_qualification' && bulk.reviewReason.trim().length < 3) || (['add_to_list', 'remove_from_list'].includes(bulk.action) && !bulk.listId)}
            onClick={() => {
              if (bulk.action === 'verify' || bulk.action === 'retry_verify') { verify.mutate(bulk.action === 'retry_verify'); return; }
              if ((bulk.action === 'delete' || bulk.action === 'review_qualification') && !window.confirm(`Apply this change to ${selected.length} leads?`)) return;
              run.mutate();
            }}>Apply</Button>
          <a className="px-2 py-1 text-sm text-brand-700 underline" href={`/api/v1/w/${ws}/leads/export${qs({ selectedIds: selected.join(',') })}`}>Export selected CSV</a>
          <Button variant="ghost" onClick={() => setSelected([])}>Clear</Button>
        </div>
      )}
      <QueryView q={{ ...q, isLoading: searchPending || q.isLoading }} isEmpty={(d) => d.total === 0} empty={<Empty title={listId ? "No leads match in this list" : "No leads match"} action={<Link className="text-brand-700 underline" href={importUrl}>{listId ? "Upload to this list" : "Upload leads"}</Link>} />}>
        {(d) => (
          <div className="card p-2">
            <div className="flex flex-wrap items-center gap-2 px-2 py-3">
              {allMatching ? <>
                <span className="text-sm" role="status">All {d.total.toLocaleString()} matching leads selected</span>
                <Button size="sm" loading={verify.isPending} onClick={() => verify.mutate(false)}>Verify selected</Button>
                <Button size="sm" variant="secondary" disabled={verify.isPending} onClick={() => verify.mutate(true)}>Retry verification</Button>
                <Button size="sm" variant="ghost" disabled={verify.isPending} onClick={() => { setAllMatching(false); setSelected([]); }}>Clear selection</Button>
              </> : <>
                <Button size="sm" variant="secondary" onClick={() => {
                  setSelected([]);
                  setAllMatching(true);
                }} disabled={d.total > 5000 || verify.isPending}>Select all {d.total.toLocaleString()} matching leads</Button>
                {d.total > 5000 && <span className="text-sm text-slate-600">Narrow your filters to 5,000 leads per verification batch.</span>}
              </>}
            </div>
            <Table head={[<input key="all" type="checkbox" aria-label="Select all leads on this page" disabled={allMatching} checked={allMatching || (d.data.length > 0 && d.data.every((l) => selected.includes(l.id)))} onChange={(e) => {
              const ids = d.data.map((l) => l.id);
              setSelected(previous => e.target.checked ? [...new Set([...previous, ...ids])] : previous.filter(id => !ids.includes(id)));
            }} />, 'Name', 'Company', 'Status', 'Email', 'Score', 'Country', 'Source', 'Added']}>
              {d.data.map((l) => (
                <tr key={l.id} className="hover:bg-slate-50">
                  <td className="td"><input type="checkbox" aria-label={`Select ${l.email}`} disabled={allMatching} checked={allMatching || selected.includes(l.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, l.id] : selected.filter((x) => x !== l.id))} /></td>
                  <td className="td"><Link className="font-medium text-brand-700 hover:underline" href={`/w/${ws}/leads/${l.id}`}>{fullName(l)}</Link><div className="text-xs text-slate-500">{l.email}</div>{l.title && <div className="text-xs text-slate-400">{l.title}</div>}</td>
                  <td className="td">{l.company ? <Link className="hover:underline" href={`/w/${ws}/companies/${l.company.id}`}>{l.company.name}</Link> : '—'}</td>
                  <td className="td"><Badge>{l.status}</Badge></td>
                  <td className="td"><Badge>{l.emailVerificationStatus.replaceAll('_', ' ')}</Badge>
                    {l.verifications?.[0] && <div className="text-xs text-slate-500">{l.verifications[0].provider === 'first-party-dns' ? 'Outvexa verification' : l.verifications[0].provider} · {fmtDay(l.verifications[0].createdAt)}</div>}
                  </td>
                  <td className="td">{l.currentScore ?? '—'}{l.qualificationReview && <div title={l.qualificationReviewReason ?? undefined}><Badge>{l.qualificationReview.replaceAll('_', ' ')}</Badge></div>}</td>
                  <td className="td">{l.country ?? '—'}</td>
                  <td className="td text-xs">{l.source?.name ?? 'manual'}</td>
                  <td className="td text-xs">{fmtDay(l.createdAt)}</td>
                </tr>
              ))}
            </Table>
            <Pagination page={d.page} totalPages={d.totalPages} total={d.total} onPage={(p) => set('page', p)} />
          </div>
        )}
      </QueryView>
      <NewLead open={showNew} onClose={() => setShowNew(false)} />
    </>
  );
}

function NewLead({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ email: '', firstName: '', lastName: '', title: '', companyName: '', companyDomain: '', country: '', timezone: '', lawfulBasis: 'LEGITIMATE_INTEREST', lawfulBasisNote: '' });
  const m = useWsMutation(() => ({ path: '/leads', body: Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '')) }), { success: 'Lead created', onSuccess: () => { onClose(); setF({ ...f, email: '', firstName: '', lastName: '' }); } });
  const field = (k: keyof typeof f, label: string, hint?: string) => <Field label={label} hint={hint}><Input value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></Field>;
  return (
    <Modal open={open} onClose={onClose} title="Add lead" footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={m.isPending} onClick={() => m.mutate()}>Save</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        {field('email', 'Email *')}{field('title', 'Title')}{field('firstName', 'First name')}{field('lastName', 'Last name')}
        {field('companyName', 'Company')}{field('companyDomain', 'Company domain')}{field('country', 'Country (ISO-2)', 'e.g. US, GB, IN — drives compliance rules')}{field('timezone', 'Time zone', 'IANA, e.g. America/New_York')}
        <Field label="Lawful basis"><Select value={f.lawfulBasis} onChange={(e) => setF({ ...f, lawfulBasis: e.target.value })} options={BASES} /></Field>
        {field('lawfulBasisNote', 'Basis note', 'Why you may contact this person')}
      </div>
    </Modal>
  );
}
