'use client';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Report filters (period, campaigns, mailboxes, step) kept in the URL, plus the KPI card and trend chart.
// Shared by the Dashboard and the Analytics page so both filter the same way.
import { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { qs } from '@/lib/api';
import { fmtPct } from '@/lib/format';
import { Empty } from '@/components/ui';

export const PRESETS = [
  { value: 'today', label: 'Today' }, { value: '7', label: 'Last 7 days' }, { value: '14', label: 'Last 14 days' }, { value: '30', label: 'Last 30 days' }, { value: '90', label: 'Last 90 days' },
  { value: 'month', label: 'This month' }, { value: 'last-month', label: 'Last month' }, { value: '365', label: 'Last 12 months' }, { value: 'custom', label: 'Custom range' },
];

export type Filters = { range: string; from: string; to: string; campaignIds: string[]; mailboxIds: string[]; step: string; granularity: string; tz: string };

export function browserTz() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } }
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Turn the chosen preset into a concrete [from, to) range, in the browser's local days. */
export function rangeOf(f: Filters) {
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const tomorrow = new Date(startOfDay(now).getTime() + 86_400_000);
  if (f.range === 'custom' && f.from && f.to) return { from: new Date(`${f.from}T00:00:00`), to: new Date(new Date(`${f.to}T00:00:00`).getTime() + 86_400_000) };
  if (f.range === 'today') return { from: startOfDay(now), to: tomorrow };
  if (f.range === 'month') return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: tomorrow };
  if (f.range === 'last-month') return { from: new Date(now.getFullYear(), now.getMonth() - 1, 1), to: new Date(now.getFullYear(), now.getMonth(), 1) };
  const days = Number(f.range) || 30;
  return { from: new Date(tomorrow.getTime() - days * 86_400_000), to: tomorrow };
}

export function fromParams(p: URLSearchParams, defaultRange = '30'): Filters {
  const list = (k: string) => (p.get(k) ?? '').split(',').filter(Boolean);
  return { range: p.get('range') ?? defaultRange, from: p.get('from') ?? '', to: p.get('to') ?? '', campaignIds: list('campaigns'), mailboxIds: list('mailboxes'),
    step: p.get('step') ?? '', granularity: p.get('by') ?? '', tz: p.get('tz') ?? browserTz() };
}

/** Filters read from and written to the URL, with the concrete range and the query for /analytics/report. */
export function useReportFilters(defaultRange = '30') {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const f = useMemo(() => fromParams(new URLSearchParams(params.toString()), defaultRange), [params, defaultRange]);
  const set = (patch: Partial<Filters>) => {
    const n = { ...f, ...patch };
    router.replace(`${pathname}${filterQs(n)}`, { scroll: false });
  };
  const { from, to } = rangeOf(f);
  const query = { from: from.toISOString(), to: to.toISOString(), campaignIds: f.campaignIds.join(','), mailboxIds: f.mailboxIds.join(','), step: f.step, granularity: f.granularity, tz: f.tz };
  return { f, set, from, to, query };
}

/** The URL query that reproduces these filters (used to open Analytics with the Dashboard's filters). */
export function filterQs(n: Filters) {
  return qs({ range: n.range, from: n.range === 'custom' ? n.from : '', to: n.range === 'custom' ? n.to : '',
    campaigns: n.campaignIds.join(','), mailboxes: n.mailboxIds.join(','), step: n.step, by: n.granularity, tz: n.tz === browserTz() ? '' : n.tz });
}

export function Kpi({ label, c, rate, ratePts, lowerIsBetter }: { label: string; c: { current: number; previous: number; changePct: number | null }; rate?: number | null; ratePts?: number | null; lowerIsBetter?: boolean }) {
  const delta = c.changePct;
  const good = delta === null || delta === 0 ? null : (delta > 0) !== !!lowerIsBetter;
  return (
    <div className="card p-4">
      <p className="text-[13px] font-semibold text-slate-500">{label}</p>
      <p className="font-display mt-2 text-[28px] font-bold leading-none tracking-[-0.03em] text-ink tnum">{c.current.toLocaleString()}</p>
      <p className="mt-2 text-xs text-slate-500">
        {rate !== undefined && <span className="mr-2">{fmtPct(rate)} of sent{ratePts !== undefined && ratePts !== null && ratePts !== 0 && <> ({ratePts > 0 ? '+' : ''}{ratePts} pts)</>}</span>}
        <span className={good === null ? '' : good ? 'text-emerald-700' : 'text-red-700'}>
          {delta === null ? (c.previous === 0 && c.current > 0 ? 'new this period' : 'no change') : `${delta > 0 ? '▲' : '▼'} ${Math.abs(delta)}%`} vs previous ({c.previous.toLocaleString()})
        </span>
      </p>
    </div>
  );
}

export function Trend({ rows }: { rows: any[] }) {
  if (!rows.some((r) => r.sent || r.replies || r.bounces)) return <Empty title="No activity in this period">Change the period or filters.</Empty>;
  return (
    <div className="h-72">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{ left: -10, right: 10 }}>
          <CartesianGrid vertical={false} stroke="rgb(165 156 173 / 0.28)" />
          <XAxis dataKey="bucket" tickFormatter={(d: string) => d.slice(5)} fontSize={11} tickLine={false} axisLine={false} stroke="#786f80" />
          <YAxis allowDecimals={false} fontSize={11} tickLine={false} axisLine={false} stroke="#786f80" />
          <Tooltip contentStyle={{ borderRadius: 10, border: '1px solid #e5e0e9', fontSize: 12 }} />
          <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
          <Line type="monotone" dataKey="sent" stroke="#4f26fc" strokeWidth={2.5} dot={false} name="Sent" />
          <Line type="monotone" dataKey="replies" stroke="#0f9d6b" strokeWidth={2} dot={false} name="Replies" />
          <Line type="monotone" dataKey="bounces" stroke="#dc2626" strokeWidth={2} dot={false} name="Bounces" />
          <Line type="monotone" dataKey="unsubscribes" stroke="#a59cad" strokeWidth={1.5} dot={false} name="Unsubscribes" />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function MultiPick({ label, all, options, value, onChange }: { label: string; all: string; options: Array<{ value: string; label: string }>; value: string[]; onChange: (v: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const summary = value.length === 0 ? all : value.length === 1 ? options.find((o) => o.value === value[0])?.label ?? '1 selected' : `${value.length} ${label}`;
  return (
    <div className="relative" ref={ref}>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} className="input flex items-center justify-between text-left" onClick={() => setOpen(!open)}>
        <span className="truncate">{summary}</span><span aria-hidden className="ml-2 text-slate-400">▾</span>
      </button>
      {open && <div role="listbox" aria-multiselectable className="absolute z-20 mt-1 max-h-72 w-full min-w-[16rem] overflow-auto rounded-lg border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-700 dark:bg-slate-900">
        <button type="button" className="mb-1 w-full rounded px-2 py-1 text-left text-sm hover:bg-slate-100 dark:hover:bg-slate-800" onClick={() => onChange([])}>{all}</button>
        {options.length === 0 && <p className="px-2 py-1 text-sm text-slate-500">None yet</p>}
        {options.map((o) => {
          const checked = value.includes(o.value);
          return <label key={o.value} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-slate-100 dark:hover:bg-slate-800">
            <input type="checkbox" checked={checked} onChange={() => onChange(checked ? value.filter((v) => v !== o.value) : [...value, o.value])} />
            <span className="truncate">{o.label}</span>
          </label>;
        })}
      </div>}
    </div>
  );
}
