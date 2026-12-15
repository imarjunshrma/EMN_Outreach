'use client';

import { useState } from 'react';
import { qs } from '@/lib/api';
import { useWsMutation, useWsQuery } from '@/lib/hooks';
import { Button, Field, Modal, QueryView, Select } from '@/components/ui';

export type TestCampaign = {
  id: string; status: string; pauseReason?: string | null; workspaceDeliveryEnabled?: boolean;
  accounts?: Array<{ emailAccountId: string; emailAccount: { emailAddress: string; status: string } }>;
};

export function testBlockedReason(campaign: TestCampaign): string | null {
  if (!(campaign.accounts ?? []).some((a) => a.emailAccount.status === 'CONNECTED')) return 'Add a connected campaign mailbox to send tests.';
  if (campaign.workspaceDeliveryEnabled === false) return 'Campaign email sending is turned off for this workspace.';
  if (campaign.status === 'PREPARING') return 'Tests are unavailable while AI preparation is running.';
  if (campaign.status === 'DRAFT' && campaign.pauseReason === 'AI preparation paused') return 'Tests are unavailable while AI preparation is paused.';
  return null;
}

type Inspection = {
  prepared: boolean; missingVariables: string[]; subject: string; to: string; replyTo: string | null;
  from: { address: string; name?: string }; text: string; html: string; mime: string;
};

export function TestEmailSender({ campaign, leadId, stepOrder }: { campaign: TestCampaign; leadId: string; stepOrder: number }) {
  const workspace = useWsQuery<{ settings: { campaignTestInbox?: string | null } }>('');
  const inbox = workspace.data?.settings.campaignTestInbox;
  const connected = (campaign.accounts ?? []).filter((a) => a.emailAccount.status === 'CONNECTED');
  const [accountId, setAccountId] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [format, setFormat] = useState<'html' | 'text' | 'mime'>('html');
  const params = { leadId, stepOrder, ...(accountId ? { emailAccountId: accountId } : {}) };
  const inspection = useWsQuery<Inspection>(inspecting && leadId ? `/campaigns/${campaign.id}/email-inspection${qs(params)}` : null);
  const send = useWsMutation<void, { to: string }>(() => ({
    path: `/campaigns/${campaign.id}/test-email`, body: { ...params, to: inbox },
  }), { invalidate: false, success: result => `Test sent to ${result.to}.` });
  const blocked = testBlockedReason(campaign);
  return <div className="rounded border border-slate-200 bg-slate-50 p-3">
    <div className="flex flex-wrap items-end gap-2">
      {connected.length > 1 && <Field label="Sending mailbox"><Select value={accountId} onChange={event => setAccountId(event.target.value)} options={[{ value: '', label: 'Campaign default' }, ...connected.map(a => ({ value: a.emailAccountId, label: a.emailAccount.emailAddress }))]} /></Field>}
      <Button variant="secondary" disabled={!leadId || !campaign.accounts?.length} onClick={() => setInspecting(true)}>Inspect email</Button>
      <Button disabled={!!blocked || !inbox || !leadId} loading={send.isPending} onClick={() => send.mutate()}>Send test email</Button>
    </div>
    <p className="mt-2 text-xs text-slate-500">{blocked ?? (inbox ? `Test inbox: ${inbox}` : 'Set a campaign test inbox in Settings → General.')}</p>
    <Modal open={inspecting} onClose={() => setInspecting(false)} title="Inspect campaign email">
      <QueryView q={inspection}>{message => <>
        <p className="text-sm text-slate-600">{message.prepared ? 'Prepared campaign message' : 'Draft preview'}. Tracking and unsubscribe links are inert here.</p>
        <dl className="my-3 space-y-1 text-sm">
          <div><dt className="inline font-medium">Subject </dt><dd className="inline">{message.subject}</dd></div>
          <div><dt className="inline font-medium">From </dt><dd className="inline">{message.from.name} {message.from.address}</dd></div>
          <div><dt className="inline font-medium">To </dt><dd className="inline">{message.to}</dd></div>
          {message.replyTo && <div><dt className="inline font-medium">Reply-to </dt><dd className="inline">{message.replyTo}</dd></div>}
        </dl>
        {message.missingVariables.length > 0 && <p role="status">Missing variables: {message.missingVariables.join(', ')}</p>}
        <Select aria-label="Message format" value={format} onChange={event => setFormat(event.target.value as typeof format)} options={[
          { value: 'html', label: 'HTML preview' }, { value: 'text', label: 'Plain text' }, { value: 'mime', label: 'Raw MIME' },
        ]} />
        {format === 'html'
          ? <iframe title="Email HTML preview" sandbox="" className="pointer-events-none mt-3 h-72 w-full rounded border bg-white"
            srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">${message.html}`} />
          : <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded border bg-white p-3 text-xs">{message[format]}</pre>}
      </>}</QueryView>
    </Modal>
  </div>;
}
