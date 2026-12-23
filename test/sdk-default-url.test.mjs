import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Putered } from '../dist/client/sdk.js';

test('clients always use the hosted endpoint and preserve its compute path', async () => {
  const client = new Putered({ apiKey: 'x'.repeat(32), fetch: async (url, options) => {
    assert.equal(url, 'https://putered.com/api/compute/v1/environments');
    assert.equal(options.headers.Authorization, `Bearer ${'x'.repeat(32)}`);
    assert.equal(options.method, 'POST');
    return Response.json({ id: 'env_hosted', status: 'active', settings: {} });
  } });
  assert.equal((await client.create()).id, 'env_hosted');
});

test('custom baseUrl and malformed client options are rejected', async () => {
  for (const invalid of [null, []])
    assert.throws(() => new Putered(invalid), error => error.code === 'INVALID_INPUT');
  for (const baseUrl of ['http://127.0.0.1:3000/', 'https://putered.com/api/compute', '', null, 'https://putered.com/?token=secret'])
    assert.throws(() => new Putered({ baseUrl, apiKey: 'x'.repeat(32) }), error => error.code === 'INVALID_INPUT');
});
