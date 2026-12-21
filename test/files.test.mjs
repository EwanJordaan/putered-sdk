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
    assert.deepEqual([...init.body], [255, 0]);
    return Response.json({ ok: true });
  });
  await f.write('a #?%/b', Buffer.from([255, 0]));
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

test('streaming uploads encode string chunks to Uint8Array and enforce the 4 MiB limit', async () => {
  const received = [];
  const f = await files(async (_url, init) => {
    for await (const chunk of init.body) {
      assert.ok(chunk instanceof Uint8Array, 'expected stream chunks to be Uint8Array');
      received.push(Buffer.from(chunk));
    }
    return Response.json({ ok: true });
  });

  async function* validStream() {
    yield 'hello ';
    yield new Uint8Array(Buffer.from('world!'));
  }
  await f.write('greeting.txt', validStream());
  assert.equal(Buffer.concat(received).toString('utf8'), 'hello world!');

  async function* oversizedStream() {
    yield Buffer.alloc(2 * 1024 * 1024);
    yield 'x'.repeat(2 * 1024 * 1024 + 1);
  }
  await assert.rejects(f.write('big.bin', oversizedStream()), e =>
    e instanceof PuteredError && e.code === 'FILE_TOO_LARGE' && e.path === 'big.bin' && e.operation === 'write');
});

test('all path-taking methods validate paths and enforce 256-file batch and duplicate limits before network I/O', async () => {
  let calls = 0;
  const f = await files(() => { calls++; return Response.json({ ok: true }); });

  const invalidCalls = [
    () => f.exists(''),
    () => f.stat('a\0b'),
    () => f.mkdir(''),
    () => f.remove(''),
    () => f.copy('', 'b'),
    () => f.copy('a', ''),
    () => f.move('', 'b'),
    () => f.move('a', ''),
    () => f.list(''),
    () => f.tree(''),
    () => f.writeMany({ '': 'x' }),
    () => f.readMany(['']),
    () => f.edit('', { oldText: 'a', newText: 'b' }),
    () => f.glob('*.ts', { path: '' }),
    () => f.search('foo', { path: '' }),
    () => f.watch('', () => {}),
  ];
  for (const fn of invalidCalls) {
    await assert.rejects(fn(), { code: 'INVALID_INPUT' });
  }

  const tooManyWrite = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`f${i}.txt`, 'x']));
  await assert.rejects(f.writeMany(tooManyWrite), { code: 'INVALID_INPUT', operation: 'writeMany' });

  const tooManyRead = Array.from({ length: 257 }, (_, i) => `f${i}.txt`);
  await assert.rejects(f.readMany(tooManyRead), { code: 'INVALID_INPUT', operation: 'readMany' });

  await assert.rejects(f.readMany(['a.txt', 'b.txt', 'a.txt']), { code: 'INVALID_INPUT', path: 'a.txt', operation: 'readMany' });
  assert.equal(calls, 0);
});

test('tree text formatting normalizes /workspace and ./ prefixes and sorts children deterministically', async () => {
  const modifiedAt = '2026-01-01T00:00:00.000Z';
  const f = await files(() => Response.json({
    results: [
      { name: 'z.ts', path: '/workspace/src/z.ts', type: 'file', size: 1, modifiedAt },
      { name: 'nested', path: './src/nested', type: 'directory', size: 0, modifiedAt },
      { name: 'b.ts', path: '/workspace/src/nested/b.ts', type: 'file', size: 1, modifiedAt },
      { name: 'a.ts', path: 'src/nested/a.ts', type: 'file', size: 1, modifiedAt },
      { name: 'index.ts', path: './src/index.ts', type: 'file', size: 1, modifiedAt },
    ],
  }));

  const rendered = await f.tree('/workspace/src', { format: 'text' });
  assert.equal(rendered, [
    '/workspace/src',
    '├── index.ts',
    '├── nested',
    '│   ├── a.ts',
    '│   └── b.ts',
    '└── z.ts',
  ].join('\n'));
});

test('watch detects same-size same-timestamp version changes and respects onError vs unhandled done rejection', async () => {
  const modifiedAt = '2026-01-01T00:00:00.000Z';
  let poll = 0;
  const f = await files(() => {
    poll++;
    if (poll === 1) {
      return Response.json({ results: [{ name: 'a.txt', path: 'a.txt', type: 'file', size: 4, modifiedAt, version: 'v1' }] });
    }
    if (poll === 2) {
      return Response.json({ results: [{ name: 'a.txt', path: 'a.txt', type: 'file', size: 4, modifiedAt, version: 'v2' }] });
    }
    return Response.json({ error: 'boom', code: 'INTERNAL_ERROR' }, { status: 500 });
  });

  const events = [];
  const handledErrors = [];
  const watcher = await f.watch('.', event => { events.push(event); }, {
    intervalMs: 100,
    onError: error => handledErrors.push(error),
  });
  await watcher.done;
  assert.deepEqual(events, [{ path: 'a.txt', type: 'modify' }]);
  assert.equal(handledErrors.length, 1);
  assert.equal(handledErrors[0].code, 'INTERNAL_ERROR');

  let pollNoHandler = 0;
  const f2 = await files(() => {
    pollNoHandler++;
    if (pollNoHandler === 1) return Response.json({ results: [] });
    return Response.json({ error: 'fatal', code: 'INTERNAL_ERROR' }, { status: 500 });
  });
  const watcher2 = await f2.watch('.', () => {}, { intervalMs: 100 });
  await assert.rejects(watcher2.done, { code: 'INTERNAL_ERROR' });
});
