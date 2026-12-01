import { describe, expect, it } from 'vitest';
import { resolveSentFolder } from '../../integrations/src/email/smtp-imap.js';

const box = (folders: Array<{ path: string; specialUse?: string }>) => ({ list: async () => folders }) as never;

describe('saving a copy of sent mail on SMTP/IMAP mailboxes', () => {
  it("uses the server's special-use Sent folder (Hostinger/Dovecot style INBOX.Sent)", async () => {
    expect(await resolveSentFolder(box([{ path: 'INBOX' }, { path: 'INBOX.Sent', specialUse: '\\Sent' }, { path: 'INBOX.Drafts', specialUse: '\\Drafts' }]), 'Sent')).toBe('INBOX.Sent');
  });

  it('falls back to common names when the server does not mark the folder', async () => {
    expect(await resolveSentFolder(box([{ path: 'INBOX' }, { path: 'INBOX.Sent' }]), 'Sent')).toBe('INBOX.Sent');
    expect(await resolveSentFolder(box([{ path: 'INBOX' }, { path: 'Sent Items' }]), null)).toBe('Sent Items');
  });

  it('honours a folder the user named, and never fails when listing is refused', async () => {
    expect(await resolveSentFolder(box([{ path: 'Outbound copies' }, { path: 'Sent', specialUse: '\\Sent' }]), 'Outbound copies')).toBe('Outbound copies');
    expect(await resolveSentFolder({ list: async () => { throw new Error('denied'); } } as never, 'Sent')).toBe('Sent');
  });
});
