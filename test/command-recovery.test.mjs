import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { Putered } from '../dist/client/sdk.js';

const id = 'env_recovery', jobId = '6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11';
const path = `/environments/${id}/commands/${jobId}`;
const result = { stdout: 'ok', stdoutBase64: 'b2s=', stderr: '', exitCode: 0, durationMs: 1, hostDurationMs: 2 };
const snapshot = (cursor, output, extra = {}) => ({ id: jobId, environmentId: id,
  state: 'completed', createdAt: 1, cursor, output, result, httpStatus: 200, ...extra });
const client = fetch => new Putered({ apiKey: 'x'.repeat(32), config: {}, fetch });
const record = { id, tools: [], settings: {} };

test('writable sinks and logsBytes preserve non-UTF8 bytes on both streams', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0, 0xc3]);
  const output = ['stdout', 'stderr'].flatMap(stream => [
    { stream, data: bytes.subarray(0, 3).toString('base64') },
    { stream, data: bytes.subarray(3).toString('base64') },
  ]);
  const sdk = client(async (url, options) => {
    if (options.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (url.includes('/commands/')) return Response.json(snapshot(bytes.length * 2, output));
    return Response.json(record);
  });
  const env = await sdk.environments.connect(id);
  const stdout = [], stderr = [];
  const sink = chunks => new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await env.run('python', [], { stdout: sink(stdout), stderr: sink(stderr) });
  assert.deepEqual(Buffer.concat(stdout), bytes);
  assert.deepEqual(Buffer.concat(stderr), bytes);
  const handle = await env.getCommand(jobId);
  const chunks = [];
  for await (const chunk of handle.logsBytes()) chunks.push(Buffer.from(chunk.data));
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([bytes, bytes]));
});

test('truncated history fails explicitly, then resumes retained logs and exposes a reconnect cursor', async () => {
  const cursors = [];
  const sdk = client(async url => {
    if (!url.includes('/execution-jobs/')) return Response.json(record);
    const cursor = Number(new URL(url).searchParams.get('cursor'));
    cursors.push(cursor);
    return Response.json(cursor < 8
      ? snapshot(10, [{ stream: 'stdout', data: 'b2s=' }], { reset: true })
      : snapshot(10, []));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.getCommand(jobId);
  await assert.rejects(async () => { for await (const _ of handle.logs()) {} }, { code: 'CONFLICT' });
  assert.equal(handle.outputCursor, 0);
  const chunks = [];
  for await (const chunk of handle.logs({ acceptTruncation: true })) chunks.push(chunk.data);
  assert.deepEqual(chunks, ['ok']);
  assert.equal(handle.outputCursor, 10);
  const reconnected = await env.getCommand(jobId, { cursor: handle.outputCursor });
  for await (const _ of reconnected.logs()) assert.fail('replayed output');
  assert.deepEqual(cursors, [0, 0, 10, 10]);
  const count = cursors.length;
  for (const cursor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(env.getCommand(jobId, { cursor }), { code: 'INVALID_INPUT' });
  assert.equal(cursors.length, count);
});

test('a live iterator can recover after encountering a reset', async () => {
  let polls = 0;
  const sdk = client(async url => {
    if (!url.includes('/execution-jobs/')) return Response.json(record);
    return Response.json(++polls === 1 ? snapshot(0, [], { state: 'running' })
      : snapshot(10, [{ stream: 'stdout', data: 'b2s=' }], { reset: true }));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.getCommand(jobId);
  await assert.rejects(async () => { for await (const _ of handle.logs()) {} }, { code: 'CONFLICT' });
  const chunks = [];
  for await (const chunk of handle.logsBytes({ acceptTruncation: true })) chunks.push(chunk.data);
  assert.equal(Buffer.concat(chunks).toString(), 'ok');
});

test('caller IDs survive a lost submission response for exec, async run and detached run without replay', async () => {
  for (const kind of ['exec', 'run', 'detached']) {
    const submissions = [];
    const sdk = client(async (url, options) => {
      if (options.method === 'POST') {
        submissions.push({ url, body: JSON.parse(options.body) });
        throw new Error('response lost after server accepted command');
      }
      return Response.json(url.includes('/execution-jobs/') ? snapshot(0, []) : record);
    });
    const env = await sdk.environments.connect(id);
    await assert.rejects(kind === 'exec' ? env.exec('side-effect', { requestId: jobId })
      : env.run('python', [], { requestId: jobId, ...(kind === 'detached' ? { detached: true } : {}) }),
    { code: 'NETWORK_ERROR', requestId: jobId, environmentId: id, commandId: undefined });
    const recovered = await env.getCommand(jobId);
    assert.equal((await recovered.wait()).stdout, 'ok');
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].body.requestId, jobId);
    assert.ok(submissions[0].url.endsWith('?async=1'));
    for (const options of [{ requestId: 'bad' }, { requestId: jobId.toUpperCase() }, { requestId: jobId, async: false }]) {
      await assert.rejects(env.exec('test', options), { code: 'INVALID_INPUT' });
      await assert.rejects(env.run('python', [], options), { code: 'INVALID_INPUT' });
    }
    assert.equal(submissions.length, 1);
  }
});

test('caller IDs work on successful submissions and reject substituted tickets', async () => {
  for (const kind of ['exec', 'run', 'detached', 'streamed']) {
    for (const mismatch of [false, true]) {
      const sdk = client(async (url, options) => {
        if (options.method === 'POST') return Response.json({
          jobId: mismatch ? '40e6ec34-3029-4d22-a491-fffc1f5a51da' : jobId,
          state: 'running', commandPath: path,
        });
        return Response.json(url.includes('/commands/') ? snapshot(0, []) : record);
      });
      const env = await sdk.environments.connect(id);
      const operation = kind === 'exec' ? env.exec('test', { requestId: jobId })
        : env.run('python', [], { requestId: jobId,
          ...(kind === 'detached' ? { detached: true } : {}),
          ...(kind === 'streamed' ? { stdout: new Writable({ write(_chunk, _encoding, done) { done(); } }) } : {}),
        });
      if (mismatch) await assert.rejects(operation, { code: 'PROTOCOL_ERROR' });
      else {
        const value = await operation;
        assert.equal((kind === 'detached' ? await value.wait() : value).stdout, 'ok');
      }
    }
  }
});

test('text logs decode UTF-8 across frames and keep streams separate', async () => {
  const emoji = Buffer.from('🙂');
  const sdk = client(async url => Response.json(url.includes('/execution-jobs/') ? snapshot(6, [
    { stream: 'stdout', data: emoji.subarray(0, 2).toString('base64') },
    { stream: 'stderr', data: 'b2s=' },
    { stream: 'stdout', data: emoji.subarray(2).toString('base64') },
  ]) : record));
  const env = await sdk.environments.connect(id);
  const handle = await env.getCommand(jobId);
  const chunks = [];
  for await (const chunk of handle.logs()) chunks.push(chunk);
  assert.deepEqual(chunks, [{ stream: 'stderr', data: 'ok' }, { stream: 'stdout', data: '🙂' }]);
});

test('stopping a byte iterator preserves the cursor before unconsumed frames', async () => {
  const sdk = client(async url => {
    if (!url.includes('/execution-jobs/')) return Response.json(record);
    const cursor = Number(new URL(url).searchParams.get('cursor'));
    return Response.json(snapshot(2, cursor === 0
      ? [{ stream: 'stdout', data: 'YQ==' }, { stream: 'stdout', data: 'Yg==' }]
      : [{ stream: 'stdout', data: 'Yg==' }]));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.getCommand(jobId);
  for await (const chunk of handle.logsBytes()) {
    assert.equal(Buffer.from(chunk.data).toString(), 'a');
    break;
  }
  assert.equal(handle.outputCursor, 1);
  const next = await env.getCommand(jobId, { cursor: handle.outputCursor });
  const chunks = [];
  for await (const chunk of next.logsBytes()) chunks.push(chunk.data);
  assert.equal(Buffer.concat(chunks).toString(), 'b');
});

test('detached handles keep credentials private and share a cancellable wait', async () => {
  const { inspect } = await import('node:util');
  let polls = 0;
  const sdk = client(async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer ' + 'x'.repeat(32));
    if (init.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (!url.includes('/commands/')) return Response.json({ ...record, env: { SECRET: 'private-var' } });
    polls++;
    return Response.json(snapshot(0, [], { result: { ...result, exitCode: 1 } }));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.run('python', [], { detached: true });
  for (const obj of [sdk, env, handle]) {
    assert.ok(!JSON.stringify(obj).includes('private-var'));
    assert.ok(!inspect(obj, { depth: null }).includes('private-var'));
    assert.ok(!JSON.stringify(obj).includes('x'.repeat(32)));
    assert.ok(!inspect(obj, { depth: null }).includes('x'.repeat(32)));
  }
  assert.equal(polls, 0);
  const controller = new AbortController();
  const cancelled = handle.wait({ signal: controller.signal });
  const checked = handle.wait();
  const unchecked = handle.wait({ check: false });
  controller.abort();
  await Promise.all([assert.rejects(cancelled, { name: 'AbortError' }),
    assert.rejects(checked, { exitCode: 1 }), unchecked]);
  assert.equal((await handle.wait({ check: false })).exitCode, 1);
  assert.equal(polls, 1);
});

test('invalid options name the field before dispatch', async () => {
  let calls = 0;
  const sdk = client(async () => { calls++; return Response.json(record); });
  const env = await sdk.environments.connect(id);
  await assert.rejects(env.exec('pwd', { cwd: '/workspace', env: {} }), /cwd, env/);
  await assert.rejects(env.run('node', [], { detatched: true }), /detatched/);
  await assert.rejects(env.run('node', [], { resources: { memoryMiB: -1 } }), /resources.memoryMiB/);
  await assert.rejects(env.exec('pwd', { timeoutMs: -1 }), /timeoutMs/);
  assert.equal(calls, 1);
});

test('collection failures carry the accepted ticket and environment', async () => {
  const sdk = client(async (url, init) => {
    if (init.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (url.includes('/commands/')) throw new Error('lost connection');
    return Response.json(record);
  });
  const env = await sdk.environments.connect(id);
  const expected = { code: 'NETWORK_ERROR', environmentId: id, commandId: jobId };
  await assert.rejects(env.exec('pwd', { requestId: jobId }), { ...expected, requestId: jobId });
  const handle = await env.run('node', [], { detached: true });
  await assert.rejects(handle.wait(), expected);
});

test('cancelling the last waiter stops its fetch and allows a fresh wait', async () => {
  let active, polls = 0;
  const sdk = client(async (url, init) => {
    if (init.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (!url.includes('/commands/')) return Response.json(record);
    if (++polls === 1) {
      active = init.signal;
      return new Promise((_, reject) => active.addEventListener('abort', () => reject(active.reason), { once: true }));
    }
    return Response.json(snapshot(0, []));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.run('node', [], { detached: true });
  const controller = new AbortController();
  const waiting = handle.wait({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.ok(active.aborted);
  assert.equal((await handle.wait()).stdout, 'ok');
  assert.equal(polls, 2);
});

test('CommandHandle.wait clears rejected poll immediately for microtask retries and preserves error metadata', async () => {
  let polls = 0;
  const sdk = client(async (url, init) => {
    if (init.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (!url.includes('/commands/')) return Response.json(record);
    if (++polls === 1) {
      return Response.json({ error: 'missing file', code: 'FILE_NOT_FOUND', path: 'foo.txt', operation: 'read' }, { status: 404 });
    }
    return Response.json(snapshot(0, []));
  });
  const env = await sdk.environments.connect(id);
  const handle = await env.run('node', [], { detached: true });

  const first = handle.wait();
  const second = handle.wait();
  let retriedResult;
  const firstHandled = first.catch(error => {
    assert.equal(error.code, 'FILE_NOT_FOUND');
    assert.equal(error.path, 'foo.txt');
    assert.equal(error.operation, 'read');
    assert.equal(error.environmentId, id);
    assert.equal(error.commandId, jobId);
    // Retry immediately in microtask while second waiter's finally has not run yet
    return handle.wait().then(res => { retriedResult = res; });
  });
  await Promise.all([firstHandled, assert.rejects(second, { code: 'FILE_NOT_FOUND' })]);
  assert.equal(retriedResult.stdout, 'ok');
  assert.equal(polls, 2);
});

test('aborting wait on a detached handle with stdout sink cancels outputPump without killing remote command', async () => {
  let pumpSignal;
  let kills = 0;
  let polls = 0;
  const sdk = client(async (url, init) => {
    if (url.endsWith('/signal')) {
      kills++;
      return Response.json(snapshot(0, []));
    }
    if (init.method === 'POST') return Response.json({ jobId, state: 'running', commandPath: path });
    if (!url.includes('/commands/')) return Response.json(record);
    if (++polls === 1) {
      pumpSignal = init.signal;
      return new Promise((_, reject) => pumpSignal.addEventListener('abort', () => reject(pumpSignal.reason), { once: true }));
    }
    return Response.json(snapshot(0, []));
  });
  const env = await sdk.environments.connect(id);
  const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const handle = await env.run('node', [], { detached: true, stdout: sink });
  const controller = new AbortController();
  const waiting = handle.wait({ signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.ok(pumpSignal.aborted, 'detached outputPump fetch signal must abort when wait aborts');
  assert.equal(kills, 0, 'aborting wait must not kill remote command');
  assert.equal((await handle.wait()).stdout, 'ok');
  assert.equal(polls, 2);
});

test('idempotent resubmission accepts completed and failed command tickets', async () => {
  for (const state of ['completed', 'failed']) {
    const sdk = client(async (url, init) => {
      if (init.method === 'POST') return Response.json({ jobId, state, commandPath: path });
      if (!url.includes('/commands/')) return Response.json(record);
      return Response.json(state === 'completed'
        ? snapshot(0, [])
        : snapshot(0, [], { state: 'failed', httpStatus: 500, error: 'boom', result: { error: 'boom', code: 'EXECUTION_FAILED' } }));
    });
    const env = await sdk.environments.connect(id);
    if (state === 'completed') {
      assert.equal((await env.exec('echo ok', { requestId: jobId })).stdout, 'ok');
      const handle = await env.run('echo', ['ok'], { detached: true, requestId: jobId });
      assert.equal((await handle.wait()).stdout, 'ok');
    } else {
      await assert.rejects(env.exec('false', { requestId: jobId }), { code: 'EXECUTION_FAILED' });
      const handle = await env.run('false', [], { detached: true, requestId: jobId });
      await assert.rejects(handle.wait(), { code: 'EXECUTION_FAILED' });
    }
  }
});

