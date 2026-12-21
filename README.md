# @putered/sdk

TypeScript SDK for [Putered](https://putered.com). Create persistent Linux environments, run commands or typed tools, and reconnect to saved workspaces by ID.

Requires Node.js 22.13+ and an API key from the [Putered console](https://putered.com).

## Experimental cell client (`@putered/sdk/celld`)

This branch also ships a prerelease cell client for the matching `experiment/celld-ts` server and gateway. Set `PUTERED_API_KEY` in your server process (never in browser code) and install the branch directly:

```sh
npm install github:EwanJordaan/putered-sdk#experiment/celld-ts
```

```ts
import { Putered } from '@putered/sdk/celld';

const client = new Putered({ defaults: { timeoutMs: 30_000 } });
const cell = await client.create({ name: 'demo', compute: 'small', isolation: 'sandbox' });

await cell.files.write('hello.txt', 'Hello from Putered');
console.log((await cell.exec('cat hello.txt')).stdout);
console.log((await cell.run('node', ['-v'], { compute: 'medium' })).stdout);

await cell.stop();
const reopened = await client.connect(cell.id);
await reopened.resume();
console.log(await reopened.files.read('hello.txt'));

const cells = await client.list();
```

- **Flat defaults and creation:** `client.create()` accepts `id`, `name`, `compute`, `backend`, `isolation`, `env`, and `timeoutMs`. Provided fields override `defaults` (an `env` map replaces the default map rather than merging keys), and saved settings are readable via `cell.settings`.
- **Commands, files, and lifecycle:** `cell.exec()` and `cell.run()` support per-command `compute`, `backend`, `isolation`, `cwd`, `env`, and static `stdin` (string or `Uint8Array`), alongside `cell.files.*`, `cell.getCommand()`, `cell.stop()`, `cell.resume()`, `cell.delete()`, and `client.list()`.
- **Hosted previews vs. direct servers:** Billing is not yet wired for the experimental server, so hosted cells run as unmetered previews restricted to `sandbox` isolation with `'auto'`, `'small'`, `'medium'`, or explicit hosted sizes such as `{ vcpu: 0.5, memoryMiB: 512 }`. Direct experimental servers additionally support `'trusted'` isolation, the `'celld'` backend, and `'nano'`, `'large'`, and `'xlarge'` presets. Use `'trusted'` isolation only for trusted code.

For the standard server API, use the default `@putered/sdk` entry point below.

## Installation

```sh
npm install @putered/sdk
```

<details>
<summary>Build a local tarball from source</summary>

```sh
git clone https://github.com/EwanJordaan/putered-sdk.git
cd putered-sdk
npm ci
npm run build
npm pack
```

Install the tarball with `npm install /path/to/putered-sdk-<version>.tgz`.

</details>

See [Workspace files](docs/sdk.md#workspace-files-05) for transfers, batch edits, search and watching.

## Basic usage

Set `PUTERED_API_KEY` in your server environment (never in browser code):

```ts
import { Putered } from '@putered/sdk';

const putered = new Putered({
  apiKey: process.env.PUTERED_API_KEY!,
});

const env = await putered.environments.create({ name: 'my-agent' });

await env.files.write('hello.txt', 'hello');
console.log(await env.files.read('hello.txt')); // => hello
console.log((await env.run('git', ['status', '--short'])).output);

// Save this ID to reconnect later:
console.log(env.id); // => env_...
```

Reconnect to the same files in a later process:

```ts
const reopened = await putered.environments.connect(env.id);
console.log((await reopened.exec('cat hello.txt')).output); // => hello
```

Hosted compute requires an active subscription and available credits.

## Persistence

Set `persistence` at creation time to control what survives `stop()` and `resume()`:

| Policy | Saved state |
| --- | --- |
| `'full'` *(default)* | `/workspace`, mutable home/Node/Python state, and private OCI filesystem |
| `'workspace'` | `/workspace` only |
| `'workspace-and-dependencies'` | `/workspace` plus standard Node and Python package directories |
| `'none'` | Nothing; mutable state is discarded on stop or shutdown |
| `{ mode: 'custom', include, exclude }` | Explicit absolute guest subtrees (exclusions win) |

```ts
const env = await putered.environments.create({
  persistence: 'workspace-and-dependencies',
});

await env.stop();
const resumed = await env.resume(); // Or call exec()/run() to resume on demand.
```

> **Migrating from `0.2.0`:** replace `settings.saveScope: 'workspace-only'` with `persistence: 'workspace'`, and `'entire-environment'` with `persistence: 'full'`. `saveScope` is no longer accepted.

## Execution backends & resources

Configure defaults in `putered.config.json` in your working directory:

```json
{
  "persistence": "workspace",
  "execution": {
    "default": "native",
    "programs": { "git": "v8" }
  },
  "resources": {
    "cpu": 0.5,
    "memoryMiB": 512
  }
}
```

- `execution` selects `'native'`, `'v8'`, or `'auto'` per environment or per direct `run()` program (separate from `settings.execution`, which sets security policy).
- `resources` can be overridden per command (`env.exec('npm run build', { resources: { cpu: 1, memoryMiB: 1024 } })`). CPU shares fairly up to the cap; RAM is a hard ceiling. Current hosted sizes cap at `1 vCPU / 1024 MiB`.
- Explicit `environments.create()` options override `putered.config.json` defaults, except an offline `network` policy.

## Exports

- `@putered/sdk` — `Putered`, `Environment`, `CommandHandle`, `TerminalSession`, `CommandError`, `PuteredError`
- `@putered/sdk/celld` — experimental `Putered`, `Cell`, `CommandHandle`, `CommandError`, `PuteredError`, and workspace file helpers
- `@putered/sdk/plugins` — `definePlugin`, `defineTool`, `defineAsset`
- `@putered/sdk/packaging` — runtime artifact helpers
- `@putered/sdk/build` — `buildPlugin` (requires optional `esbuild` and `typescript`)

## Docs & examples

- [Documentation](https://putered.com/documentation)
- [SDK guide](docs/sdk.md)
- [HTTP API contract](docs/api-contract.md)
- [Stored binaries & assets](docs/assets.md)
- [Response contracts](docs/sdk-response-contracts.md)
- [Publishing](docs/publishing.md)
- [SDK examples](examples/sdk/README.md) · [Vibes](examples/vibes/README.md) · [Typed tools](examples/typed-tools/README.md) · [Stored assets](examples/stored-assets/README.md)
