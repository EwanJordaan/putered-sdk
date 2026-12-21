import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Putered, PuteredError } from '../dist/client/sdk.js';

async function files(fetch) {
  const sdk = new Putered({ apiKey: 'a'.repeat(32), config: {}, fetch: (url, init) =>
    url.endsWith('/environments') ? Response.json({ id: 'env_test', settings: {}, tools: [] }) : fetch(url, init) });
  return (await sdk.environments.create()).files;
}

test('files encode special names, keep bytes intact and reject oversized batches locally', async () => {
  let calls = 0;
  const f = await files((url, init) => {
    calls++;
    assert.equal(new URL(url).searchParams.get('path'), 'a #?%/b');
    assert.equal(init.method, 'PUT');
    assert.deepEqual([...init.body], [255,0]);
    return Response.json({ ok: true });
  });
  await f.write('a #?%/b', Buffer.from([255,0]));
  await assert.rejects(f.writeMany({ a: Buffer.alloc(4194304), b: '1' }), { code: 'FILE_TOO_LARGE', path: 'b' });
  assert.equal(calls, 1);
});

test('file responses are checked and typed errors preserve operation and path', async () => {
  const f = await files(url => url.endsWith('readMany') ?
    Response.json({ files: [{ path: 'other', data: 'YQ==' }] }) :
    Response.json({ error: 'missing', code: 'FILE_NOT_FOUND', operation: 'read', path: 'file' }, { status: 404 }));
  await assert.rejects(f.readMany(['file']), { code: 'PROTOCOL_ERROR' });
  await assert.rejects(f.read('file'), e => e instanceof PuteredError && e.operation === 'read' &&
    e.path === 'file' && e.code === 'FILE_NOT_FOUND' && e.status === 404);
});
