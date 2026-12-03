import { Notice } from '@/components/ui';

/* eslint-disable @typescript-eslint/no-explicit-any */
const RESULT_TEXT: Record<string, string> = {
  VALID: 'The mail server accepted this address and rejected a randomized address. This gives mailbox-specific evidence.',
  INVALID: 'The check found invalid address syntax, an unusable mail domain, or a definitive recipient rejection.',
  CATCH_ALL: 'This domain accepts every address, so the mailbox cannot be confirmed. Emailing it may bounce.',
  PENDING: 'Verification is in progress.',
  TEMPORARY_FAILURE: 'The verification infrastructure or receiving server gave a temporary failure.',
  UNKNOWN: 'The check could not confirm the mailbox. Campaign sending is blocked.',
  RISKY: 'The check found address risk signals. Campaign sending is blocked.',
  ROLE_BASED: 'This is a shared address (like info@ or sales@).',
};

const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null);

/** Plain-language state of one first-party verification: waiting, checking, retrying (why and when), failed or done. */
export function VerificationProgress({ id, data }: { id: string; data: any }) {
  const d = data?.details ?? {};
  const state: string = d.state ?? 'QUEUED';
  if (state === 'COMPLETE') {
    const smtpNote = d.smtp?.reason ? ` ${d.smtp.reason}` : '';
    return (
      <Notice kind={data.result === 'VALID' ? 'success' : data.result === 'INVALID' ? 'danger' : 'warning'}>
        <b>{data.result}</b>: {RESULT_TEXT[data.result] ?? ''}
        <span className="mt-1 block text-xs">DNS {d.dns?.status ?? '—'} · mail server {d.smtp?.classification ?? '—'} · risk {d.risk?.score ?? '—'}/100{d.attributes?.disposable ? ' · disposable' : ''}{d.attributes?.roleBased ? ' · role-based' : ''}{d.attributes?.freeProvider ? ' · free provider' : ''}.{smtpNote}</span>
      </Notice>
    );
  }
  if (state === 'FAILED') return <Notice kind="danger">The check could not finish: {d.error ?? 'unknown error'}. Try again later.</Notice>;
  if (state === 'RETRYING') {
    return (
      <Notice kind="warning">
        Waiting to try again (attempt {(d.attempt ?? 1) + 1} of {d.maxAttempts ?? 4}){d.nextRetryAt ? `, around ${time(d.nextRetryAt)}` : ''}. {d.retryReason ?? 'The mail server did not give a final answer.'}
        <span className="mt-1 block text-xs">Some servers ask senders to come back later (greylisting). If it still has no answer after the last attempt, the result is a temporary failure.</span>
      </Notice>
    );
  }
  if (state === 'PROCESSING') return <Notice>Checking now: DNS, then the mail server…</Notice>;
  return <Notice>Waiting in the queue (check {id.slice(0, 8)}). This usually takes a few seconds.</Notice>;
}

/** How often to refresh: quickly while waiting or checking, slowly while waiting for a retry, never once finished. */
export function verificationPollMs(data: any): number | undefined {
  const state = data?.details?.state;
  if (state === 'COMPLETE' || state === 'FAILED' || state === 'CANCELLED') return undefined;
  return state === 'RETRYING' ? 30_000 : 2_000;
}
