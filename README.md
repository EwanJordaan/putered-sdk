# @putered/sdk

TypeScript SDK for [Putered](https://putered.com). Create persistent hybrid-compute environments, read and edit workspace files, stream command output, and reconnect by ID.

Requires Node.js 22.13+ and an API key from the [Putered console](https://putered.com).

## Installation

```sh
npm install @putered/sdk
```

## Quick start

Set `PUTERED_API_KEY` in your server environment (never in browser code):

```ts
import { Putered } from '@putered/sdk';

const client = new Putered({ defaults: { timeoutMs: 30_000 } });
const env = await client.create({ name: 'demo', compute: 'small', isolation: 'sandbox' });

await env.files.write('hello.txt', 'Hello from Putered');
console.log((await env.exec('cat hello.txt')).stdout);
console.log((await env.run('node', ['-v'], { compute: 'medium' })).stdout);

await env.stop();
const reopened = await client.connect(env.id);
await reopened.resume();
console.log(await reopened.files.read('hello.txt'));

const environments = await client.list();
```

## Environments & compute

- **Flat defaults and creation:** `client.create()` accepts `id`, `name`, `compute`, `backend`, `isolation`, `env`, and `timeoutMs`. Provided fields override `defaults` (an `env` map replaces the default map rather than merging keys), and saved settings are readable via `env.settings`.
- **Compute sizing:** pass `'auto'`, a preset (`'nano' | 'small' | 'medium' | 'large' | 'xlarge'`), `{ mode: 'auto' }`, `{ preset }`, or granular limits `{ vcpu, memoryMiB }` per environment or per command.
- **Execution routing:** `backend` selects `'auto'` (default), `'isolate'`, or `'native'`. `isolation` selects `'sandbox'` or `'trusted'`.
- **Commands, streaming, and lifecycle:** `env.exec()` and `env.run()` support per-command `compute`, `backend`, `isolation`, `cwd`, `env`, static `stdin` (string or `Uint8Array`), writable `stdout`/`stderr` streams, `detached: true` (`CommandHandle`), `requestId`, `env.getCommand()`, `env.stop()`, `env.resume()`, `env.delete()`, and `client.list()`.
- **Hosted environments** require a compatible account and gateway. Hosted execution uses `sandbox` isolation with `'auto'`, `'small'`, `'medium'`, or explicit hosted sizes such as `{ vcpu: 0.5, memoryMiB: 512 }`. Direct servers also support `'trusted'` isolation, the `'isolate'` backend, and `'nano'`, `'large'`, and `'xlarge'` presets. Use `'trusted'` isolation only for trusted code.

## Workspace files

`env.files` operates directly on the environment's `/workspace` directory:

```ts
await env.files.writeMany({ 'src/a.ts': 'export const a = 1', 'README.md': 'Demo' });
const { version } = await env.files.stat('src/a.ts');
await env.files.edit('src/a.ts', { oldText: 'a = 1', newText: 'a = 2' }, { version });
console.log(await env.files.tree('.', { format: 'text', exclude: ['node_modules', '.git'] }));
const hits = await env.files.search('export', { include: '**/*.ts', limit: 50 });
```

See [Workspace files](docs/sdk.md#workspace-files-05) for transfers, batch edits, search, and watching.

## Exports

- `@putered/sdk` — `Putered`, `Environment`, `CommandHandle`, `CommandError`, `PuteredError`, and workspace file helpers
- `@putered/sdk/plugins` — `definePlugin`, `defineTool`, `defineAsset`
- `@putered/sdk/packaging` — runtime artifact helpers
- `@putered/sdk/build` — `buildPlugin` (requires optional `esbuild` and `typescript`)

## Docs

- [Documentation](https://putered.com/documentation)
- [SDK guide](docs/sdk.md)
- [HTTP API contract](docs/api-contract.md)
- [Publishing](docs/publishing.md)
