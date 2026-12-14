'use client';

import { useState } from 'react';
import { useWsMutation, useWsQuery } from '@/lib/hooks';
import { fmtDate } from '@/lib/format';
import { Badge, Button, Card, Checkbox, ConfirmButton, Field, Input, Notice, QueryView, Select, Table } from '@/components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Operator wording for the authoritative verdict codes (backend/src/services/domain-auth.ts). */
export const AUTH_CODE_LABEL: Record<string, string> = {
  VERIFIED: 'Verified',
  LEGACY_SELECTOR_VERIFIED: 'Verified (legacy selector — record the provider configuration)',
  PROVIDER_CONFIGURATION_MISSING: 'Provider configuration missing',
  DNS_RECORD_MISSING: 'DNS record missing',
  DNS_PROPAGATION_PENDING: 'DNS propagation pending',
  INVALID_DKIM_KEY: 'Invalid DKIM key',
  DNS_RECORD_MISMATCH: 'Does not match provider configuration',
  DNS_LOOKUP_FAILED: 'DNS lookup failure',
  VERIFICATION_PENDING: 'Not checked yet',
};
const STATUS_LABEL: Record<string, string> = {
  VERIFIED: 'Verified', PENDING: 'Not checked yet', PROPAGATION_PENDING: 'Propagation pending', RECORD_MISSING: 'DNS record missing',
  INVALID_RECORD: 'Invalid record', MISMATCH: 'Mismatch', LOOKUP_FAILED: 'DNS lookup failure',
};
const STATUS_COLOR: Record<string, 'green' | 'yellow' | 'red' | 'gray'> = {
  VERIFIED: 'green', PENDING: 'gray', PROPAGATION_PENDING: 'yellow', LOOKUP_FAILED: 'yellow', RECORD_MISSING: 'red', INVALID_RECORD: 'red', MISMATCH: 'red',
};

export function AuthCodeBadge({ code }: { code?: string | null }) {
  if (!code) return <Badge color="gray">Not checked</Badge>;
  const color = code === 'VERIFIED' || code === 'LEGACY_SELECTOR_VERIFIED' ? 'green' : ['DNS_PROPAGATION_PENDING', 'DNS_LOOKUP_FAILED', 'VERIFICATION_PENDING'].includes(code) ? 'yellow' : 'red';
  return <Badge color={color}>{AUTH_CODE_LABEL[code] ?? code}</Badge>;
}

const EMPTY = { purpose: 'DKIM', provider: 'mailpool', selector: '', mechanism: '', recordType: 'TXT', expectedValue: '', required: true };

export function DomainAuthentication({ domainId }: { domainId: string }) {
  const q = useWsQuery<any>(`/domains/${domainId}/authentication`);
  const [f, setF] = useState(EMPTY);
  const save = useWsMutation(() => ({
    path: `/domains/${domainId}/dns-requirements`,
    body: f.purpose === 'DKIM'
      ? { purpose: 'DKIM', provider: f.provider, selector: f.selector, recordType: f.recordType, expectedValue: f.expectedValue.trim() || null, required: f.required }
      : { purpose: 'SPF_INCLUDE', provider: f.provider, mechanism: f.mechanism, required: f.required },
  }), { success: 'Requirement saved; the domain is being re-checked', onSuccess: () => setF({ ...EMPTY, provider: f.provider }) });
  const remove = useWsMutation<string>((id) => ({ path: `/domains/${domainId}/dns-requirements/${id}`, method: 'DELETE' }), { success: 'Requirement removed' });
  const defaults = useWsMutation<string>((provider) => ({ path: `/domains/${domainId}/dns-requirements/defaults`, body: { provider } }), { success: 'Provider defaults recorded' });
  const discover = useWsMutation<string>((provider) => ({ path: `/domains/${domainId}/dns-requirements/discover`, body: { provider } }), { success: 'Records read from the provider' });
  const setProvider = useWsMutation<{ id: string; provider: string }>((x) => ({ path: `/email-accounts/${x.id}/sending-provider`, method: 'PUT', body: { provider: x.provider } }), { success: 'Mailbox provider saved; the domain is being re-checked' });
  return (
    <QueryView q={q}>{(a) => {
      if (a.providerManaged) return <Card title="Google-managed authentication" className="mb-4">
        <Notice>Google manages SPF, DKIM and DMARC for {a.domain}. Mailboxes still need a working Google connection.</Notice>
      </Card>;
      const dkim = a.summary?.dkim;
      const profile = a.providers.find((p: any) => p.id === f.provider);
      const configured = [...new Set(a.requirements.filter((r: any) => !r.legacy).map((r: any) => r.providerLabel))];
      return (
        <Card title="Provider DNS records" className="mb-4">
          <div className="mb-3 grid gap-3 text-sm md:grid-cols-4">
            <div><span className="label">Email providers configured</span>{configured.length ? configured.join(', ') : <span className="text-amber-700">None</span>}</div>
            <div><span className="label">Mailbox connections</span>{a.connections.length ? a.connections.join(', ') : 'No mailboxes'}</div>
            <div><span className="label">DNS provider</span>{a.dnsProvider ?? 'Not connected (records are managed at your DNS host)'}</div>
            <div><span className="label">DKIM verdict</span><AuthCodeBadge code={dkim?.code} />{a.lastCheckedAt && <div className="text-xs text-slate-500">checked {fmtDate(a.lastCheckedAt)}</div>}</div>
          </div>
          {a.sendingHoldReason ? <div className="mb-3"><Notice kind="danger"><b>Sending held:</b> {a.sendingHoldReason}</Notice></div>
            : a.summary?.ok ? <div className="mb-3"><Notice kind="success">SPF, DKIM and DMARC are verified for every configured provider.</Notice></div> : null}
          {dkim?.code === 'PROVIDER_CONFIGURATION_MISSING' && <div className="mb-3"><Notice kind="warning">The DNS may be correct; this domain has no record of which DKIM selector its email provider uses. Add it below exactly as your provider shows it (for Mailpool, copy the record name ending in <code>._domainkey</code>).</Notice></div>}
          {a.mailboxes.length > 0 && (
            <div className="mb-4">
              <Table head={['Mailbox', 'Connection', 'Sends through', 'Sending']}>
                {a.mailboxes.map((m: any) => (
                  <tr key={m.id}>
                    <td className="td text-xs">{m.emailAddress}</td>
                    <td className="td text-xs">{m.provider}</td>
                    <td className="td text-xs">{m.provider === 'SMTP_IMAP' && !m.googleTransport
                      ? <Select className="w-44" value={m.sendingProvider ?? ''} onChange={(e) => e.target.value && setProvider.mutate({ id: m.id, provider: e.target.value })}
                        options={[{ value: '', label: 'Not selected' }, ...a.providers.filter((p: any) => !p.hasDefaults).map((p: any) => ({ value: p.id, label: p.label }))]} />
                      : a.providers.find((p: any) => p.id === m.providerId)?.label ?? m.providerId}</td>
                    <td className="td text-xs">{m.authentication ? <span className="text-red-700">{m.authentication}</span> : <Badge color="green">{m.providerManaged ? 'Managed by Google' : 'Authenticated'}</Badge>}</td>
                  </tr>
                ))}
              </Table>
              <p className="mt-1 text-xs text-slate-600">Each mailbox is authenticated only by the DNS records of the provider it sends through. Select a provider for custom SMTP mailboxes. Gmail SMTP uses Google’s provider profile.</p>
            </div>
          )}
          {a.requirements.length > 0 ? (
            <Table head={['Provider', 'Record', 'Host name', 'Expected', 'Observed', 'Result', 'Last checked', '']}>
              {a.requirements.map((r: any) => (
                <tr key={r.id}>
                  <td className="td text-xs">{r.providerLabel}<div className="text-slate-500">{r.source === 'PROVIDER_API' ? `from provider API${r.sourceVersion ? ` (${r.sourceVersion})` : ''}` : r.source === 'PROVIDER_DEFAULT' ? 'provider default' : r.source === 'LEGACY_SELECTOR' ? 'legacy selector guess' : 'entered by an administrator'}{r.required ? '' : ' · optional'}</div></td>
                  <td className="td text-xs">{r.purpose === 'DKIM' ? `DKIM ${r.recordType}` : 'SPF mechanism'}{r.selector && <div className="font-mono">selector {r.selector}</div>}</td>
                  <td className="td break-all font-mono text-xs">{r.hostname}</td>
                  <td className="td max-w-[14rem] break-all font-mono text-xs">{r.expectedValue ? (r.purpose === 'DKIM' && r.recordType === 'TXT' ? `p=${r.expectedValue.slice(0, 24)}…` : r.expectedValue) : <span className="text-slate-500">{r.purpose === 'DKIM' ? 'any valid key' : '—'}</span>}</td>
                  <td className="td max-w-[16rem] break-all font-mono text-xs">{r.observedValue ? `${r.observedValue.slice(0, 80)}${r.observedValue.length > 80 ? '…' : ''}` : '—'}</td>
                  <td className="td text-xs"><Badge color={STATUS_COLOR[r.status] ?? 'gray'}>{STATUS_LABEL[r.status] ?? r.status}</Badge>{r.lastError && <div className="mt-1 text-red-700">{r.lastError}</div>}</td>
                  <td className="td text-xs">{r.lastCheckedAt ? fmtDate(r.lastCheckedAt) : '—'}</td>
                  <td className="td"><ConfirmButton variant="ghost" confirm={`Remove the ${r.hostname} requirement?`} onConfirm={() => remove.mutate(r.id)}>✕</ConfirmButton></td>
                </tr>
              ))}
            </Table>
          ) : <Notice kind="warning">No provider DNS requirements are recorded for this domain yet.</Notice>}
          {a.spfSuggestion?.record && a.spfSuggestion.missing?.length > 0 && (
            <div className="mt-3"><Notice kind="warning"><b>SPF</b>: {a.spfSuggestion.note} <code className="mt-1 block break-all">{a.spfSuggestion.record}</code> Outvexa never overwrites an existing SPF record automatically.</Notice></div>
          )}
          <div className="mt-4 grid gap-3 md:grid-cols-6">
            <Field label="Provider"><Select value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value, recordType: a.providers.find((p: any) => p.id === e.target.value)?.recordTypes[0] ?? 'TXT' })} options={a.providers.map((p: any) => ({ value: p.id, label: p.label }))} /></Field>
            <Field label="Record"><Select value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} options={[{ value: 'DKIM', label: 'DKIM selector' }, { value: 'SPF_INCLUDE', label: 'SPF mechanism' }]} /></Field>
            {f.purpose === 'DKIM' ? <>
              <Field label="Selector or record name" hint="e.g. abc123._domainkey"><Input value={f.selector} onChange={(e) => setF({ ...f, selector: e.target.value })} /></Field>
              <Field label="Type"><Select value={f.recordType} onChange={(e) => setF({ ...f, recordType: e.target.value })} options={(profile?.recordTypes ?? ['TXT', 'CNAME']).map((t: string) => ({ value: t, label: t }))} /></Field>
              <Field label={f.recordType === 'CNAME' ? 'Expected CNAME target (optional)' : 'Expected public key (optional)'} hint="Paste the provider's value to detect a wrong key"><Input value={f.expectedValue} onChange={(e) => setF({ ...f, expectedValue: e.target.value })} /></Field>
            </> : <Field label="Mechanism" hint="e.g. include:spf.provider.com"><Input value={f.mechanism} onChange={(e) => setF({ ...f, mechanism: e.target.value })} /></Field>}
            <div className="flex flex-col justify-end gap-2">
              <Checkbox label="Required" hint="Untick for a rotation key that may be absent" checked={f.required} onChange={(v) => setF({ ...f, required: v })} />
              <Button loading={save.isPending} disabled={f.purpose === 'DKIM' ? !f.selector.trim() : !f.mechanism.trim()} onClick={() => save.mutate(undefined)}>Save requirement</Button>
            </div>
          </div>
          {profile && <p className="mt-2 text-xs text-slate-600">{profile.help}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {profile?.hasDefaults && <Button variant="secondary" loading={defaults.isPending} onClick={() => defaults.mutate(profile.id)}>Use {profile.label} defaults</Button>}
            {profile?.discovery && <Button variant="secondary" loading={discover.isPending} onClick={() => discover.mutate(profile.id)}>Read records from {profile.label}</Button>}
          </div>
        </Card>
      );
    }}</QueryView>
  );
}
