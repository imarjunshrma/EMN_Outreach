import { expect, it } from 'vitest';
import { readSettings } from '../../backend/src/services/workspace.js';

it('defaults the optional campaign identity gate to off and honors explicit admin selection', () => {
  expect(readSettings({}).prospectAddressIdentityRequired).toBe(false);
  expect(readSettings({ prospectAddressIdentityRequired: true }).prospectAddressIdentityRequired).toBe(true);
  expect(readSettings({ prospectAddressIdentityRequired: false }).prospectAddressIdentityRequired).toBe(false);
});

it('guards final-send identity enforcement with the same workspace setting', async () => {
  const { readFile } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const source = await readFile(resolve(process.cwd(), 'backend/src/services/engine.ts'), 'utf8');
  const authorization = source.slice(source.indexOf('const authorized = await db().$executeRaw'), source.indexOf('if (!authorized)'));
  expect(authorization).toContain('NOT (${readSettings(freshWorkspace.settings).prospectAddressIdentityRequired}) OR assessment."status" = \'VERIFIED\'');
});
