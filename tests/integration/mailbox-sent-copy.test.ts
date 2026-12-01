import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../backend/src/core/db.js';
import { listAccounts, updateAccount } from '../../backend/src/services/accounts.js';
import { resetDb, installFakes, createUserSession, addMailbox } from '../helpers/harness.js';

beforeEach(async () => { await resetDb(); installFakes(); });
const ACTOR = { type: 'SYSTEM' as const };

describe('Sent-folder copy setting', () => {
  it('lets an existing SMTP mailbox turn the copy on, without exposing connection details', async () => {
    const s = await createUserSession('sentcopy@fixture.example');
    const mb = await addMailbox(s.workspaceId, 'hello@agency.example', 'GMAIL', { provider: 'SMTP_IMAP', connectionConfig: { smtpHost: 'smtp.hostinger.com', imapHost: 'imap.hostinger.com', username: 'hello@agency.example', appendToSent: false, sentCopyError: { message: 'old', at: '2026-01-01T00:00:00Z' } } });
    const updated = await updateAccount(s.workspaceId, mb.id, { sentCopy: { enabled: true, folder: '' } }, ACTOR);
    expect(updated).toMatchObject({ sentCopy: { enabled: true, folder: null, lastError: null } });
    expect(updated).not.toHaveProperty('connectionConfig');
    const stored = (await db().emailAccount.findUniqueOrThrow({ where: { id: mb.id } })).connectionConfig as Record<string, unknown>;
    expect(stored).toMatchObject({ appendToSent: true, sentFolder: 'Sent', smtpHost: 'smtp.hostinger.com' });
    expect(stored).not.toHaveProperty('sentCopyError');
    const listed = (await listAccounts(s.workspaceId)).find((a) => a.id === mb.id)!;
    expect(listed.sentCopy).toEqual({ enabled: true, folder: null, lastError: null });
  });

  it('refuses the setting for Gmail, which keeps sent mail itself', async () => {
    const s = await createUserSession('sentcopy-gmail@fixture.example');
    const mb = await addMailbox(s.workspaceId);
    await expect(updateAccount(s.workspaceId, mb.id, { sentCopy: { enabled: true } }, ACTOR)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await listAccounts(s.workspaceId))[0].sentCopy).toBeNull();
  });
});
