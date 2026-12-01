'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useWs, useWsQuery } from '@/lib/hooks';
import { Badge, Notice } from '@/components/ui';

export type BatchSummary = {
  queued: number; processing: number; failed: number; cancelled: number;
  results: Record<string, number>; senderBlocked: number;
};
type BatchProgress = { status: string; total: number; processed: number; fileName?: string | null; summary?: BatchSummary };

export const FINISHED_BATCH = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED', 'FAILED_IMPORT'];

/** Progress bar with per-result counts; shared by the batch page and the inline tracker. */
export function BatchProgressBar({ b }: { b: BatchProgress }) {
  const pct = b.total ? Math.min(100, Math.round((b.processed / b.total) * 100)) : 100;
  const finished = FINISHED_BATCH.includes(b.status);
  const s = b.summary;
  return <div>
    <div className="mb-1 flex items-center justify-between text-sm">
      <span className="font-medium">{finished ? (b.status === 'COMPLETED' ? 'Completed' : b.status.replaceAll('_', ' ').toLowerCase()) : 'In progress'} · {b.processed}/{b.total} checked</span>
      <span className="text-slate-500">{pct}%</span>
    </div>
    <div className="h-2 w-full overflow-hidden rounded bg-slate-200" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full transition-all ${finished ? 'bg-emerald-500' : 'bg-brand-600 animate-pulse'}`} style={{ width: `${pct}%` }} />
    </div>
    {s && <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
      {s.queued > 0 && <span>Waiting: {s.queued}</span>}
      {s.processing > 0 && <span>Checking now: {s.processing}</span>}
      {Object.entries(s.results).map(([k, v]) => <span key={k}><Badge>{k.replaceAll('_', ' ')}</Badge> {v}</span>)}
      {s.failed > 0 && <span className="text-red-700">Failed: {s.failed}</span>}
      {s.cancelled > 0 && <span>Cancelled: {s.cancelled}</span>}
    </div>}
    {s && s.senderBlocked > 0 && <div className="mt-2"><Notice kind="warning">{s.senderBlocked} check(s) returned UNKNOWN because recipient mail servers refused this verification server&apos;s IP address (blocklisted, e.g. Spamhaus PBL for home or dynamic IPs). This is about the server, not the addresses. Run the worker from a host with a clean static IP, reverse DNS and outbound port 25 open.</Notice></div>}
  </div>;
}

/** Inline tracker that polls a verification batch until it finishes, then refreshes lead data once. */
export function VerificationTracker({ batchId, onClose }: { batchId: string; onClose?: () => void }) {
  const ws = useWs();
  const qc = useQueryClient();
  const [done, setDone] = useState(false);
  const q = useWsQuery<BatchProgress>(`/email-verification/batches/${batchId}?page=1&pageSize=1`, { refetchInterval: done ? false : 2500 });
  const finished = !!q.data && FINISHED_BATCH.includes(q.data.status);
  useEffect(() => {
    if (finished && !done) {
      setDone(true);
      // Refresh lead lists/profiles so their verification badges show the new results.
      void qc.invalidateQueries({ predicate: (query) => query.queryKey[0] === 'ws' && query.queryKey[1] === ws && typeof query.queryKey[2] === 'string' && (query.queryKey[2] as string).startsWith('/leads') });
    }
  }, [finished, done, qc, ws]);
  if (!q.data) return null;
  return <div className="card mb-4 p-3">
    <div className="mb-2 flex items-center justify-between">
      <h3 className="text-sm font-semibold">Email verification{q.data.fileName ? ` — ${q.data.fileName}` : ''}</h3>
      <div className="flex gap-3 text-sm">
        <Link className="underline" href={`/w/${ws}/enrichment/batches/${batchId}`}>View details</Link>
        {onClose && <button className="text-slate-500" aria-label="Dismiss verification tracker" onClick={onClose}>×</button>}
      </div>
    </div>
    <BatchProgressBar b={q.data} />
  </div>;
}
