import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Putered } from '@putered/sdk/celld';

test('cell settings are flat, checked, and private when logged', async () => {
  let calls = 0;
  const client = new Putered({ apiKey: 'z'.repeat(32), defaults: { timeoutMs: 500, compute: 'nano' },
    fetch: async (_, init) => {
      calls++;
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { engine: 'celld-ts', name: 'test', settings: {
        compute: 'small', timeoutMs: 500, env: { SECRET: 'hidden-value' },
      } });
      return Response.json({ ...body, id: 'env_test', status: 'active' });
    } });
  const cell = await client.create({ name: 'test', compute: 'small', env: { SECRET: 'hidden-value' } });
  assert.equal(cell.settings.compute, 'small');
  assert.ok(!JSON.stringify(cell).includes('hidden-value'));
  await assert.rejects(client.create({ isolation: 'sandbox', backend: 'celld' }), { code: 'INVALID_INPUT' });
  await assert.rejects(client.create({ settings: {} }), { code: 'INVALID_INPUT' });
  assert.equal(calls, 1);
});
