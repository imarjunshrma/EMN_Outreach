'use client';

/* eslint-disable @typescript-eslint/no-explicit-any */
import { useWsQuery } from '@/lib/hooks';
import { fmtDate } from '@/lib/format';
import { Badge, Modal, Notice, QueryView } from '@/components/ui';

/** The exact email as stored for sending: sender, recipient, subject, full text (signature and footer included). */
export function SentEmailModal({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useWsQuery<any>(`/outbound/${id}`);
  return (
    <Modal open wide title="Email details" onClose={onClose}>
      <QueryView q={q}>
        {(o) => (
          <div className="space-y-3 text-sm">
            <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1">
              <dt className="text-slate-500">From</dt><dd>{o.emailAccount?.emailAddress ?? '—'}</dd>
              <dt className="text-slate-500">To</dt><dd>{o.toAddress}</dd>
              <dt className="text-slate-500">Subject</dt><dd>{o.subject || '(reply in the same thread)'}</dd>
              <dt className="text-slate-500">Status</dt><dd><Badge>{o.status}</Badge>{o.factCheckStatus && o.factCheckStatus !== 'NOT_REQUIRED' && <> <Badge>fact-check {o.factCheckStatus.toLowerCase()}</Badge></>}</dd>
              <dt className="text-slate-500">Sent</dt><dd>{o.sentAt ? fmtDate(o.sentAt) : 'Not sent'}</dd>
              {o.lastError && <><dt className="text-slate-500">Note</dt><dd className="text-red-700">{o.lastError}</dd></>}
            </dl>
            {o.bodyText
              ? <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-3 font-sans text-sm">{o.bodyText}</pre>
              : <Notice>The email content has not been prepared yet.</Notice>}
            {o.claims?.length > 0 && <div>
              <p className="font-medium">Facts this email is based on</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">{o.claims.map((c: any) => <li key={c.id}>{c.text} <a className="text-brand-700 underline" href={c.evidence?.url} target="_blank" rel="noreferrer noopener">source</a></li>)}</ul>
            </div>}
            <p className="text-xs text-slate-500">This is the plain-text version exactly as submitted to the mailbox, including your signature and the unsubscribe footer.</p>
          </div>
        )}
      </QueryView>
    </Modal>
  );
}

