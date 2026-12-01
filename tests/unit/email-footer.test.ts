import { describe, expect, it } from 'vitest';
import { buildFooter } from '../../backend/src/services/engine.js';

const ws = { senderLegalName: 'Elite Media Networks', name: 'WS', postalAddress: '1 Test Street\nJaipur' };

describe('campaign email footer setting', () => {
  it('adds the footer by default', () => {
    expect(buildFooter({ ...ws, settings: {} }, 'https://x.test/u/t')).toContain('unsubscribe here: https://x.test/u/t');
    expect(buildFooter(ws, 'https://x.test/u/t')).toContain('Elite Media Networks, 1 Test Street, Jaipur');
  });
  it('adds nothing when the workspace turns the footer off', () => {
    expect(buildFooter({ ...ws, settings: { emailFooterEnabled: false } }, 'https://x.test/u/t')).toBe('');
  });
});
