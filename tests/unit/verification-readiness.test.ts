import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { verifyGmailPushToken } from '../../backend/src/services/gmail-push.js';
import { benchmarkPrediction } from '../../backend/src/services/verification-readiness.js';
import { SmartleadAdapter } from '../../integrations/src/providers/index.js';

describe('production verification contracts', () => {
  it('requires mailbox-specific evidence when scoring a positive prediction', () => {
    const smtp = { classification: 'ACCEPTED_BUT_UNCONFIRMED', code: 250 };
    expect(benchmarkPrediction('VALID', { smtp })).toBe('INCONCLUSIVE');
    expect(benchmarkPrediction('VALID', { smtp, catchAll: { status: 'NOT_CATCH_ALL', controlClassification: 'USER_UNKNOWN' } })).toBe('EXISTS');
    expect(benchmarkPrediction('INVALID', { dns: { status: 'DNS_ERROR' } })).toBe('INCONCLUSIVE');
    expect(benchmarkPrediction('INVALID', { smtp: { classification: 'USER_UNKNOWN' } })).toBe('ABSENT');
  });

  it('verifies the Google signature, audience and authenticated service identity', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const now = Math.floor(Date.now() / 1000);
    const sender = 'pubsub@example.iam.gserviceaccount.com';
    const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encoded({ kid: 'fixture', alg: 'RS256' });
    const claims = encoded({ iss: 'https://accounts.google.com', aud: 'test-audience', email: sender, email_verified: true, iat: now, exp: now + 3600 });
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey).toString('base64url');
    const keys = async () => [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture' }];
    const token = `Bearer ${header}.${claims}.${signature}`;
    expect(await verifyGmailPushToken(token, 'test-audience', sender, keys)).toBe(true);
    expect(await verifyGmailPushToken(token, 'other', sender, keys)).toBe(false);
    expect(await verifyGmailPushToken(`Bearer ${header}.${claims}.invalid`, 'test-audience', sender, keys)).toBe(false);
  });

  it('uses the published Smartlead lookup, block, removal and upload contracts', async () => {
    const requests: Array<{ path: string; method?: string; body?: string }> = [];
    const adapter = new SmartleadAdapter(async (url, init) => {
      const request = new URL(url);
      requests.push({ path: request.pathname, method: init?.method, body: String(init?.body ?? '') });
      expect(request.searchParams.get('api_key')).toBe('fixture');
      if (request.pathname.endsWith('/leads/')) return Response.json({ id: 5, email: 'a@example.test', lead_campaign_data: [{ campaign_id: 1, client_id: 2 }] });
      if (request.pathname.endsWith('get-domain-block-list')) return Response.json([]);
      if (request.pathname.endsWith('/leads') && init?.method === 'POST') return Response.json({ ok: true, upload_count: 0 });
      return Response.json({ success: true, ok: true });
    });
    expect(await adapter.findLead('fixture', 'a@example.test')).toMatchObject({ id: 5 });
    await adapter.blockAddress('fixture', 'a@example.test', 2);
    await adapter.removeFromCampaign('fixture', '1', 5);
    expect(await adapter.addLeads('fixture', '1', [{ email: 'a@example.test' }])).toEqual({ uploaded: 0 });
    expect(requests[2].body).toBe(JSON.stringify({ domain_block_list: ['a@example.test'], client_id: 2 }));
    expect(requests[3]).toMatchObject({ method: 'DELETE', path: '/api/v1/campaigns/1/leads/5' });
    expect(JSON.parse(requests[4].body!)).toMatchObject({ settings: { ignore_global_block_list: false, ignore_unsubscribe_list: false } });
  });
});
