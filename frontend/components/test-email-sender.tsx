'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useWsMutation } from '@/lib/hooks';
import { Button, Field, Input, Select } from '@/components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */
export type TestCampaign = {
  id: string; status: string; pauseReason?: string | null; workspaceDeliveryEnabled?: boolean;
  accounts?: Array<{ emailAccountId: string; emailAccount: { emailAddress: string; status: string } }>;
};

/** Why a test cannot be sent right now, mirroring the server checks; null when sending is possible. */
export function testBlockedReason(campaign: TestCampaign): string | null {
  if (!(campaign.accounts ?? []).some((a) => a.emailAccount.status === 'CONNECTED')) return 'Add a connected mailbox under "Lists & mailboxes" to send tests.';
  if (campaign.workspaceDeliveryEnabled === false) return 'Campaign email sending is turned off for this workspace.';
  if (campaign.status === 'PREPARING') return 'Tests are unavailable while AI preparation is running.';
  if (campaign.status === 'DRAFT' && campaign.pauseReason === 'AI preparation paused') return 'Tests are unavailable while AI preparation is paused.';
  return null;
}

/**
 * Sends one rendered step for a chosen recipient to the signed-in user's own address. The subject is
 * prefixed with [TEST], and the prospect never receives anything.
 */
export function TestEmailSender({ campaign, leadId, stepOrder }: { campaign: TestCampaign; leadId: string; stepOrder: number }) {
  const me = useQuery({ queryKey: ['me'], queryFn: () => api<any>('/auth/me') });
  const [to, setTo] = useState('');
  useEffect(() => { if (me.data?.user?.email && !to) setTo(me.data.user.email); }, [me.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const connected = (campaign.accounts ?? []).filter((a) => a.emailAccount.status === 'CONNECTED');
  const [accountId, setAccountId] = useState('');
  const send = useWsMutation(() => ({ path: `/campaigns/${campaign.id}/test-email`, body: { leadId, stepOrder, to, ...(accountId ? { emailAccountId: accountId } : {}) } }), {
    invalidate: false, success: (r: any) => `Test sent to ${r.to}. Check that inbox (and spam).`,
  });
  const blocked = testBlockedReason(campaign);
  return <div className="rounded border border-slate-200 bg-slate-50 p-3">
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Send test to (your workspace login email)"><Input type="email" value={to} onChange={(e) => setTo(e.target.value)} className="w-72" /></Field>
      {connected.length > 1 && <Field label="Send from"><Select value={accountId} onChange={(e) => setAccountId(e.target.value)} options={[{ value: '', label: 'Campaign default' }, ...connected.map((a) => ({ value: a.emailAccountId, label: a.emailAccount.emailAddress }))]} /></Field>}
      <Button disabled={!!blocked || !to || !leadId} loading={send.isPending} onClick={() => send.mutate()}>Send test email</Button>
    </div>
    <p className="mt-2 text-xs text-slate-500">{blocked ?? 'Sends exactly what this recipient would get, with [TEST] in the subject. The recipient receives nothing.'}</p>
  </div>;
}
