import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, mapResult } from './client.mjs';

test('uses mailbox-level evidence and preserves unknown', () => {
  assert.equal(mapResult({ is_reachable: 'unknown', mx: { accepts_mail: true } }), 'UNKNOWN');
  assert.equal(mapResult({ is_reachable: 'safe', smtp: { is_deliverable: true, is_catch_all: false } }), 'VALID');
  assert.equal(mapResult({ is_reachable: 'invalid', syntax: { is_valid_syntax: false } }), 'INVALID');
  assert.equal(mapResult({ is_reachable: 'risky', smtp: { is_catch_all: true } }), 'CATCH_ALL');
});

test('preserves raw JSON and sends the documented secret header', async () => {
  const raw = { is_reachable: 'unknown', debug: { reacher_version: '0.11.11' } };
  const client = createClient({ secret: 'test-secret', fetcher: async (url, options) => {
    assert.equal(url.pathname, '/v1/check_email');
    assert.equal(options.headers['x-reacher-secret'], 'test-secret');
    assert.ok(options.headers['x-request-id']);
    assert.deepEqual(JSON.parse(options.body), { to_email: 'test@example.test' });
    return Response.json(raw);
  } });
  assert.deepEqual((await client.verify('test@example.test')).raw, raw);
});

test('bounded retries for 503 and returns a structured timeout', async () => {
  let attempts = 0;
  const client = createClient({ fetcher: async () => {
    attempts++;
    return Response.json({}, { status: 503, headers: { 'retry-after': '0' } });
  } });
  assert.equal((await client.verify('test@example.test')).status, 'TEMPORARY_FAILURE');
  assert.equal(attempts, 3);
  const timed = createClient({ fetcher: async () => { throw new DOMException('timeout', 'TimeoutError'); } });
  assert.equal((await timed.verify('test@example.test')).error, 'TIMEOUT');
});
