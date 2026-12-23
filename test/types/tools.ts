import { Putered, PuteredError, type CommandHandle, type ExecResult, type ErrorCode, type RunOptions, type OutboundPolicy } from "@putered/sdk";
import { definePlugin, defineTool, defineAsset } from "@putered/sdk/plugins";
import { z } from "zod";

const plugin = definePlugin({
  name: "count",
  execution: { backend: "v8" },
  tools: {
    count: defineTool({
      input: z.object({ text: z.string(), multiplier: z.number().default(1) }),
      output: z.object({ words: z.number() }),
      handler: ({ text, multiplier }) => ({ words: text.length * multiplier }),
    }),
    echo: defineTool({ input: z.string(), output: z.string(), handler: value => value }),
  },
});
const failure = new PuteredError("Denied", "POLICY_DENIED");
const code: ErrorCode = failure.code;
const status: number = failure.status;
void code; void status;
// @ts-expect-error SDK error codes are a closed union.
const invalidCode: ErrorCode = "SOMETHING_RANDOM";
// @ts-expect-error Custom baseUrl is not supported.
new Putered({ baseUrl: "http://localhost:3000", apiKey: "x".repeat(32) });
const client = new Putered({ apiKey: "x".repeat(32) });
const ref = await client.tools.use(plugin);
const environment = await client.environments.create({ name: "word-counter", tools: [ref] });
const outboundPolicy: OutboundPolicy = { allow: { "api.vercel.com": [
  { match: { path: { startsWith: "/v1/deployments" }, method: ["GET", "POST"] },
    transform: [{ headers: { Authorization: "Bearer dummy-vercel-token" } }] },
  { response: { statusCode: 403 } },
] } };
const protectedEnvironment = await client.environments.create({
  env: { VERCEL_TOKEN: "dummy-vercel-token", VERCEL_TEAM_ID: "team_demo" }, networkPolicy: outboundPolicy,
});
await protectedEnvironment.update({ networkPolicy: outboundPolicy });
const readonlyPolicy: typeof protectedEnvironment.networkPolicy = protectedEnvironment.networkPolicy;
void readonlyPolicy;
const environmentName: string | undefined = environment.name;
const describedName: string | undefined = environment.describe().name;
void environmentName; void describedName;
// @ts-expect-error Environment names must be strings.
await client.environments.create({ name: 123 });
const runResult = await environment.run("git", ["status", "--short"]);
const runOutput: string = runResult.output;
const handle: CommandHandle = await environment.run("python", ["-c", "input()"], { detached: true, stdin: true });
await handle.writeStdin("hello\n");
await handle.closeStdin();
const handleResult: string = (await handle.wait()).stdout;
void handleResult;
// @ts-expect-error Open interactive stdin requires a detached handle.
await environment.run("python", ["-c", "input()"], { stdin: true });
const dynamicRunOptions: RunOptions = { detached: Boolean(Date.now()) };
const dynamicRun: ExecResult | CommandHandle = await environment.run("sh", [], dynamicRunOptions);
void dynamicRun;
await client.environments.create({ settings: { execution: { mode: "auto", allowSudo: true } } });
await environment.run("bash", ["-c", "git clone https://example.invalid/repo"], { async: true, check: false });
// @ts-expect-error Run arguments are strings.
await environment.run("git", [42]);
// @ts-expect-error Run options use the same boolean check contract as exec.
await environment.run("git", [], { check: "no" });
void runOutput;
const result = await environment.tools.call(ref, "count", { text: "hi" });
// @ts-expect-error Saved metadata is immutable; callers cannot replace validation schemas.
ref.manifest.tools.count.outputSchema = { type: "string" };
const words: number = result.output.words;
const echoed: string = (await environment.tools.call(ref, "echo", "hi")).output;
void words; void echoed;
// @ts-expect-error An output field cannot be used as the wrong type.
const wrongOutput: string = result.output.words;
// @ts-expect-error Unknown tool names are rejected, not widened to string.
await environment.tools.call(ref, "missing", {});
// @ts-expect-error Input types come from the selected tool's schema.
await environment.tools.call(ref, "count", { text: 42 });
// @ts-expect-error Inputs are tied to the tool name, not a union of every tool's input.
await environment.tools.call(ref, "count", "wrong");
// @ts-expect-error Excess input fields are rejected for object literals.
await environment.tools.call(ref, "count", { text: "hi", missing: true });
// @ts-expect-error Streaming handles are not silently promised by this synchronous API.
await environment.tools.call(ref, "count", { text: "hi" }, { wait: false });
// @ts-expect-error This release does not pretend to implement team ACLs.
await client.tools.use(plugin, { visibility: "team" });
const unknownRef = await client.tools.use("tool_" + "0".repeat(64));
const unknownResult = await environment.tools.call(unknownRef, "count", { text: "hi" });
// @ts-expect-error A string reference cannot manufacture a typed output.
const unchecked: number = unknownResult.output.words;
const rebound = await client.tools.use(unknownRef.id, { definition: plugin });
const checked: number = (await environment.tools.call(rebound, "count", { text: "hi" })).output.words;
void checked;
defineTool({
  input: z.string(), output: z.object({ words: z.number() }),
  // @ts-expect-error Handlers must return their declared output type.
  handler: () => ({ words: "incorrect" }),
});

const binary = defineAsset({ id: "asset_" + "a".repeat(64), platform: "linux-x64", entrypoints: { cargo: "bin/cargo", rustc: "bin/rustc" } });
defineTool({
  input: z.object({ release: z.boolean() }),
  output: z.object({ stdout: z.string(), exitCode: z.number() }),
  handler: async ({ release }, context) => {
    const result = await context.exec(binary, "cargo", release ? ["build", "--release"] : ["build"]);
    // @ts-expect-error Binary entrypoints are inferred and cannot be widened by the call.
    await context.exec(binary, "unknown");
    // @ts-expect-error Binary arguments must be strings.
    await context.exec(binary, "cargo", [42]);
    return result;
  },
});
const uploaded = await client.assets.upload("./rust-toolchain", { platform: "linux-x64", entrypoints: { cargo: "bin/cargo" } });
const executablePath: string = uploaded.entrypoints.cargo;
const stoppedEnvironment: { id: string; stopped: true } = await environment.stop();
await client.environments.create({ persistence: "workspace" });
await client.environments.create({ persistence: "workspace-and-dependencies" });
await client.environments.create({ persistence: "none" });
await client.environments.create({ persistence: { mode: "custom", include: ["/workspace"], exclude: ["/workspace/cache"] } });
new Putered({ apiKey: "x".repeat(32), config: { persistence: "workspace" } });
// @ts-expect-error Persistence is a top-level option, with no old settings alias.
await client.environments.create({ settings: { saveScope: "workspace-only" } });
// @ts-expect-error Invalid persistence policies are rejected statically.
await client.environments.create({ persistence: "ephemeral" });
const resumedEnvironment = await environment.resume();
await resumedEnvironment.exec("pwd");
void stoppedEnvironment;
void executablePath;
// @ts-expect-error Uploads retain the known entrypoint names.
uploaded.entrypoints.unknown;
// @ts-expect-error Uploaded references cannot be changed after validation.
uploaded.entrypoints.cargo = "other";

// Command byte streams, output cursors and caller-owned submission IDs.
await environment.exec('pwd', { requestId: '6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11' });
const recoverableCommand = await environment.run('python', [], {
  detached: true, requestId: '6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11',
});
for await (const chunk of recoverableCommand.logsBytes({ acceptTruncation: true })) {
  const bytes: Uint8Array = chunk.data;
  void bytes;
}
await environment.getCommand(recoverableCommand.id, { cursor: recoverableCommand.outputCursor });

// Hybrid compute client types on the default @putered/sdk entry point.
import type { ComputeBackend, ComputeEnvironment } from "@putered/sdk";
const hybridClient = new Putered({ apiKey: "z".repeat(32), defaults: { compute: "small", timeoutMs: 10_000 } });
const computeEnv: ComputeEnvironment = await hybridClient.create({ id: "env_1", name: "demo", compute: { preset: "medium" }, isolation: "sandbox" });
const computeEnvs: ComputeEnvironment[] = await hybridClient.list();
const isolateBackend: ComputeBackend = "isolate";
const hybridExec = await computeEnv.exec("echo hi", { compute: { mode: "auto" }, backend: "native", isolation: "sandbox", cwd: "/workspace", env: { A: "1" }, stdin: "hi" });
const hybridTier: string | undefined = hybridExec.execution?.tier;
const hybridHandle: CommandHandle = await computeEnv.run("node", ["-v"], { detached: true, compute: { vcpu: 1, memoryMiB: 1024 } });
void computeEnvs; void isolateBackend; void hybridTier; void hybridHandle;
// @ts-expect-error Compute commands use compute instead of legacy resources.
await computeEnv.exec("pwd", { resources: { cpu: 1 } });
// @ts-expect-error Compute commands do not support sudo.
await computeEnv.run("node", [], { sudo: true });
// @ts-expect-error Compute commands only support static stdin.
await computeEnv.run("node", [], { detached: true, stdin: true });
// @ts-expect-error Internal backend names are not accepted on the public SDK.
await computeEnv.exec("pwd", { backend: "celld" });

