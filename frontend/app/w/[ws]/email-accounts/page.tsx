'use client';

import { useSearchParams } from 'next/navigation';
import { Fragment, Suspense, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useWs, useWsMutation, useWsQuery } from '@/lib/hooks';
import { mailboxGroups, MAILBOX_PURPOSES, type MailboxReadiness } from '@/lib/mailbox-order';
import { fmtDate } from '@/lib/format';
import { SampleSheetButtons } from '@/components/sample-sheet-buttons';
import { Badge, Button, Checkbox, ConfirmButton, Empty, Field, Input, Modal, Notice, PageHeader, QueryView, Select, Table, TimezoneSelect } from '@/components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */
const DAYS = [1, 2, 3, 4, 5, 6, 7];

function Mailboxes() {
  const params = useSearchParams();
  const q = useWsQuery<any[]>('/email-accounts', { refetchInterval: 30_000 });
  const health = useWsQuery<MailboxReadiness[]>('/mailbox-health', { refetchInterval: 30_000 });
  const [smtp, setSmtp] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [showDisconnected, setShowDisconnected] = useState(false);
  const [edit, setEdit] = useState<any | null>(null);
  const oauth = useWsMutation<'google' | 'microsoft', { url: string }>((p) => ({ path: `/email-accounts/oauth/${p}`, body: {} }), { invalidate: false, onSuccess: (r) => { window.location.href = r.url; } });
  const act = useWsMutation<{ id: string; a: string }>((b) => ({ path: `/email-accounts/${b.id}/${b.a}`, body: {} }), { success: (r: any) => (r?.ok === false ? `Test failed: ${r.error}` : r?.ok ? 'Connection OK' : 'Done') });
  const diagnostic = useWsMutation<string, { acceptedByProvider: boolean; note: string }>((id) => ({ path: `/email-accounts/${id}/delivery-diagnostic`, body: {} }), { success: (r) => r.note });
  const remove = useWsMutation<string>((id) => ({ path: `/email-accounts/${id}`, method: 'DELETE' }), { success: 'Mailbox removed' });
  const disconnectedCount = q.data?.filter((account) => account.status === 'DISCONNECTED').length ?? 0;
  const visibleMailboxes = (rows: any[]) => rows.filter((account) => showDisconnected || account.status !== 'DISCONNECTED');
  return (
    <>
      <PageHeader title="Mailboxes" subtitle="Connect the authorised mailboxes you send from. Each prospect is assigned one mailbox and keeps it; there is no rotation or warm-up network."
        actions={<><Button loading={oauth.isPending} onClick={() => oauth.mutate('google')}>Connect Google Workspace</Button><Button loading={oauth.isPending} onClick={() => oauth.mutate('microsoft')}>Connect Microsoft 365</Button><Button variant="secondary" onClick={() => setSmtp(true)}>SMTP / IMAP</Button><Button variant="secondary" onClick={() => setBulk(true)}>Import from sheet</Button></>} />
      {params.get('connected') && <div className="mb-4"><Notice>Connected {params.get('connected')}. The first sync runs in the background.</Notice></div>}
      <div className="mb-4"><Notice kind="warning">Daily limits are your own policy within each provider’s published maximum. No fixed number is “safe”: start low, keep bounce rates under ~2%, and increase only if replies and bounces stay healthy. Warm-up does not guarantee inbox placement.</Notice></div>
      {disconnectedCount > 0 && <div className="mb-3">
        <Checkbox label={`Show disconnected mailboxes (${disconnectedCount})`} checked={showDisconnected} onChange={setShowDisconnected} />
      </div>}
      <QueryView q={q} isEmpty={(d) => visibleMailboxes(d).length === 0} empty={<Empty title="No mailboxes connected">Connect Google Workspace or Microsoft 365 with OAuth. Reseller-provisioned mailboxes work only if their tenant admin allows third-party OAuth apps (see INSTALLATION.md).</Empty>}>
        {(rows) => (
          <div className="card p-2">
            <Table head={['Mailbox', 'Provider / connection', 'Status', 'Today', 'Last 30 days', 'Domain', 'Last sync', '']}>
              {mailboxGroups(visibleMailboxes(rows), health.data ?? []).map(group => <Fragment key={group.domain}>
                <tr className="bg-slate-50"><th scope="row" colSpan={8} className="td text-left">{group.domain} <span className="ml-2 font-normal text-slate-600">{group.ready} ready · {group.remaining} daily sends left across ready mailboxes</span></th></tr>
                {group.rows.map(({ account: a, reasons }) => (
                <tr key={a.id}>
                  <td className="td"><b>{a.emailAddress}</b><div className="text-xs text-slate-500">{a.displayName}{a.sendingWindow?.purpose && <> · {MAILBOX_PURPOSES.find(purpose => purpose.value === a.sendingWindow.purpose)?.label}</>}</div>{a.lastError && <div className="max-w-xs text-xs text-red-600">{a.lastError}</div>}
                    {a.status !== 'DISCONNECTED' && <ConfirmButton variant="danger" size="sm" className="mt-2" loading={remove.isPending && remove.variables === a.id}
                      confirm={`Remove ${a.emailAddress} from Outvexa? This disconnects the mailbox and pauses its active sequence enrollments. Its history stays available.`}
                      onConfirm={() => remove.mutate(a.id)}>Remove mailbox</ConfirmButton>}
                  </td>
                  <td className="td text-sm">{a.provider}{a.provider === 'SMTP_IMAP' && <div className="mt-1 flex gap-1 text-xs"><Badge color={a.connectionHealth?.smtp?.ok ? 'green' : a.connectionHealth?.smtp ? 'red' : 'gray'}>SMTP {a.connectionHealth?.smtp?.ok ? 'OK' : a.connectionHealth?.smtp ? 'Error' : '—'}</Badge><Badge color={a.connectionHealth?.imap?.ok ? 'green' : a.connectionHealth?.imap ? 'red' : 'gray'}>IMAP {a.connectionHealth?.imap?.ok ? 'OK' : a.connectionHealth?.imap ? 'Error' : '—'}</Badge></div>}</td>
                  <td className="td"><Badge>{a.status}</Badge>{a.operatorPaused && a.status !== 'PAUSED' && <div className="text-xs">Operator hold</div>}{a.statusReason && <div className="max-w-xs text-xs text-slate-500">{a.statusReason}</div>}{reasons.length > 0 && <div className="max-w-xs text-xs text-slate-500">{reasons.join(" · ")}</div>}</td>
                  <td className="td text-sm">
                    <div>{a.sentToday} / {a.dailySendLimit} today</div>
                    <div className="text-xs text-slate-500">{a.sentLastHour} {a.sendingWindow?.hourlySendLimit ? `/ ${a.sendingWindow.hourlySendLimit} ` : ''}in the last hour</div>
                  </td>
                  <td className="td text-xs">{a.sent30d} sent · {a.bounces30d} bounces{a.bounceRate30d !== null && ` (${(a.bounceRate30d * 100).toFixed(1)}%)`}</td>
                  <td className="td">{a.domain ? <Badge>{a.domain.healthStatus}</Badge> : '—'}</td>
                  <td className="td text-xs">{fmtDate(a.lastSyncedAt)}</td>
                  <td className="td space-x-1 whitespace-nowrap text-right">
                    <Button variant="ghost" onClick={() => setEdit(a)}>Settings</Button>
                    <Button variant="ghost" onClick={() => act.mutate({ id: a.id, a: 'test' })}>Test connection</Button>
                    {a.status === 'CONNECTED' && <ConfirmButton variant="ghost" confirm={`Send one clearly labeled diagnostic email from ${a.emailAddress} back to the same mailbox? It will not contact a prospect or generate a reply.`} onConfirm={() => diagnostic.mutate(a.id)}>Send self-test</ConfirmButton>}
                    <Button variant="ghost" onClick={() => act.mutate({ id: a.id, a: 'resync' })}>Resync</Button>
                    {a.status === 'PAUSED' ? <Button variant="ghost" onClick={() => act.mutate({ id: a.id, a: 'resume' })}>Resume</Button> : !a.operatorPaused && ['CONNECTED', 'NEEDS_REAUTH', 'ERROR'].includes(a.status) && <Button variant="ghost" onClick={() => act.mutate({ id: a.id, a: 'pause' })}>Pause</Button>}
                    {['NEEDS_REAUTH', 'DISCONNECTED'].includes(a.status) && a.provider !== 'SMTP_IMAP' && <Button variant="secondary" onClick={() => oauth.mutate(a.provider === 'GMAIL' ? 'google' : 'microsoft')}>Reconnect</Button>}
                  </td>
                </tr>
                ))}
              </Fragment>)}
            </Table>
          </div>
        )}
      </QueryView>
      {smtp && <SmtpModal onClose={() => setSmtp(false)} />}
      {bulk && <ImportModal onClose={() => setBulk(false)} />}
      {edit && <EditModal account={edit} onClose={() => setEdit(null)} />}
    </>
  );
}

function EditModal({ account, onClose }: { account: any; onClose: () => void }) {
  const [f, setF] = useState({ displayName: account.displayName ?? '', replyTo: account.replyTo ?? '', signatureText: account.signatureText ?? '', dailySendLimit: account.dailySendLimit, minSecondsBetweenSends: account.minSecondsBetweenSends, sendingWindow: { enabled: false, days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00', timezone: 'UTC', ...(account.sendingWindow ?? {}) } });
  const [sentCopy, setSentCopy] = useState({ enabled: account.sentCopy?.enabled === true, folder: account.sentCopy?.folder ?? '' });
  const save = useWsMutation(() => ({ path: `/email-accounts/${account.id}`, method: 'PATCH', body: { ...f, displayName: f.displayName || null, replyTo: f.replyTo || null, signatureText: f.signatureText || null,
    ...(account.provider === 'SMTP_IMAP' ? { sentCopy: { enabled: sentCopy.enabled, folder: sentCopy.folder.trim() || null } } : {}) } }), { success: 'Saved', onSuccess: onClose });
  const w = f.sendingWindow;
  return (
    <Modal open wide title={`Sender settings — ${account.emailAddress}`} onClose={onClose} footer={<Button loading={save.isPending} onClick={() => save.mutate()}>Save</Button>}>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Sender name"><Input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></Field>
        <Field label="Mailbox purpose" hint="Used when suggesting senders for campaigns"><Select value={w.purpose ?? ''} options={MAILBOX_PURPOSES} onChange={e => setF({ ...f, sendingWindow: { ...w, purpose: e.target.value } })} /></Field>
        <Field label="Reply-to (optional)"><Input value={f.replyTo} onChange={(e) => setF({ ...f, replyTo: e.target.value })} /></Field>
        <Field label="Daily send limit (this mailbox)"><Input type="number" min={1} value={f.dailySendLimit} onChange={(e) => setF({ ...f, dailySendLimit: Number(e.target.value) })} /></Field>
        <Field label="Minimum seconds between sends"><Input type="number" min={30} value={f.minSecondsBetweenSends} onChange={(e) => setF({ ...f, minSecondsBetweenSends: Number(e.target.value) })} /></Field>
        <Field label="Hourly send limit" hint="Rolling 60 minutes across campaigns"><Input type="number" min={1} value={w.hourlySendLimit ?? ''} onChange={(e) => setF({ ...f, sendingWindow: { ...w, hourlySendLimit: e.target.value ? Number(e.target.value) : null } })} /></Field>
        <Field label="Maximum seconds between sends" hint="Optional upper bound for randomized spacing. Quotas and schedules can delay sends further."><Input type="number" min={f.minSecondsBetweenSends} value={w.maxSecondsBetweenSends ?? ''} onChange={(e) => setF({ ...f, sendingWindow: { ...w, maxSecondsBetweenSends: e.target.value ? Number(e.target.value) : null } })} /></Field>
        <Field label="Mailbox time zone" hint="Controls when the daily limit resets"><TimezoneSelect value={w.timezone} onChange={(e) => setF({ ...f, sendingWindow: { ...w, timezone: e.target.value } })} /></Field>
        <Field label="Temporary-failure pause threshold"><Input type="number" min={1} max={20} value={w.temporaryFailureLimit ?? 3} onChange={e => setF({ ...f, sendingWindow: { ...w, temporaryFailureLimit: Number(e.target.value) } })} /></Field>
        <Field label="Hard-bounce pause rate (%)" hint="Leave blank to inherit the workspace threshold."><Input type="number" min={0.1} max={100} step={0.1} value={w.bouncePauseRatePct ?? ''} onChange={e => setF({ ...f, sendingWindow: { ...w, bouncePauseRatePct: e.target.value ? Number(e.target.value) : null } })} /></Field>
        <Field label="Bounce minimum sample" hint="Leave blank to inherit the workspace minimum."><Input type="number" min={5} max={10000} value={w.bounceMinimumSends ?? ''} onChange={e => setF({ ...f, sendingWindow: { ...w, bounceMinimumSends: e.target.value ? Number(e.target.value) : null } })} /></Field>
        <Field label="Bounce lookback (days)"><Input type="number" min={1} max={90} value={w.bounceWindowDays ?? 30} onChange={e => setF({ ...f, sendingWindow: { ...w, bounceWindowDays: Number(e.target.value) } })} /></Field>
        <Checkbox label="Assign new campaign recipients to this mailbox" checked={w.participateInRotation !== false} onChange={enabled => setF({ ...f, sendingWindow: { ...w, participateInRotation: enabled } })} />
        <Field label="Automatic pause cooldown (minutes)"><Input type="number" min={5} max={1440} value={w.recoveryCooldownMinutes ?? 30} onChange={e => setF({ ...f, sendingWindow: { ...w, recoveryCooldownMinutes: Number(e.target.value) } })} /></Field>
        <div className="md:col-span-2"><Field label="Signature (plain text)"><textarea className="input" rows={3} value={f.signatureText} onChange={(e) => setF({ ...f, signatureText: e.target.value })} /></Field></div>
      </div>
      {account.provider === 'SMTP_IMAP' && <div className="mt-3 rounded border border-slate-200 p-3">
        <Checkbox label="Save a copy of every sent email to this mailbox's Sent folder" checked={sentCopy.enabled} onChange={(v) => setSentCopy({ ...sentCopy, enabled: v })} />
        <p className="mt-1 text-xs text-slate-600">Hostinger and most SMTP providers don't keep mail sent through SMTP. With this on, each email the platform sends also appears in your webmail's Sent folder, exactly as the recipient got it. Applies to emails sent from now on.</p>
        {sentCopy.enabled && <div className="mt-2 max-w-sm"><Field label="Sent folder name (optional)" hint="Leave blank to detect it automatically (for example Sent or INBOX.Sent)."><Input value={sentCopy.folder} onChange={(e) => setSentCopy({ ...sentCopy, folder: e.target.value })} /></Field></div>}
        {account.sentCopy?.lastError && <p className="mt-2 text-xs text-red-700">Last copy failed: {account.sentCopy.lastError.message} ({fmtDate(account.sentCopy.lastError.at)}). The email itself was sent.</p>}
      </div>}
      <div className="mt-3 rounded border border-slate-200 p-3">
        <Checkbox label="Restrict this mailbox to its own sending hours (in addition to each campaign’s recipient-time window)" checked={w.enabled} onChange={(v) => setF({ ...f, sendingWindow: { ...w, enabled: v } })} />
        {w.enabled && <div className="mt-2 grid gap-2 md:grid-cols-4">
          <Field label="Days">{DAYS.map((d) => <label key={d} className="mr-2 text-xs"><input type="checkbox" checked={w.days.includes(d)} onChange={(e) => setF({ ...f, sendingWindow: { ...w, days: e.target.checked ? [...w.days, d].sort() : w.days.filter((x: number) => x !== d) } })} /> {['', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'][d]}</label>)}</Field>
          <Field label="From"><Input type="time" value={w.start} onChange={(e) => setF({ ...f, sendingWindow: { ...w, start: e.target.value } })} /></Field>
          <Field label="To"><Input type="time" value={w.end} onChange={(e) => setF({ ...f, sendingWindow: { ...w, end: e.target.value } })} /></Field>
        </div>}
      </div>
    </Modal>
  );
}

function SmtpModal({ onClose }: { onClose: () => void }) {
  const [f, setF] = useState({ emailAddress: '', displayName: '', smtpUsername: '', smtpPassword: '', smtpHost: '', smtpPort: 465, smtpSecure: true, imapUsername: '', imapPassword: '', imapHost: '', imapPort: 993, imapSecure: true, sentFolder: 'Sent', appendToSent: true });
  const m = useWsMutation(() => ({ path: '/email-accounts/smtp', body: f }), { success: 'Mailbox connected', onSuccess: onClose });
  const t = (k: keyof typeof f, label: string, type = 'text') => <Field label={label}><Input type={type} value={String(f[k])} onChange={(e) => setF({ ...f, [k]: type === 'number' ? Number(e.target.value) : e.target.value })} /></Field>;
  return (
    <Modal open wide title="Connect via SMTP / IMAP" onClose={onClose} footer={<Button loading={m.isPending} onClick={() => m.mutate()}>Test & connect</Button>}>
      <Notice kind="warning">Use only where your mailbox provider permits SMTP/IMAP with an app password (for example Zoho, Fastmail or a self-hosted server). Google and Microsoft accounts can connect via OAuth. For Gmail SMTP, use smtp.gmail.com with port 465 and implicit TLS or port 587 and STARTTLS, your full Google email address, and an app password if your account allows it.</Notice>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        {t('emailAddress', 'Email address')}{t('displayName', 'Sender name')}{t('smtpHost', 'SMTP host')}{t('smtpPort', 'SMTP port', 'number')}
        {t('smtpUsername', 'SMTP username')}{t('smtpPassword', 'SMTP password / app password', 'password')}
        {t('imapHost', 'IMAP host')}{t('imapPort', 'IMAP port', 'number')}{t('imapUsername', 'IMAP username')}{t('imapPassword', 'IMAP password / app password', 'password')}{t('sentFolder', 'Sent folder name')}
        <div className="space-y-2 pt-5"><Checkbox label="SMTP uses TLS (port 465)" checked={f.smtpSecure} onChange={(v) => setF({ ...f, smtpSecure: v })} /><Checkbox label="IMAP uses TLS" checked={f.imapSecure} onChange={(v) => setF({ ...f, imapSecure: v })} /><Checkbox label="Save a copy to the Sent folder (if the server does not)" checked={f.appendToSent} onChange={(v) => setF({ ...f, appendToSent: v })} /></div>
      </div>
    </Modal>
  );
}

type ImportJob = { id: string; status: 'running' | 'done'; total: number; connected: number; failed: number; skipped: number;
  results: Array<{ row: number; email: string; status: 'pending' | 'connected' | 'failed' | 'skipped'; message: string | null }> };
const ROW_BADGE = { pending: 'gray', connected: 'green', failed: 'red', skipped: 'yellow' } as const;

function ImportModal({ onClose }: { onClose: () => void }) {
  const ws = useWs();
  const qc = useQueryClient();
  const [preset, setPreset] = useState<'hostinger' | 'custom'>('hostinger');
  const [file, setFile] = useState<File | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const start = useWsMutation<void, ImportJob>(() => {
    const form = new FormData();
    form.append('preset', preset);
    form.append('file', file!);
    return { path: '/email-accounts/import', form };
  }, { invalidate: false, onSuccess: (job) => setJobId(job.id) });
  const job = useWsQuery<ImportJob>(jobId ? `/email-accounts/import/${jobId}` : null, { refetchInterval: 2000 });
  const data = job.data;
  const done = data?.status === 'done';
  const close = () => { if (jobId) void qc.invalidateQueries({ queryKey: ['ws', ws] }); onClose(); };
  return (
    <Modal open wide title="Import mailboxes from a sheet" onClose={close}
      footer={jobId ? <Button onClick={close}>{done ? 'Done' : 'Close (import keeps running)'}</Button>
        : <Button disabled={!file} loading={start.isPending} onClick={() => start.mutate()}>Test & connect all</Button>}>
      {!jobId && (
        <div className="space-y-4">
          <p className="text-sm text-slate-700">Download the sample sheet, fill in one mailbox per row, then upload it (Excel or CSV). Every mailbox is tested (SMTP and IMAP) before it is connected, and a copy of each sent email is saved to its Sent folder. Passwords are encrypted and the file itself is not kept.</p>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-slate-800">Mail provider</legend>
            <label className="flex items-start gap-2 text-sm"><input type="radio" name="preset" checked={preset === 'hostinger'} onChange={() => setPreset('hostinger')} className="mt-1" />
              <span><b>Hostinger Email</b><span className="block text-xs text-slate-600">Servers are filled in for you: smtp.hostinger.com (465, SSL) and imap.hostinger.com (993, SSL). Only Email and Password are needed.</span></span></label>
            <label className="flex items-start gap-2 text-sm"><input type="radio" name="preset" checked={preset === 'custom'} onChange={() => setPreset('custom')} className="mt-1" />
              <span><b>Other provider</b><span className="block text-xs text-slate-600">Add SMTP host, SMTP port, IMAP host and IMAP port columns.</span></span></label>
          </fieldset>
          <div className="rounded border border-slate-200 p-3 text-sm">
            <p className="font-medium text-slate-800">Columns</p>
            <p className="mt-1 text-slate-700">Required: <b>Email</b>, <b>Password</b>. Optional: Sender name, Daily limit{preset === 'hostinger' ? ', and server columns to override the Hostinger settings for a row' : ', SMTP host, SMTP port, IMAP host, IMAP port'}. Up to 200 mailboxes per file.</p>
            <div className="mt-3"><SampleSheetButtons href={`/api/v1/w/${ws}/email-accounts/import/template?preset=${preset}`} /></div>
          </div>
          <Field label="Sheet (.csv or .xlsx)"><input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm" /></Field>
          <Notice kind="warning">Hostinger limits how much each mailbox can send and does not allow bulk mail. Set a daily limit around 30–50 per mailbox and spread volume across domains.</Notice>
        </div>
      )}
      {jobId && !data && <p className="text-sm text-slate-600">Starting…</p>}
      {data && (
        <div className="space-y-3">
          <p className="text-sm text-slate-800" role="status">
            {done ? 'Import finished.' : `Testing and connecting… ${data.connected + data.failed + data.skipped} of ${data.total} checked.`}{' '}
            <b>{data.connected}</b> connected, <b>{data.failed}</b> failed, <b>{data.skipped}</b> skipped.
          </p>
          <div className="max-h-96 overflow-auto">
            <Table head={['Row', 'Mailbox', 'Result', 'Details']}>
              {data.results.map((r) => (
                <tr key={r.row}><td className="td text-slate-500">{r.row}</td><td className="td whitespace-nowrap">{r.email}</td>
                  <td className="td"><Badge color={ROW_BADGE[r.status]}>{r.status === 'pending' ? 'Waiting' : r.status[0].toUpperCase() + r.status.slice(1)}</Badge></td>
                  <td className="td text-xs text-slate-600">{r.message ?? ''}</td></tr>
              ))}
            </Table>
          </div>
          {done && data.failed + data.skipped > 0 && <p className="text-xs text-slate-600">Fix the failed or skipped rows in your sheet and upload it again. Mailboxes that are already connected are updated, not duplicated.</p>}
        </div>
      )}
    </Modal>
  );
}

export default function Page() { return <Suspense><Mailboxes /></Suspense>; }
