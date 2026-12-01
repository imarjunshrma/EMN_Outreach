import { describe, expect, it } from 'vitest';
import { classifyPixelRequest, SCANNER_WINDOW_MS } from '../../backend/src/services/ops.js';

const now = new Date('2026-12-03T10:00:00Z');
const longAgo = new Date(now.getTime() - 3_600_000);
const ua = (agent: string, extra: Record<string, string> = {}) => ({ headers: { 'user-agent': agent, ...extra }, sentAt: longAgo, now });
const IPHONE_MAIL = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

describe('tracking pixel request classification', () => {
  it('treats Apple Mail Privacy Protection pre-fetches as automated, by agent or by Apple address', () => {
    expect(classifyPixelRequest(ua('Mozilla/5.0'))).toBe('apple_privacy_proxy');
    expect(classifyPixelRequest({ ...ua(IPHONE_MAIL), ip: '17.58.101.24' })).toBe('apple_privacy_proxy');
    expect(classifyPixelRequest({ ...ua(IPHONE_MAIL), ip: '::ffff:17.1.2.3' })).toBe('apple_privacy_proxy');
  });

  it('counts the Gmail and Yahoo on-open image proxies as estimated opens, not as bots', () => {
    expect(classifyPixelRequest(ua('Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)'))).toBe('image_proxy');
    expect(classifyPixelRequest(ua('YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html'))).toBe('image_proxy');
  });

  it('excludes security scanners, prefetch, HEAD probes, HTTP libraries and missing agents', () => {
    for (const agent of ['Mozilla/5.0 (compatible; Proofpoint URL Defense)', 'Mimecast Security Scanner', 'Barracuda Sentinel (EE)', 'python-requests/2.31', 'curl/8.4.0', 'Go-http-client/1.1', 'Mozilla/5.0 HeadlessChrome/120.0', 'Googlebot/2.1', ''])
      expect(classifyPixelRequest(ua(agent))).toBe('scanner');
    expect(classifyPixelRequest(ua(IPHONE_MAIL, { 'sec-purpose': 'prefetch' }))).toBe('scanner');
    expect(classifyPixelRequest({ ...ua(IPHONE_MAIL), method: 'HEAD' })).toBe('scanner');
  });

  it('treats a fetch within seconds of sending as a delivery-time scan', () => {
    expect(classifyPixelRequest({ ...ua(IPHONE_MAIL), sentAt: new Date(now.getTime() - SCANNER_WINDOW_MS + 1000) })).toBe('scanner');
    expect(classifyPixelRequest({ ...ua(IPHONE_MAIL), sentAt: new Date(now.getTime() - SCANNER_WINDOW_MS - 1000) })).toBe('direct');
  });

  it('leaves ordinary mail clients as direct (still only an estimate)', () => {
    expect(classifyPixelRequest(ua('Mozilla/4.0 (compatible; ms-office; MSOffice 16)'))).toBe('direct');
    expect(classifyPixelRequest(ua('Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.17126)'))).toBe('direct');
    expect(classifyPixelRequest(ua('Thunderbird/115.0'))).toBe('direct');
  });
});
