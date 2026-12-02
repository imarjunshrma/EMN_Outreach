'use client';

import { useState } from 'react';
import { api, describeError } from '@/lib/api';
import { useWs, useWsMutation, useWsQuery } from '@/lib/hooks';
import { Button, Card, Field, Input, Notice, Pagination, QueryView, Select } from '@/components/ui';
import { TestEmailSender, type TestCampaign } from '@/components/test-email-sender';
import { EMAIL_SEQUENCE_COLUMNS, type UploadedMessage } from '../../shared/src/uploaded-email-sequences';

type Summary = { total: number; matched: number; invalid: number; unknown: number; duplicates: number; incompleteInitial: number; followups: number[] };
type Upload = { id: string; fileName: string; summary: Summary; createdAt: string; _count?: { sequences: number }; errors?: { row: number; problems: string[] }[] };
type Sheet = { headers: string[]; sampleRows: string[][]; suggestedMapping: Record<string, number> };

export function EmailSheetPicker({ uploadId, onChange }: { uploadId: string; onChange: (id: string) => void }) {
  const ws = useWs();
  const uploads = useWsQuery<Upload[]>('/email-sequence-uploads');
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [mapping, setMapping] = useState<Record<string, number>>({});
  const [result, setResult] = useState<Upload | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const active = uploadId === result?.id ? result : uploads.data?.find(upload => upload.id === uploadId);

  async function choose(selected: File) {
    setError(''); setBusy(true); setSheet(null); setFile(null);
    try {
      if (selected.size > 20 * 1024 * 1024) throw new Error('Choose a sheet of 20 MB or less.');
      const input = /\.xlsx$/i.test(selected.name) ? await (await import('@/lib/prospect-workbook')).workbookToCsv(selected, { preserveWhitespace: true }) : selected;
      const form = new FormData();
      form.append('file', input);
      const preview = await api<Sheet>(`/w/${ws}/email-sequence-uploads/preview`, { method: 'POST', form });
      setFile(input); setSheet(preview); setMapping(preview.suggestedMapping);
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!file) return;
    setError(''); setBusy(true);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('mapping', JSON.stringify(Object.fromEntries(Object.entries(mapping).filter(([, index]) => index >= 0))));
      const upload = await api<Upload>(`/w/${ws}/email-sequence-uploads`, { method: 'POST', form });
      setResult(upload); onChange(upload.summary.matched ? upload.id : ''); setSheet(null);
      await uploads.refetch();
    } catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  }

  const choices = [result, ...(uploads.data ?? [])].filter((upload): upload is Upload => !!upload && (upload._count?.sequences ?? upload.summary.matched) > 0);
  return <div className="space-y-3">
    <Field label="Sequence set">
      <Select value={uploadId} onChange={event => onChange(event.target.value)} options={[
        { value: '', label: 'Choose an upload' },
        ...[...new Map(choices.map(upload => [upload.id, upload])).values()].map(upload => ({
          value: upload.id, label: `${upload.fileName} · ${upload._count?.sequences ?? upload.summary.matched} sequences · ${new Date(upload.createdAt).toLocaleString()}`,
        })),
      ]} />
    </Field>
    {(active ?? result) && <div role="status" className="text-sm">
      {(() => {
        const summary = (active ?? result)!.summary;
        return <><p>{summary.total} rows · {summary.matched} matched with complete initial emails · {summary.invalid} invalid</p>
          <p>{summary.unknown} unknown IDs · {summary.duplicates} duplicate rows · {summary.incompleteInitial} incomplete initial emails</p>
          <p>{summary.followups[1]} with one follow-up · {summary.followups[2]} with two · {summary.followups[3]} with three</p></>;
      })()}
    </div>}
    {!!result?.errors?.length && <details className="text-sm"><summary>Import errors ({result.errors.length})</summary>
      <ul className="max-h-48 overflow-auto">{result.errors.map(item => <li key={item.row}>Row {item.row} — {item.problems.join(', ')}</li>)}</ul>
    </details>}
    <Field label="Upload email sheet" hint="CSV or XLSX, up to 20 MB. Each import creates a separate sequence set.">
      <Input aria-label="Upload email sheet" type="file" accept=".csv,.xlsx" disabled={busy} onChange={event => {
        const selected = event.target.files?.[0];
        if (selected) void choose(selected);
        event.target.value = '';
      }} />
    </Field>
    {sheet && <>
      <div className="grid gap-2 sm:grid-cols-2">{EMAIL_SEQUENCE_COLUMNS.map((field, index) => <Field key={field} label={field.replaceAll('_', ' ')}>
        <Select aria-label={`Map ${field}`} value={mapping[field] ?? -1} onChange={event => setMapping({ ...mapping, [field]: Number(event.target.value) })} options={[
          { value: '-1', label: index < 4 ? 'Select required column' : 'No column' },
          ...sheet.headers.map((header, column) => ({ value: String(column), label: `${column + 1}. ${header || '(blank)'}` })),
        ]} />
      </Field>)}</div>
      <Button type="button" loading={busy} disabled={EMAIL_SEQUENCE_COLUMNS.slice(0, 4).some(field => (mapping[field] ?? -1) < 0)} onClick={() => void save()}>Import valid rows</Button>
    </>}
    {error && <Notice kind="danger">{error}</Notice>}
  </div>;
}

export function CampaignEmailSheets({ campaignId, status }: { campaignId: string; status: string }) {
  const [uploadId, setUploadId] = useState('');
  const path = `/campaigns/${campaignId}/uploaded-sequences`;
  const recipients = useWsQuery<{ total: number }>(`${path}?pageSize=1`);
  const append = useWsMutation<string, { added: number; duplicates: number }>(
    id => ({ path, body: { uploadId: id } }),
    { success: result => `${result.added} ${result.added === 1 ? 'recipient' : 'recipients'} added · ${result.duplicates} duplicates skipped`, onSuccess: () => setUploadId('') },
  );
  const canAppend = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PAUSED', 'COMPLETED'].includes(status);
  return <Card title="Email sheets">
    <QueryView q={recipients}>{data => <p className="mb-3 text-sm">{data.total} {data.total === 1 ? 'recipient' : 'recipients'} with uploaded emails</p>}</QueryView>
    {canAppend ? <div className="space-y-3">
      <p className="text-sm">Upload or select a sheet, then add it to this campaign. Recipients who already have an uploaded sequence keep their original emails.</p>
      {status !== 'DRAFT' && <Notice>Adding new recipients requires campaign approval before sending can start again.</Notice>}
      <fieldset disabled={append.isPending}>
        <EmailSheetPicker uploadId={uploadId} onChange={setUploadId} />
      </fieldset>
      <Button disabled={!uploadId} loading={append.isPending} onClick={() => append.mutate(uploadId)}>Add sheet to campaign</Button>
    </div> : status === 'RUNNING' && <Notice>Pause this campaign to add another sheet.</Notice>}
  </Card>;
}

type Recipient = { leadId: string; email: string; lead: { firstName: string | null; lastName: string | null; emailNormalized: string }; messages?: UploadedMessage[] };

export function EmailSheetPreview({ campaign }: { campaign: TestCampaign }) {
  const campaignId = campaign.id;
  const [page, setPage] = useState(1);
  const [leadId, setLeadId] = useState('');
  const [testStep, setTestStep] = useState(1);
  const base = `/campaigns/${campaignId}/uploaded-sequences`;
  const recipients = useWsQuery<{ items: Recipient[]; total: number }>(`${base}?page=${page}&pageSize=50`);
  const sequence = useWsQuery<{ items: Recipient[] }>(leadId ? `${base}?leadId=${leadId}` : null);
  return <Card title="Uploaded sequence preview">
    <QueryView q={recipients}>{data => <>
      <Field label="Uploaded recipient"><Select value={leadId} onChange={event => { setLeadId(event.target.value); setTestStep(1); }} options={[
        { value: '', label: 'Select a recipient' },
        ...data.items.map(row => ({ value: row.leadId, label: `${[row.lead.firstName, row.lead.lastName].filter(Boolean).join(' ')} · ${row.email}` })),
      ]} /></Field>
      {data.total > 50 && <Pagination page={page} totalPages={Math.ceil(data.total / 50)} total={data.total} onPage={value => { setPage(value); setLeadId(''); }} />}
    </>}</QueryView>
    {leadId && <QueryView q={sequence}>{data => data.items.map(row => <div key={row.leadId} className="mt-4 space-y-4">
      <div className="text-sm">{row.email}</div>
      {row.email !== row.lead.emailNormalized && <Notice kind="warning">The lead’s email has changed. This sequence is ineligible for delivery.</Notice>}
      {!!row.messages?.length && <div className="space-y-2">
        <Field label="Email to test"><Select value={String(testStep)} onChange={event => setTestStep(Number(event.target.value))} options={row.messages.map((_, index) => ({ value: String(index + 1), label: index === 0 ? 'Initial email' : `Follow-up ${index}` }))} /></Field>
        <TestEmailSender campaign={campaign} leadId={row.leadId} stepOrder={Math.min(testStep, row.messages.length)} />
      </div>}
      {row.messages?.map((message, index) => <section className="rounded border p-3" key={index}>
        <h3 className="font-semibold">{index === 0 ? 'Initial email' : `Follow-up ${index}`}</h3>
        <div className="whitespace-pre-wrap break-words text-sm font-medium">{message.subject}</div>
        <div className="mt-2 whitespace-pre-wrap break-words text-sm">{message.body}</div>
      </section>)}
    </div>)}</QueryView>}
  </Card>;
}

export function EmailSheetSchedule({ campaignId, steps }: { campaignId: string; steps: { delayDays: number; threadMode: string }[] }) {
  const [timing, setTiming] = useState(steps);
  const save = useWsMutation(() => ({ path: `/campaigns/${campaignId}/sequence`, method: 'PUT', body: { steps: timing.map(step => ({
    ...step, personalizationMode: 'TEMPLATE_ONLY', variants: [{ label: 'A', subject: '', body: 'Uploaded email' }],
  })) } }), { success: 'Schedule saved' });
  return <Card title="Uploaded sequence timing" actions={<Button loading={save.isPending} onClick={() => save.mutate()}>Save timing</Button>}>
    <div className="grid gap-3 sm:grid-cols-3">{timing.map((step, index) => index > 0 && <Field key={index} label={`Days before follow-up ${index}`}>
      <Input type="number" min={0} max={90} value={step.delayDays} onChange={event => setTiming(timing.map((item, slot) => slot === index ? { ...item, delayDays: Number(event.target.value) } : item))} />
    </Field>)}</div>
  </Card>;
}
