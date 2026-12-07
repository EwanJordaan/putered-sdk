import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Putered } from '../dist/client/sdk.js';

test('CLI help and unneeded assets do not load the SDK or tool validator', () => {
  const cli = fileURLToPath(new URL('../dist/client/cli.js', import.meta.url));
  const blocker = `export async function resolve(specifier, context, next) {
      if (/(?:sdk|tool-validation|preset-cli|environment-cli|asset-contract)\\.js$/.test(specifier))
        throw new Error("Unexpected startup import: " + specifier);
      return next(specifier, context);
    }`;
  const loader = 'data:text/javascript,' + encodeURIComponent(blocker);
  const preload = 'data:text/javascript,' + encodeURIComponent(
    `import { register } from 'node:module'; register(${JSON.stringify(loader)});`);
  for (const [args, help] of [
    [['--help'], /Usage: putered assets upload/],
    [['environments', '--help'], /Usage: putered environments create/],
    [['presets', 'help'], /putered presets upload/],
  ]) {
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, help);
  }
});

test('typed tool call snapshots caller input, options, and signal before loading validation', async () => {
  const id = 'env_startup';
  const tool = { id: 'tool_' + 'a'.repeat(64), visibility: 'private', manifest: {
    name: 'echo', version: '1', execution: { backend: 'v8' },
    tools: { echo: { inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, outputSchema: { type: 'string' } } },
  } };
  const requests = [];
  const client = new Putered({ apiKey: 'x'.repeat(32), config: {}, fetch: async (url, init) => {
    if (url.endsWith('/tools/call')) {
      const body = JSON.parse(init.body);
      requests.push({ body, signal: init.signal });
      return Response.json({ output: body.input.text });
    }
    return Response.json(url.includes('/tools/') ? tool : { id, tools: [tool.id], settings: {} });
  } });
  const ref = await client.tools.use(tool.id);
  const env = await client.environments.create({ tools: [ref] });
  const signal = new AbortController().signal;
  const input = { text: 'original' };
  const options = { timeoutMs: 1000, resources: { cpu: 0.5 }, signal };
  const pending = env.tools.call(ref, 'echo', input, options);
  input.text = 'changed';
  options.timeoutMs = 2000;
  options.resources.cpu = 1;
  options.signal = new AbortController().signal;
  assert.deepEqual(await pending, { output: 'original' });
  assert.deepEqual(requests, [{
    body: { id: tool.id, tool: 'echo', input: { text: 'original' }, timeoutMs: 1000, resources: { cpu: 0.5 } },
    signal,
  }]);
  await assert.rejects(env.tools.call(ref, 'echo', { text: 42 }), error => error.code === 'INVALID_INPUT');
  assert.equal(requests.length, 1);
});
