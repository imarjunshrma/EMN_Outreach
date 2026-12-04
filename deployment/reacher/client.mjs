import { randomUUID } from 'node:crypto';

export function mapResult(raw) {
  if (raw?.syntax?.is_valid_syntax === false) return 'INVALID';
  if (raw?.smtp?.is_catch_all === true && raw.is_reachable !== 'unknown') return 'CATCH_ALL';
  if (raw?.is_reachable === 'unknown' || raw?.smtp?.error) return 'UNKNOWN';
  if (raw?.is_reachable === 'safe' && raw.smtp?.is_deliverable === true && raw.smtp?.is_catch_all === false) return 'VALID';
  if (raw?.is_reachable === 'invalid' && raw.smtp?.is_deliverable === false && raw.smtp?.is_catch_all === false) return 'INVALID';
  return 'UNKNOWN';
}

export function createClient({ url = 'http://127.0.0.1:8080', secret, timeoutMs = 45000, fetcher = fetch } = {}) {
  let active = false;
  async function request(path, options, requestId) {
    return fetcher(new URL(path, url), {
      ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', 'x-request-id': requestId, ...(secret ? { 'x-reacher-secret': secret } : {}) },
    });
  }
  return {
    async health() {
      const response = await request('/version', {}, randomUUID());
      if (!response.ok) throw new Error(`Reacher health HTTP ${response.status}`);
      return response.json();
    },
    async verify(email) {
      const requestId = randomUUID();
      if (active) return { requestId, status: 'TEMPORARY_FAILURE', error: 'CLIENT_BUSY', raw: null };
      active = true;
      const started = Date.now();
      const finish = (status, raw, extra = {}) => ({ requestId, status, raw, durationMs: Date.now() - started, ...extra });
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await request('/v1/check_email', { method: 'POST', body: JSON.stringify({ to_email: email }) }, requestId);
          const raw = await response.json().catch(() => null);
          if ([429, 502, 503, 504].includes(response.status)) {
            const retryAfter = response.headers.get('retry-after');
            const delay = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) : 500 * 2 ** attempt;
            if (attempt < 2 && Number.isFinite(delay) && delay <= 5000) {
              await new Promise(resolve => setTimeout(resolve, Math.max(250, delay)));
              continue;
            }
            return finish('TEMPORARY_FAILURE', raw, { httpStatus: response.status });
          }
          if (!response.ok || typeof raw?.is_reachable !== 'string') return finish('SERVICE_ERROR', raw, { httpStatus: response.status });
          return finish(mapResult(raw), raw, { httpStatus: response.status });
        }
      } catch (error) {
        // A timeout or transport error may follow an accepted request. Avoid an automatic second probe.
        return finish('TEMPORARY_FAILURE', null, { error: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'TRANSPORT_ERROR' });
      } finally {
        active = false;
      }
    },
  };
}
