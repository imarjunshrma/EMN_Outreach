import { describe, expect, it } from 'vitest';
import { domainWideVerdict } from '../../backend/src/services/domain-auth.js';

describe('DMARC sending gate', () => {
  it('allows a published p=none record (WARN) as advice, not a hold', () => {
    expect(domainWideVerdict({ spfStatus: 'PASS', spfIssue: null, dmarcStatus: 'WARN', dmarcIssue: 'DMARC policy is p=none (monitoring only).' })).toEqual({ ok: true, reason: null });
  });
  it('still holds sending for missing or unknown DMARC and for a weak SPF', () => {
    expect(domainWideVerdict({ spfStatus: 'PASS', spfIssue: null, dmarcStatus: 'FAIL', dmarcIssue: 'No DMARC record.' }).ok).toBe(false);
    expect(domainWideVerdict({ spfStatus: 'PASS', spfIssue: null, dmarcStatus: 'UNKNOWN', dmarcIssue: null }).ok).toBe(false);
    expect(domainWideVerdict({ spfStatus: 'WARN', spfIssue: 'SPF ends with +all', dmarcStatus: 'PASS', dmarcIssue: null }).ok).toBe(false);
  });
});
