export type MailboxChoice = {
  id: string;
  emailAddress: string;
  status: string;
  operatorPaused?: boolean;
  dailySendLimit: number;
  sentToday: number;
  sentLastHour?: number;
  sendingWindow?: { participateInRotation?: boolean; hourlySendLimit?: number | null; purpose?: string };
};

export type MailboxReadiness = {
  id: string;
  domainAuthentication?: { ok: boolean; reason?: string | null };
  quota?: { dailyLimit: number };
  policy?: { target: number | null; blocked: boolean; reason: string | null };
};

export function mailboxGroups<T extends MailboxChoice>(accounts: T[], health: MailboxReadiness[], purpose = '') {
  const readiness = new Map(health.map(row => [row.id, row]));
  const domains = new Map<string, Array<{ account: T; remaining: number; reasons: string[]; ready: boolean }>>();
  for (const account of accounts) {
    const info = readiness.get(account.id);
    const dailyLimit = Math.min(info?.quota?.dailyLimit ?? account.dailySendLimit, info?.policy?.target ?? Infinity);
    const remaining = Math.max(0, dailyLimit - account.sentToday);
    const reasons: string[] = [];
    if (account.operatorPaused || account.status !== 'CONNECTED') {
      reasons.push(account.operatorPaused ? 'Paused by operator' : account.status.toLowerCase().replaceAll('_', ' '));
    }
    if (account.sendingWindow?.participateInRotation === false) reasons.push('New campaign assignments disabled');
    if (info?.domainAuthentication?.ok === false) reasons.push(info.domainAuthentication.reason || 'Domain authentication needs attention');
    if (!info?.domainAuthentication) reasons.push('Domain authentication unavailable');
    if (info?.policy?.blocked && info.domainAuthentication?.ok) reasons.push(info.policy.reason || 'Mailbox sending policy blocks sending');
    if (!remaining) reasons.push('Daily limit reached');
    const hourlyLimit = account.sendingWindow?.hourlySendLimit;
    if (hourlyLimit && (account.sentLastHour ?? 0) >= hourlyLimit) reasons.push('Hourly limit reached');
    if (purpose && account.sendingWindow?.purpose !== purpose) reasons.push('Different mailbox purpose');
    const domain = account.emailAddress.split('@').at(-1)?.toLowerCase() || 'Unknown domain';
    const group = domains.get(domain) ?? [];
    group.push({ account, remaining, reasons, ready: !reasons.length });
    domains.set(domain, group);
  }
  return [...domains].map(([domain, rows]) => {
    rows.sort((a, b) => Number(b.ready) - Number(a.ready) || a.reasons.length - b.reasons.length || b.remaining - a.remaining || a.account.emailAddress.localeCompare(b.account.emailAddress));
    const ready = rows.filter(row => row.ready);
    return { domain, rows, ready: ready.length, remaining: ready.reduce((sum, row) => sum + row.remaining, 0) };
  }).sort((a, b) => b.ready - a.ready || b.remaining - a.remaining || a.domain.localeCompare(b.domain));
}

export const MAILBOX_PURPOSES = [
  { value: '', label: 'General use' },
  { value: 'job_applications', label: 'Job applications' },
  { value: 'client_outreach', label: 'Client outreach' },
];
