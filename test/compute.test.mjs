import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { Putered } from '@putered/sdk';

const execResult = {
  stdout: 'ok\n',
  stdoutBase64: Buffer.from('ok\n').toString('base64'),
  stderr: '',
  exitCode: 0,
  durationMs: 4,
  hostDurationMs: 6,
  epoch: 3,
  durableSeq: 12,
  isolateId: 'iso_123',
  execution: {
    tier: 'isolate',
    computeMode: 'preset',
    preset: 'medium',
    reservedVcpu: 1,
    reservedMemoryMiB: 1024,
    strictReserve: true,
    host: 'host-a',
    workerId: 'worker-1',
    queueWaitMs: 1.5,
    planReason: 'warm-isolate',
  },
};

test('compute settings are flat, checked, send isolate backend natively, and stay private when logged', async () => {
  let calls = 0;
  const client = new Putered({
    apiKey: 'z'.repeat(32),
    defaults: { timeoutMs: 500, compute: 'nano' },
    fetch: async (_, init) => {
      calls++;
      const body = JSON.parse(init.body);
      assert.deepEqual(body, {
        engine: 'celld-ts',
        name: 'test',
        settings: {
          compute: 'small',
          backend: 'isolate',
          timeoutMs: 500,
          env: { SECRET: 'hidden-value' },
        },
      });
      return Response.json({ ...body, id: 'env_test', status: 'active' });
    },
  });
  const env = await client.create({ name: 'test', compute: 'small', backend: 'isolate', env: { SECRET: 'hidden-value' } });
  assert.equal(env.settings.compute, 'small');
  assert.equal(env.settings.backend, 'isolate');
  assert.ok(!JSON.stringify(env).includes('hidden-value'));
  await assert.rejects(client.create({ backend: 'celld' }), { code: 'INVALID_INPUT' });
  await assert.rejects(client.create({ settings: {} }), { code: 'INVALID_INPUT' });
  await assert.rejects(client.create({ isolation: 'sandbox' }), { code: 'INVALID_INPUT' });
  assert.throws(
    () => new Putered({ apiKey: 'z'.repeat(32), defaults: { isolation: 'sandbox', backend: 'isolate' } }),
    error => error.code === 'INVALID_INPUT',
  );
  assert.equal(calls, 1);
});

test('create/connect/list/stop/resume handle undefined defaults, optional id, 128-char names, additive settings and server compute forms', async () => {
  const longName = 'n'.repeat(128);
  const requests = [];
  const client = new Putered({
    apiKey: 'z'.repeat(32),
    defaults: { timeoutMs: 15_000, compute: 'auto' },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method: init.method, path, body });
      if (init.method === 'POST' && path.endsWith('/environments')) {
        assert.equal(body.id, 'env_custom');
        assert.equal(body.name, longName);
        assert.equal(body.settings.timeoutMs, 15_000);
        assert.equal(body.settings.compute, 'auto');
        return Response.json({
          engine: 'celld-ts',
          id: body.id,
          name: body.name,
          status: 'active',
          createdAt: '2026-01-01T00:00:00Z',
          settings: {
            compute: { mode: 'auto' },
            timeoutMs: 15_000,
            serverAdditiveFlag: true,
          },
        });
      }
      if (init.method === 'POST' && path.endsWith('/env_custom/stop')) {
        return Response.json({
          engine: 'celld-ts',
          id: 'env_custom',
          name: '  server-updated-name  ',
          status: 'stopped',
          settings: { compute: { preset: 'small' }, timeoutMs: 20_000, stoppedNote: 'saved' },
        });
      }
      if (init.method === 'POST' && path.endsWith('/env_custom/resume')) {
        return Response.json({
          engine: 'celld-ts',
          id: 'env_custom',
          name: 'resumed-name',
          status: 'active',
          settings: { compute: { vcpu: 0.5, memoryMiB: 512 }, timeoutMs: 25_000 },
        });
      }
      if (init.method === 'GET' && path.endsWith('/environments')) {
        assert.equal(new URL(url).searchParams.get('engine'), 'celld-ts');
        return Response.json({
          environments: [
            { engine: 'celld-ts', id: 'env_custom', name: '  untrimmed  ', status: 'active', settings: { compute: { preset: 'large' }, extra: 1 } },
          ],
        });
      }
      if (init.method === 'GET' && path.endsWith('/environments/env_custom')) {
        return Response.json({
          engine: 'celld-ts',
          id: 'env_custom',
          name: '  untrimmed  ',
          status: 'active',
          settings: { compute: { mode: 'auto' } },
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${path}`);
    },
  });

  const env = await client.create({ id: 'env_custom', name: longName, timeoutMs: undefined });
  assert.equal(env.id, 'env_custom');
  assert.equal(env.name, longName);
  assert.equal(env.settings.timeoutMs, 15_000);
  assert.deepEqual(env.settings.compute, { mode: 'auto' });
  assert.equal(env.settings.serverAdditiveFlag, true);

  await env.stop();
  assert.equal(env.status, 'stopped');
  assert.equal(env.name, '  server-updated-name  ');
  assert.deepEqual(env.settings.compute, { preset: 'small' });
  assert.equal(env.settings.timeoutMs, 20_000);

  await env.resume();
  assert.equal(env.status, 'active');
  assert.equal(env.name, 'resumed-name');
  assert.deepEqual(env.settings.compute, { vcpu: 0.5, memoryMiB: 512 });

  const listed = await client.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'env_custom');
  assert.equal(listed[0].name, '  untrimmed  ');

  const connected = await client.connect('env_custom');
  assert.equal(connected.name, '  untrimmed  ');

  await assert.rejects(client.create({ name: 'x'.repeat(129) }), { code: 'INVALID_INPUT' });
});

test('ComputeEnvironment.exec and run send isolate natively and reject invalid/legacy options', async () => {
  const requests = [];
  const jobId = '6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11';
  const client = new Putered({
    apiKey: 'z'.repeat(32),
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      requests.push({ method: init.method, url, path, body });
      if (init.method === 'POST' && path.endsWith('/environments')) {
        return Response.json({
          engine: 'celld-ts',
          id: 'env_hybrid',
          status: 'active',
          settings: {},
        });
      }
      if (path.endsWith('/exec') || path.endsWith('/run')) {
        if (url.includes('async=1')) {
          return Response.json({ jobId, state: 'completed', commandPath: `/environments/env_hybrid/commands/${jobId}` });
        }
        return Response.json(execResult);
      }
      if (path.endsWith(`/commands/${jobId}`)) {
        return Response.json({
          id: jobId,
          environmentId: 'env_hybrid',
          state: 'completed',
          createdAt: 1,
          cursor: 3,
          output: [{ stream: 'stdout', data: Buffer.from('ok\n').toString('base64') }],
          httpStatus: 200,
          result: execResult,
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    },
  });

  const env = await client.create();

  const execRes = await env.exec('cat', {
    compute: { preset: 'medium' },
    backend: 'isolate',
    cwd: '/workspace/app',
    env: { NODE_ENV: 'test' },
    stdin: 'hello',
    timeoutMs: 5_000,
    queueTimeoutMs: 2_000,
  });
  assert.equal(execRes.stdout, 'ok\n');
  assert.equal(execRes.epoch, 3);
  assert.equal(execRes.durableSeq, 12);
  assert.equal(execRes.isolateId, 'iso_123');
  assert.equal(execRes.execution?.tier, 'isolate');
  assert.equal(execRes.execution?.planReason, 'warm-isolate');
  assert.deepEqual(requests.at(-1).body, {
    command: 'cat',
    compute: { preset: 'medium' },
    backend: 'isolate',
    cwd: '/workspace/app',
    env: { NODE_ENV: 'test' },
    stdinBase64: Buffer.from('hello').toString('base64'),
    timeoutMs: 5_000,
    queueTimeoutMs: 2_000,
  });

  const streamed = [];
  const sink = new Writable({ write(chunk, _enc, cb) { streamed.push(Buffer.from(chunk)); cb(); } });
  const runRes = await env.run('node', ['-e', 'console.log("ok")'], {
    compute: { vcpu: 1, memoryMiB: 1024 },
    backend: 'native',
    stdin: new Uint8Array([1, 2, 3]),
    stdout: sink,
    requestId: jobId,
  });
  assert.equal(runRes.stdout, 'ok\n');
  assert.equal(runRes.execution?.tier, 'isolate');
  assert.equal(Buffer.concat(streamed).toString('utf8'), 'ok\n');

  const countBefore = requests.length;
  // Removed isolation option and internal backend names rejected on public API
  await assert.rejects(env.exec('pwd', { isolation: 'sandbox' }), { code: 'INVALID_INPUT' });
  await assert.rejects(env.run('node', [], { isolation: 'trusted' }), { code: 'INVALID_INPUT' });
  await assert.rejects(env.exec('pwd', { backend: 'celld' }), { code: 'INVALID_INPUT' });
  await assert.rejects(env.run('node', [], { backend: 'celld' }), { code: 'INVALID_INPUT' });

  // Legacy options rejected with clear INVALID_INPUT errors
  await assert.rejects(env.exec('pwd', { resources: { cpu: 1 } }), { code: 'INVALID_INPUT', message: /compute/ });
  await assert.rejects(env.run('node', [], { resources: { memoryMiB: 512 } }), { code: 'INVALID_INPUT', message: /compute/ });
  await assert.rejects(env.exec('pwd', { sudo: true }), { code: 'INVALID_INPUT', message: /sudo/ });
  await assert.rejects(env.run('node', [], { sudo: true }), { code: 'INVALID_INPUT', message: /sudo/ });
  await assert.rejects(env.run('node', [], { stdin: true, detached: true }), { code: 'INVALID_INPUT', message: /static/i });
  await assert.rejects(env.run('node', [], { stdin: Readable.from(['x']) }), { code: 'INVALID_INPUT', message: /static/i });
  await assert.rejects(env.exec('pwd', { stdin: Readable.from(['x']) }), { code: 'INVALID_INPUT', message: /static/i });

  assert.equal(requests.length, countBefore);
});

test('SDK sends backend: isolate on run() and normalizes legacy celld server responses during rollout', async () => {
  const sent = [];
  const client = new Putered({
    apiKey: 'z'.repeat(32),
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(init.body) : undefined;
      sent.push({ path, body });
      if (path.endsWith('/environments')) {
        return Response.json({
          engine: 'celld-ts',
          id: 'env_rollout',
          status: 'active',
          settings: { backend: 'celld' },
        });
      }
      if (path.endsWith('/environments/env_rollout/run')) {
        return Response.json({ ...execResult, execution: { ...execResult.execution, tier: 'celld' } });
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  });
  const env = await client.create({ backend: 'isolate' });
  assert.equal(sent[0].body.settings.backend, 'isolate');
  assert.equal(env.settings.backend, 'isolate');
  const res = await env.run('js', ['-e', '1'], { backend: 'isolate' });
  assert.equal(sent[1].body.backend, 'isolate');
  assert.equal(res.execution?.tier, 'isolate');
});

test('ComputeEnvironment.run accepts dotted and path native program names', async () => {
  const seenPrograms = [];
  const fetchMock = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/api/compute/v1/environments/env_native') {
      return Response.json({
        engine: 'celld-ts',
        id: 'env_native',
        settings: { compute: 'small', backend: 'native' },
        status: 'active',
      });
    }
    if (path === '/api/compute/v1/environments/env_native/run') {
      seenPrograms.push(body.program);
      return Response.json(execResult);
    }
    throw new Error(`Unexpected request: ${path}`);
  };

  const client = new Putered({ apiKey: 'test_key_0123456789abcdef0123456789', fetch: fetchMock });
  const env = await client.connect('env_native');
  await env.run('python3.12', ['-V']);
  await env.run('g++', ['--version']);
  await env.run('/bin/sh', ['-c', 'echo hi']);
  assert.deepEqual(seenPrograms, ['python3.12', 'g++', '/bin/sh']);
  await assert.rejects(env.run('', []), { code: 'INVALID_INPUT' });
  await assert.rejects(env.run('bad\0prog', []), { code: 'INVALID_INPUT' });
});
