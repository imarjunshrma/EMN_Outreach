// Provider capability registry. "implemented" means an adapter exists in this codebase (still needs a
// live credential test); "manual" means the platform shows instructions but cannot automate it;
// "not_supported" means the vendor offers no suitable public API (as far as reviewed). Nothing here
// claims an API that has not been reviewed.

export type CapabilityState = 'implemented' | 'manual' | 'not_supported' | 'unreviewed';
export interface ProviderCapabilities {
  id: string; name: string; kind: 'registrar_dns' | 'mailbox_provider' | 'mailbox_infrastructure';
  capabilities: Record<'registerDomain' | 'dnsRead' | 'dnsWrite' | 'mailboxCreate' | 'mailboxDelete' | 'mailboxStatus' | 'credentialRetrieval' | 'usageInfo', CapabilityState>;
  notes: string;
}

const none = { registerDomain: 'manual', dnsRead: 'manual', dnsWrite: 'manual', mailboxCreate: 'manual', mailboxDelete: 'manual', mailboxStatus: 'manual', credentialRetrieval: 'manual', usageInfo: 'manual' } as const;

export const PROVIDER_REGISTRY: ProviderCapabilities[] = [
  { id: 'cloudflare', name: 'Cloudflare', kind: 'registrar_dns', capabilities: { ...none, registerDomain: 'not_supported', dnsRead: 'implemented', dnsWrite: 'implemented', mailboxCreate: 'not_supported', mailboxDelete: 'not_supported', mailboxStatus: 'not_supported', credentialRetrieval: 'not_supported', usageInfo: 'not_supported' }, notes: 'DNS records via API v4 with a scoped API token. Cloudflare Registrar has no public API for new registrations — register in the dashboard.' },
  { id: 'godaddy', name: 'GoDaddy', kind: 'registrar_dns', capabilities: { ...none, dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'not_supported', mailboxDelete: 'not_supported', mailboxStatus: 'not_supported', credentialRetrieval: 'not_supported', usageInfo: 'not_supported' }, notes: 'Use manual DNS guidance. An adapter can be added after reviewing GoDaddy\'s current API access rules.' },
  { id: 'namecheap', name: 'Namecheap', kind: 'registrar_dns', capabilities: { ...none, dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'not_supported', mailboxDelete: 'not_supported', mailboxStatus: 'not_supported', credentialRetrieval: 'not_supported', usageInfo: 'not_supported' }, notes: 'Namecheap API requires whitelisted IPs; manual DNS guidance for now.' },
  { id: 'google_workspace', name: 'Google Workspace', kind: 'mailbox_provider', capabilities: { ...none, registerDomain: 'not_supported', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'implemented', credentialRetrieval: 'not_supported' }, notes: 'Mailboxes are connected with OAuth (implemented). Creating users needs the Admin SDK with domain-wide admin consent — not automated.' },
  { id: 'microsoft_365', name: 'Microsoft 365', kind: 'mailbox_provider', capabilities: { ...none, registerDomain: 'not_supported', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'implemented', credentialRetrieval: 'not_supported' }, notes: 'Mailboxes connected with OAuth (implemented). User provisioning via Graph needs admin application permissions — not automated.' },
  { id: 'primeforge', name: 'Primeforge', kind: 'mailbox_infrastructure', capabilities: { registerDomain: 'unreviewed', dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'unreviewed', credentialRetrieval: 'unreviewed', usageInfo: 'unreviewed' }, notes: 'No public API documentation reviewed. Provision in their dashboard, then connect the mailboxes here with OAuth/SMTP.' },
  { id: 'maildoso', name: 'Maildoso', kind: 'mailbox_infrastructure', capabilities: { registerDomain: 'unreviewed', dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'unreviewed', credentialRetrieval: 'unreviewed', usageInfo: 'unreviewed' }, notes: 'No public API documentation reviewed. Provision in their dashboard, then connect via SMTP/IMAP.' },
  { id: 'icemail', name: 'Icemail', kind: 'mailbox_infrastructure', capabilities: { registerDomain: 'unreviewed', dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'unreviewed', credentialRetrieval: 'unreviewed', usageInfo: 'unreviewed' }, notes: 'No public API documentation reviewed. Provision in their dashboard, then connect the mailboxes here.' },
  { id: 'mailpool', name: 'Mailpool', kind: 'mailbox_infrastructure', capabilities: { registerDomain: 'unreviewed', dnsRead: 'unreviewed', dnsWrite: 'unreviewed', mailboxCreate: 'unreviewed', mailboxDelete: 'unreviewed', mailboxStatus: 'unreviewed', credentialRetrieval: 'unreviewed', usageInfo: 'unreviewed' }, notes: 'Mailpool states that its API covers domains, mailboxes and DNS, but its API reference is provided on request and has not been reviewed here. Mailboxes connect over SMTP/IMAP. Copy each domain\'s DKIM selector and SPF value from Mailpool\'s DNS records into Domains → Provider DNS records.' },
  { id: 'custom_smtp', name: 'Custom SMTP provider', kind: 'mailbox_infrastructure', capabilities: { registerDomain: 'manual', dnsRead: 'manual', dnsWrite: 'manual', mailboxCreate: 'manual', mailboxDelete: 'manual', mailboxStatus: 'manual', credentialRetrieval: 'manual', usageInfo: 'manual' }, notes: 'Any SMTP/IMAP sending service. Enter the DKIM selector and SPF mechanism your provider publishes.' },
];

// ----------------------------------------------------------------------------------------------------------------------
// Domain authentication profiles. A profile says which mailbox connections a provider serves and which DNS records it
// is known to require. Providers that assign selectors per domain (Mailpool, most SMTP services) have no defaults: their
// actual records must come from the provider (API discovery when an adapter exists, otherwise administrator entry).
// Adding a provider means adding a profile here; verification never relies on a global selector list.

export type MailboxConnection = 'GMAIL' | 'MICROSOFT' | 'SMTP_IMAP';
export interface DkimDefault { selector: string; recordType: 'TXT' | 'CNAME'; required: boolean }
export interface DomainAuthProfile {
  providerId: string;
  label: string;
  mailboxConnections: MailboxConnection[];
  /** Selectors the provider uses for every domain. Empty means the selector is assigned per domain. */
  dkimDefaults: DkimDefault[];
  /** SPF mechanisms the provider publishes for every customer. Empty means it must be entered per domain. */
  spfDefaults: string[];
  dkimRecordTypes: Array<'TXT' | 'CNAME'>;
  configurationHelp: string;
}

export const DOMAIN_AUTH_PROFILES: DomainAuthProfile[] = [
  { providerId: 'google_workspace', label: 'Google Workspace', mailboxConnections: ['GMAIL'], dkimDefaults: [{ selector: 'google', recordType: 'TXT', required: true }], spfDefaults: ['include:_spf.google.com'], dkimRecordTypes: ['TXT'],
    configurationHelp: 'Google Admin → Apps → Google Workspace → Gmail → Authenticate email. The default selector is "google"; a custom prefix must be entered here.' },
  { providerId: 'microsoft_365', label: 'Microsoft 365', mailboxConnections: ['MICROSOFT'], dkimDefaults: [{ selector: 'selector1', recordType: 'CNAME', required: true }, { selector: 'selector2', recordType: 'CNAME', required: true }], spfDefaults: ['include:spf.protection.outlook.com'], dkimRecordTypes: ['CNAME'],
    configurationHelp: 'Microsoft Defender → Email authentication settings → DKIM shows both CNAME targets for this domain.' },
  { providerId: 'mailpool', label: 'Mailpool', mailboxConnections: ['SMTP_IMAP'], dkimDefaults: [], spfDefaults: [], dkimRecordTypes: ['TXT', 'CNAME'],
    configurationHelp: 'Mailpool assigns a DKIM selector per domain (for example "abc123._domainkey"). Copy the record name and value exactly from the domain\'s DNS records in Mailpool.' },
  { providerId: 'custom_smtp', label: 'Custom SMTP provider', mailboxConnections: ['SMTP_IMAP'], dkimDefaults: [], spfDefaults: [], dkimRecordTypes: ['TXT', 'CNAME'],
    configurationHelp: 'Enter the DKIM selector, record type and SPF mechanism published by your sending provider.' },
];

export const LEGACY_DKIM_PROVIDER = 'legacy';
export const authProfile = (providerId: string) => DOMAIN_AUTH_PROFILES.find(p => p.providerId === providerId) ?? null;
export const providerLabel = (providerId: string) => providerId === LEGACY_DKIM_PROVIDER ? 'Unspecified (legacy selector)' : authProfile(providerId)?.label ?? providerId;

export type MailboxAuthenticationIdentity = { provider: string; sendingProvider?: string | null; emailAddress?: string; connectionConfig?: unknown };

export function usesGoogleSmtp(config: unknown) {
  const smtp = config as { smtpHost?: unknown; smtpPort?: unknown; smtpSecure?: unknown } | null;
  return typeof smtp?.smtpHost === 'string' && smtp.smtpHost.trim().toLowerCase() === 'smtp.gmail.com'
    && ((smtp.smtpPort === 465 && smtp.smtpSecure === true) || (smtp.smtpPort === 587 && smtp.smtpSecure === false));
}

export function isGoogleConsumerDomain(domain: string | undefined) {
  return domain === 'gmail.com' || domain === 'googlemail.com';
}

export function googleManagesMailboxAuthentication(account: MailboxAuthenticationIdentity) {
  const domain = account.emailAddress?.split('@').at(-1)?.toLowerCase();
  return isGoogleConsumerDomain(domain)
    && (account.provider === 'GMAIL' || (account.provider === 'SMTP_IMAP' && usesGoogleSmtp(account.connectionConfig)));
}

/** Resolve the actual Google transport first, then use the administrator's profile for other SMTP connections. */
export function mailboxProviderId(account: MailboxAuthenticationIdentity): string | null {
  if (account.provider === 'GMAIL' || (account.provider === 'SMTP_IMAP' && usesGoogleSmtp(account.connectionConfig))) return 'google_workspace';
  if (account.provider === 'MICROSOFT') return 'microsoft_365';
  const profile = account.sendingProvider ? authProfile(account.sendingProvider) : null;
  return account.provider === 'SMTP_IMAP' && profile?.mailboxConnections.includes('SMTP_IMAP') ? profile.providerId : null;
}

/** Version of the persisted authentication verdict. Gates refuse verdicts written by any other checker version. */
export const AUTH_SUMMARY_VERSION = 2;
