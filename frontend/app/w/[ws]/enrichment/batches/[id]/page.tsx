'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useWsMutation, useWsQuery } from '@/lib/hooks';
import { Badge, Button, Card, Empty, PageHeader, QueryView, Table } from '@/components/ui';
import { BatchProgressBar, FINISHED_BATCH, type BatchSummary } from '@/components/verification-tracker';

type Verification = {
  id: string; email: string; result: string;
  details?: {
    state?: string; syntax?: { reason?: string }; dns?: { status?: string; error?: string }; smtp?: { classification?: string; reason?: string; response?: string }; error?: string;
    catchAll?: { status?: string; reason?: string }; attributes?: { disposable?: boolean; freeProvider?: boolean; roleBased?: boolean };
    risk?: { level?: string; score?: number };
  };
};
type Batch = { status: string; total: number; processed: number; createdAt: string; error?: string | null; fileName?: string | null; summary?: BatchSummary; page: number; pageSize: number; resultCount: number; verifications?: Verification[] };

export default function VerificationBatchPage() {
  const params = useParams<{ ws: string; id: string }>();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState('');
  const resultQuery = result ? `&result=${encodeURIComponent(result)}` : '';
  const [finished, setFinished] = useState(false);
  const batch = useWsQuery<Batch>(`/email-verification/batches/${params.id}?page=${page}&pageSize=100${resultQuery}`, { refetchInterval: finished ? false : 2500 });
  const isFinished = !!batch.data && FINISHED_BATCH.includes(batch.data.status);
  useEffect(() => { setFinished(isFinished); }, [isFinished]);
  const control = useWsMutation((action: string) => ({ path: `/email-verification/batches/${params.id}/${action}`, body: {} }));
  return <>
    <PageHeader title="Email verification batch" subtitle="Live progress for this batch. The page refreshes until every address has been checked." actions={<div className="flex gap-2"><Link href={`/api/v1/w/${params.ws}/email-verification/batches/${params.id}/export.csv${result ? `?result=${encodeURIComponent(result)}` : ''}`}><Button variant="secondary">{result ? `Download ${result} CSV` : 'Download CSV'}</Button></Link><Link className="underline" href={`/w/${params.ws}/enrichment`}>Back to verification</Link></div>} />
    <QueryView q={batch} empty={<Empty title="Verification batch not found" />}>
      {(b) => <>
        <div className="mb-4 grid gap-3 md:grid-cols-3">
          <Card title="Progress" className="md:col-span-2"><BatchProgressBar b={b} /></Card>
          <Card title="Batch"><Badge>{b.status}</Badge><p className="mt-2 text-xs text-slate-500">{b.fileName ? `${b.fileName} · ` : ''}started {new Date(b.createdAt).toLocaleString()}</p></Card>
        </div>
        <div className="mb-4 flex flex-wrap gap-2">
          {b.status === 'PROCESSING' && <Button variant="secondary" loading={control.isPending} onClick={() => control.mutate('pause')}>Pause</Button>}
          {b.status === 'PAUSED' && <Button variant="secondary" loading={control.isPending} onClick={() => control.mutate('resume')}>Resume</Button>}
          {(b.status === 'COMPLETED_WITH_ERRORS' || (b.status === 'COMPLETED' && !!b.summary?.results.TEMPORARY_FAILURE)) && <Button variant="secondary" loading={control.isPending} onClick={() => control.mutate('retry')}>Retry failed or temporary results</Button>}
          {!['COMPLETED','COMPLETED_WITH_ERRORS','CANCELLED'].includes(b.status) && <Button variant="danger" loading={control.isPending} onClick={() => control.mutate('cancel')}>Cancel pending work</Button>}
        </div>
        {b.error && <p className="mb-3 text-sm text-red-700">Batch error: {b.error}</p>}
        <label className="mb-3 flex items-center gap-2 text-sm">
          Result
          <select className="input" value={result} onChange={(event) => { setResult(event.target.value); setPage(1); }}>
            <option value="">All results</option>
            {['VALID', 'INVALID', 'CATCH_ALL', 'RISKY', 'UNKNOWN', 'TEMPORARY_FAILURE'].map((status) => <option key={status}>{status}</option>)}
          </select>
        </label>
        {b.resultCount === 0 && <Empty title="No matching results" />}
        <Table head={['Email', 'Primary status', 'DNS / SMTP', 'Attributes', 'Risk', 'Reason']}>
          {(b.verifications ?? []).map((v) => <tr key={v.id}>
            <td className="td">{v.email}</td><td className="td"><Badge>{v.result}</Badge></td>
            <td className="td">{v.details?.dns?.status ?? v.details?.state ?? 'Queued'}{v.details?.smtp?.classification ? ` / ${v.details.smtp.classification}` : ''}{v.details?.catchAll?.status ? ` / catch-all ${v.details.catchAll.status}` : ''}</td>
            <td className="td text-xs">{[['Disposable', v.details?.attributes?.disposable], ['Free', v.details?.attributes?.freeProvider], ['Role', v.details?.attributes?.roleBased]].filter(([, yes]) => yes).map(([name]) => name).join(', ') || '—'}</td>
            <td className="td">{v.details?.risk ? `${v.details.risk.score} (${v.details.risk.level})` : '—'}</td>
            <td className="td text-xs">{rowReason(v)}</td>
          </tr>)}
        </Table>
        <div className="mt-3 flex items-center justify-between text-sm"><span>{b.resultCount} rows · page {b.page} of {Math.max(1, Math.ceil(b.resultCount / b.pageSize))}</span><div className="flex gap-2"><Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button><Button variant="secondary" disabled={page >= Math.ceil(b.resultCount / b.pageSize)} onClick={() => setPage(page + 1)}>Next</Button></div></div>
      </>}
    </QueryView>
  </>;
}

function rowReason(v: Verification): string {
  const d = v.details;
  if (!d || d.state === 'QUEUED') return 'Waiting to be checked';
  if (d.state === 'PROCESSING') return 'Checking now';
  if (d.state === 'RETRYING') return `Temporary server answer; will retry${d.smtp?.response ? ` (${d.smtp.response.slice(0, 120)})` : ''}`;
  if (d.state === 'FAILED') return `Check failed: ${d.error ?? 'unknown error'}`;
  if (d.state === 'CANCELLED') return 'Cancelled';
  if (d.syntax?.reason) return d.syntax.reason;
  if (d.dns?.error) return d.dns.error;
  if (d.catchAll?.reason && v.result !== 'VALID') return d.catchAll.reason;
  if (d.smtp?.reason) return d.smtp.reason;
  if (d.smtp?.response) return `Mail server replied: ${d.smtp.response.slice(0, 160)}`;
  return v.result === 'VALID' ? 'Mailbox accepted and a random control address was rejected' : 'Not enough evidence to confirm the mailbox';
}
