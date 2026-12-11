'use client';

/* eslint-disable @typescript-eslint/no-explicit-any */
import { Suspense, useEffect, useRef, useState } from 'react';
import { useWs, useWsQuery } from '@/lib/hooks';
import { qs } from '@/lib/api';
import { fmtDate, fmtMoney, fmtPct, fmtUsd } from '@/lib/format';
import { Badge, Button, Card, Empty, Field, Input, Notice, PageHeader, Pagination, QueryView, Select, Table, TimezoneSelect } from '@/components/ui';
import { SentEmailModal } from '@/components/sent-email-modal';
import { TrackingTotals } from '@/components/tracking-totals';
import { Kpi, MultiPick, PRESETS, Trend, isoDay, useReportFilters } from '@/components/report-filters';

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export default function AnalyticsPage() {
  return <Suspense fallback={null}><Analytics /></Suspense>;
}

function Analytics() {
  const { f, set, from, to, query } = useReportFilters('30');
  const report = useWsQuery<any>(`/analytics/report${qs(query)}`);
  const options = report.data?.options;
  const active = f.campaignIds.length + f.mailboxIds.length + (f.step ? 1 : 0);

  return (
    <>
      <PageHeader title="Analytics" subtitle="Every figure comes from recorded sends, replies and events. Change the filters to compare campaigns, mailboxes, steps and periods." />
      <Card>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-6">
          <Field label="Period"><Select aria-label="Period" value={f.range} onChange={(e) => set({ range: e.target.value, ...(e.target.value === 'custom' && !f.from ? { from: isoDay(from), to: isoDay(new Date(to.getTime() - 1)) } : {}) })} options={PRESETS} /></Field>
          {f.range === 'custom' && <>
            <Field label="From"><Input type="date" value={f.from} max={f.to || undefined} onChange={(e) => set({ from: e.target.value })} /></Field>
            <Field label="To"><Input type="date" value={f.to} min={f.from || undefined} onChange={(e) => set({ to: e.target.value })} /></Field>
          </>}
          <Field label="Campaigns"><MultiPick label="campaigns" all="All campaigns" options={(options?.campaigns ?? []).map((c: any) => ({ value: c.id, label: c.name }))} value={f.campaignIds} onChange={(v) => set({ campaignIds: v })} /></Field>
          <Field label="Mailboxes"><MultiPick label="mailboxes" all="All mailboxes" options={(options?.mailboxes ?? []).map((m: any) => ({ value: m.id, label: m.emailAddress }))} value={f.mailboxIds} onChange={(v) => set({ mailboxIds: v })} /></Field>
          <Field label="Sequence step"><Select aria-label="Sequence step" value={f.step} onChange={(e) => set({ step: e.target.value })} options={[{ value: '', label: 'All steps' }, ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: n === 1 ? 'Step 1 (first email)' : `Step ${n} (follow-up)` }))]} /></Field>
          <Field label="Group chart by"><Select aria-label="Group chart by" value={f.granularity} onChange={(e) => set({ granularity: e.target.value })} options={[{ value: '', label: 'Automatic' }, { value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]} /></Field>
          <Field label="Time zone"><TimezoneSelect aria-label="Time zone" value={f.tz} onChange={(e) => set({ tz: e.target.value })} /></Field>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-slate-500">
          <span>{from.toLocaleDateString()} – {new Date(to.getTime() - 1).toLocaleDateString()}, compared with the previous {Math.round((to.getTime() - from.getTime()) / 86_400_000)} days</span>
          {active > 0 && <Button variant="secondary" size="sm" onClick={() => set({ campaignIds: [], mailboxIds: [], step: '' })}>Clear {active} filter{active > 1 ? 's' : ''}</Button>}
        </div>
      </Card>

      <QueryView q={report}>
        {(r) => (
          <div className="mt-5 space-y-5">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <Kpi label="Emails sent" c={r.comparison.sent} />
              <Kpi label="Replies" c={r.comparison.replies} rate={r.summary.replyRatePct} ratePts={r.comparison.replyRatePts} />
              <Kpi label="Positive replies" c={r.comparison.positiveReplies} rate={r.summary.positiveReplyRatePct} />
              <Kpi label="Meetings booked" c={r.comparison.meetingsBooked} rate={r.summary.meetingRatePct} />
              <Kpi label="Hard bounces" c={r.comparison.bounces} rate={r.summary.bounceRatePct} ratePts={r.comparison.bounceRatePts} lowerIsBetter />
              <Kpi label="Unsubscribes" c={r.comparison.unsubscribes} rate={r.summary.unsubscribeRatePct} lowerIsBetter />
              <Kpi label="Opened (estimate)" c={r.comparison.opens} rate={r.summary.openRatePct} />
              <Kpi label="Clicked (estimate)" c={r.comparison.clicks} rate={r.summary.clickRatePct} />
            </div>
            {r.summary.bounceRatePct !== null && r.summary.bounceRatePct > 3 && <Notice kind="warning">Bounce rate is {r.summary.bounceRatePct}%. Above about 3% puts your mailboxes at risk: verify emails before sending.</Notice>}

            <Card title={`Activity by ${r.filters.granularity}`}><Trend rows={r.series} /></Card>

            <div className="grid gap-5 xl:grid-cols-2">
              <Card title="By campaign"><Breakdown rows={r.byCampaign} label="Campaign" onPick={(id) => id && set({ campaignIds: [id] })} /></Card>
              <Card title="By mailbox"><Breakdown rows={r.byMailbox} label="Mailbox" onPick={(id) => id && set({ mailboxIds: [id] })} /></Card>
            </div>

            <Card title="Delivery failures">
              <p className="mb-3 text-sm text-slate-600">Soft bounces {r.summary.softBounces} ({fmtPct(r.summary.softBounceRatePct ?? null)}) · Complaints {r.summary.complaints} ({fmtPct(r.summary.complaintRatePct ?? null)})</p>
              {(r.deliveryFailures ?? []).length ? <Table head={['Category', 'Outcome', 'Campaign', 'Mailbox', 'Sending domain', 'Provider', 'Recipient domain', 'Count']}>
                {r.deliveryFailures.map((row: any) => (
                  <tr key={JSON.stringify([row.campaignId, row.mailboxId, row.recipientDomain, row.category, row.type])}>
                    <td className="td">{row.category.replaceAll('_', ' ').toLowerCase()}</td>
                    <td className="td">{row.type.replaceAll('_', ' ').toLowerCase()}</td>
                    <td className="td">{options?.campaigns.find((campaign: any) => campaign.id === row.campaignId)?.name ?? '—'}</td>
                    <td className="td">{options?.mailboxes.find((mailbox: any) => mailbox.id === row.mailboxId)?.emailAddress ?? '—'}</td>
                    <td className="td">{row.sendingDomain ?? '—'}</td>
                    <td className="td">{row.provider ?? '—'}</td>
                    <td className="td">{row.recipientDomain ?? '—'}</td>
                    <td className="td tnum">{row.count}</td>
                  </tr>
                ))}
              </Table> : <Empty title="No delivery failures in this period" />}
            </Card>

            <Card title="By step and variant (A/B)">
              {r.byStep.length ? <Table head={['Campaign', 'Step', 'Variant', 'Sent', 'Replies', 'Reply rate', 'Bounces', 'Opened']}>
                {r.byStep.map((s: any) => <tr key={`${s.campaignId}-${s.stepOrder}-${s.variant}`}><td className="td">{s.campaign}</td><td className="td">{s.stepOrder}</td><td className="td"><Badge>{s.variant}</Badge></td><td className="td tnum">{s.sent}</td><td className="td tnum">{s.replies}</td><td className="td tnum">{fmtPct(s.replyRatePct)}</td><td className="td tnum">{s.bounces}</td><td className="td tnum">{s.opens}</td></tr>)}
              </Table> : <Empty title="No sends in this period" />}
            </Card>

            <div className="grid gap-5 xl:grid-cols-2">
              <Card title="Replies by type"><Categories rows={r.replyCategories} /></Card>
              <Card title="AI drafts">
                <div className="grid grid-cols-3 gap-3 text-sm">
                  <Mini label="Approved / sent" value={r.aiDrafts.approved} /><Mini label="Awaiting review" value={r.aiDrafts.generated} /><Mini label="Held by checks" value={r.aiDrafts.held} />
                  <Mini label="Needs research" value={r.aiDrafts.needsResearch} /><Mini label="Skipped" value={r.aiDrafts.skipped} /><Mini label="Failed" value={r.aiDrafts.failed} />
                </div>
                {r.aiDrafts.holdReasons.length > 0 && <div className="mt-4"><p className="text-xs font-semibold text-slate-500">Why prospects were not emailed</p>
                  <ul className="mt-2 space-y-1 text-sm">{r.aiDrafts.holdReasons.map((h: any) => <li key={h.reason} className="flex justify-between gap-3"><span>{REASON[h.reason] ?? h.reason}</span><span className="tnum text-slate-600">{h.count}</span></li>)}</ul></div>}
              </Card>
            </div>

            <Card title={`Best send times (${r.filters.tz})`}><Heatmap cells={r.sendTimes} /></Card>
            <p className="text-xs text-slate-500">{r.notes.attribution} {r.notes.opens} {r.notes.filters}</p>
          </div>
        )}
      </QueryView>

      <div className="mt-5"><SentList query={query} /></div>
      <div className="mt-5"><Estimates days={Math.max(1, Math.min(365, Math.round((to.getTime() - from.getTime()) / 86_400_000)))} /></div>
    </>
  );
}

/** Workspace-wide figures that are estimates or not filterable, with why. */
function Estimates({ days }: { days: number }) {
  const ov = useWsQuery<any>(`/analytics/overview?days=${days}`);
  return (
    <QueryView q={ov}>
      {(o) => <div className="space-y-5">
        <Card title="Tracking totals across all dates"><TrackingTotals totals={o.lifetimeTracking} /></Card>
        <Card title="Estimates (not directly measured, whole workspace)">
          <Table head={['Metric', 'Value', 'Why it is an estimate']}>
            <tr><td className="td">Provider-confirmed deliveries</td><td className="td">Unavailable</td><td className="td text-xs text-slate-500">Connected mailbox transports do not report delivery confirmation.</td></tr>
            <tr><td className="td">Won deal value</td><td className="td">{fmtMoney(o.estimates.wonValueCents.value)}</td><td className="td text-xs text-slate-500">{o.estimates.wonValueCents.note}</td></tr>
            <tr><td className="td">AI cost</td><td className="td">{fmtUsd(o.estimates.aiCostUsd.value)}</td><td className="td text-xs text-slate-500">{o.estimates.aiCostUsd.note}</td></tr>
            <tr><td className="td">Complaints</td><td className="td">{o.measured.complaintsDetected} detected</td><td className="td text-xs text-slate-500">{o.estimates.complaints.note}</td></tr>
          </Table>
        </Card>
      </div>}
    </QueryView>
  );
}

const REASON: Record<string, string> = {
  NO_RELEVANT_OPPORTUNITY: 'No fit with your approved services', INSUFFICIENT_CONTEXT: 'Not enough public information found',
  QA_FAILED: 'Failed the fact-check or quality checks', AI_COST_LIMIT: 'Per-prospect AI cost limit reached', OTHER: 'Other',
};

function Mini({ label, value }: { label: string; value: number }) {
  return <div className="rounded-lg border border-slate-200 p-3"><p className="text-xs text-slate-500">{label}</p><p className="mt-1 text-lg font-bold tnum">{value}</p></div>;
}

function Breakdown({ rows, label, onPick }: { rows: any[]; label: string; onPick: (id: string | null) => void }) {
  if (!rows.length) return <Empty title="No sends in this period" />;
  return (
    <Table head={[label, 'Sent', 'Replies', 'Reply rate', 'Bounces']}>
      {rows.map((r) => <tr key={r.id ?? 'none'}>
        <td className="td max-w-[16rem] truncate">{r.id ? <button type="button" className="max-w-full truncate text-left font-medium text-brand-700 hover:underline" title={`Filter by ${r.name}`} onClick={() => onPick(r.id)}>{r.name}</button> : r.name}</td>
        <td className="td tnum">{r.sent}</td><td className="td tnum">{r.replies}</td><td className="td tnum">{fmtPct(r.replyRatePct)}</td>
        <td className={`td tnum ${r.bounceRatePct > 3 ? 'text-red-700' : ''}`}>{r.bounces} ({fmtPct(r.bounceRatePct)})</td>
      </tr>)}
    </Table>
  );
}

function Categories({ rows }: { rows: Array<{ category: string; count: number }> }) {
  if (!rows.length) return <Empty title="No replies in this period" />;
  const max = Math.max(...rows.map((r) => r.count));
  return <ul className="space-y-2">{rows.map((r) => <li key={r.category} className="text-sm">
    <div className="flex justify-between"><span>{r.category.toLowerCase().replace(/_/g, ' ')}</span><span className="tnum text-slate-600">{r.count}</span></div>
    <div className="mt-1 h-2 rounded bg-slate-100"><div className="h-2 rounded bg-brand-500" style={{ width: `${(r.count / max) * 100}%` }} /></div>
  </li>)}</ul>;
}

/** Sends by weekday and hour; colour shows reply rate where there are enough sends to mean something. */
function Heatmap({ cells }: { cells: Array<{ dow: number; hour: number; sent: number; replies: number; replyRatePct: number | null }> }) {
  if (!cells.length) return <Empty title="No sends in this period" />;
  const at = new Map(cells.map((c) => [`${c.dow}-${c.hour}`, c]));
  const best = Math.max(1, ...cells.filter((c) => c.sent >= 5).map((c) => c.replyRatePct ?? 0));
  return (
    <div className="overflow-x-auto">
      <table className="text-[11px]" aria-label="Sends and reply rate by weekday and hour">
        <thead><tr><th />{Array.from({ length: 24 }, (_, h) => <th key={h} className="w-7 px-0.5 font-normal text-slate-500">{h}</th>)}</tr></thead>
        <tbody>{[1, 2, 3, 4, 5, 6, 7].map((d) => <tr key={d}><th className="pr-2 text-left font-medium text-slate-600">{DAYS[d]}</th>
          {Array.from({ length: 24 }, (_, h) => {
            const c = at.get(`${d}-${h}`);
            const strength = c && c.sent >= 5 ? (c.replyRatePct ?? 0) / best : 0;
            return <td key={h} className="p-0.5"><div title={c ? `${DAYS[d]} ${h}:00 · ${c.sent} sent · ${c.replies} replies${c.replyRatePct !== null ? ` · ${c.replyRatePct}%` : ''}` : `${DAYS[d]} ${h}:00 · no sends`}
              className={`h-6 w-6 rounded ${c ? 'border border-slate-200' : 'bg-slate-50'}`} style={c ? { backgroundColor: `rgb(15 157 107 / ${0.08 + strength * 0.8})` } : undefined} /></td>;
          })}</tr>)}</tbody>
      </table>
      <p className="mt-2 text-xs text-slate-500">Darker green = higher reply rate. Colour is shown only where at least 5 emails were sent; hover a cell for its numbers.</p>
    </div>
  );
}

function SentList({ query }: { query: Record<string, string> }) {
  const ws = useWs();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [outcome, setOutcome] = useState('any');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { clearTimeout(timer.current); timer.current = setTimeout(() => { setQ(search.trim()); setPage(1); }, 300); return () => clearTimeout(timer.current); }, [search]);
  const key = JSON.stringify(query);
  useEffect(() => setPage(1), [key]);
  const params = { ...query, q, outcome };
  const list = useWsQuery<any>(`/analytics/sent${qs({ ...params, page, pageSize: 50 })}`);
  return (
    <Card title="Sent emails" actions={<a href={`/api/v1/w/${ws}/analytics/sent/export${qs(params)}`}><Button variant="secondary">Export CSV</Button></a>}>
      <div className="mb-3 grid gap-3 md:grid-cols-3">
        <Input aria-label="Search sent emails" placeholder="Search by recipient or subject" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Select aria-label="Outcome" value={outcome} onChange={(e) => { setOutcome(e.target.value); setPage(1); }} options={[{ value: 'any', label: 'Any outcome' }, { value: 'replied', label: 'Replied' }, { value: 'no_reply', label: 'No reply' }, { value: 'opened', label: 'Opened (estimate)' }, { value: 'bounced', label: 'Bounced' }]} />
      </div>
      <QueryView q={list} isEmpty={(d) => d.total === 0} empty={<Empty title="No sent emails match these filters" />}>
        {(d) => <>
          <Table head={['Sent', 'To', 'Subject', 'Campaign / step', 'Outcome', '']}>
            {d.data.map((e: any) => <tr key={e.id}>
              <td className="td whitespace-nowrap text-xs">{fmtDate(e.sentAt)}</td><td className="td text-sm">{e.toAddress}</td>
              <td className="td max-w-[18rem] truncate text-sm" title={e.subject ?? ''}>{e.subject || '(reply in thread)'}</td>
              <td className="td text-sm"><div className="max-w-[12rem] truncate" title={e.campaign}>{e.campaign}</div><div className="text-xs text-slate-500">Step {e.step}{e.variant ? ` · ${e.variant}` : ''} · {e.mailbox}</div></td>
              <td className="td">{e.bounced ? <Badge color="red">bounced</Badge> : e.replied ? <Badge color="green">replied</Badge> : e.opened ? <Badge>estimated open</Badge> : <span className="text-xs text-slate-500">no reply yet</span>}</td>
              <td className="td whitespace-nowrap"><Button variant="secondary" size="sm" onClick={() => setOpen(e.id)}>View email</Button></td>
            </tr>)}
          </Table>
          <Pagination page={d.page} totalPages={d.totalPages} total={d.total} onPage={setPage} />
        </>}
      </QueryView>
      {open && <SentEmailModal id={open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

/** A compact multi-select: checkbox list in a popover. */
