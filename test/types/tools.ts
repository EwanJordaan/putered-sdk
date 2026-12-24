import { Putered, CommandError, type CommandHandle, type ComputeBackend, type Environment } from "@putered/sdk";
import { definePlugin, defineTool } from "@putered/sdk/plugins";
import { z } from "zod";
import wordCount from "../../examples/typed-tools/word-count.mjs";

// @ts-expect-error Custom baseUrl is not supported.
new Putered({ baseUrl: "http://localhost:3000", apiKey: "x".repeat(32) });

const client = new Putered({
  apiKey: "z".repeat(32),
  defaults: { compute: "small", timeoutMs: 10_000 },
});

const env: Environment = await client.create({
  id: "env_1",
  name: "demo",
  compute: { preset: "medium" },
});
const envs: Environment[] = await client.list();
const reconnected: Environment = await client.connect(env.id);

const isolateBackend: ComputeBackend = "isolate";
const execRes = await env.exec("echo hi", {
  compute: { mode: "auto" },
  backend: "native",
  cwd: "/workspace",
  env: { A: "1" },
  stdin: "hi",
  requestId: "6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11",
});
const tier: string | undefined = execRes.execution?.tier;

const handle: CommandHandle = await env.run("node", ["-v"], {
  detached: true,
  compute: { vcpu: 1, memoryMiB: 1024 },
  requestId: "6ab8dedc-1c8b-4eed-ae76-c0a9a462bb11",
});
for await (const chunk of handle.logsBytes({ acceptTruncation: true })) {
  const bytes: Uint8Array = chunk.data;
  void bytes;
}
await env.getCommand(handle.id, { cursor: handle.outputCursor });
await env.files.write("hello.txt", "hello");
const text: string = await env.files.read("hello.txt");
await env.stop();
await env.resume();
await env.delete();

// @ts-expect-error Commands use compute instead of legacy resources.
await env.exec("pwd", { resources: { cpu: 1 } });
// @ts-expect-error Commands do not support sudo.
await env.run("node", [], { sudo: true });
// @ts-expect-error Commands only support static stdin.
await env.run("node", [], { detached: true, stdin: true });
// @ts-expect-error Internal backend names are not accepted on the public SDK.
await env.exec("pwd", { backend: "celld" });
// @ts-expect-error Execution is always isolated; isolation option is removed.
await env.exec("pwd", { isolation: "sandbox" });

// Plugin authoring types remain supported via @putered/sdk/plugins.
const demoPlugin = definePlugin({
  name: "demo",
  execution: { backend: "v8" },
  tools: {
    echo: defineTool({
      input: z.object({ text: z.string() }),
      output: z.object({ text: z.string() }),
      handler: ({ text: value }) => ({ text: value }),
    }),
  },
});
void envs; void reconnected; void isolateBackend; void tier; void text; void CommandError; void wordCount; void demoPlugin;
