import { z } from "zod";
import { createHash } from "node:crypto";
import { canonical, validName } from "./tool-definition.js";
import { assetReferenceSchema } from "./asset-contract.js";
import { presetIdSchema } from "./preset-contract.js";
import { internetPolicySchema } from "./network-policy.js";
import { environmentVariablesSchema, outboundPolicySchema, outboundPolicyWriteSchema } from "./outbound-policy.js";

const name = z.string().refine(validName);
const guestPath = z.string().min(1).max(4096).refine(path =>
  path.startsWith("/") && !/[\\\x00-\x1f\x7f*?\[\]]/.test(path) &&
  !path.split("/").some(part => part === "." || part === "..") && !path.includes("//"),
  "Persistence paths must be absolute guest paths without traversal or glob patterns.")
  .transform(path => path.length > 1 ? path.replace(/\/$/, "") : path);
export const persistenceSchema = z.union([
  z.enum(["workspace", "workspace-and-dependencies", "full", "none"]),
  z.strictObject({ mode: z.literal("custom"), include: z.array(guestPath).min(1).max(128),
    exclude: z.array(guestPath).max(128).optional() }),
]);
export type Persistence = z.infer<typeof persistenceSchema>;
export const samePersistence = (a: Persistence, b: Persistence) => JSON.stringify(a) === JSON.stringify(b);

export const uuidSchema = z.string().uuid();
export const resourcesSchema = z.strictObject({
  cpu: z.number().min(0.25).max(8).multipleOf(0.25).optional(),
  memoryMiB: z.number().int().min(256).max(8192).multipleOf(256).optional(),
});
const schema = z.record(z.string(), z.unknown());
const manifestSchema = z.strictObject({
  name,
  version: z.string().min(1).max(64),
  execution: z.strictObject({ backend: z.enum(["v8", "native"]) }),
  assets: z.record(name, assetReferenceSchema).refine(assets => Object.keys(assets).length > 0 && Object.keys(assets).length <= 16).optional(),
  tools: z.record(name, z.strictObject({
    description: z.string().max(1024).optional(),
    inputSchema: schema,
    outputSchema: schema,
  })).refine(tools => Object.keys(tools).length > 0 && Object.keys(tools).length <= 32),
}).refine(value => !value.assets || value.execution.backend === "native", "Binary assets require native execution.");
export const artifactSchema = z.strictObject({
  format: z.literal(1), target: z.literal("node22"), manifest: manifestSchema,
  code: z.string().min(1).max(2 * 1024 * 1024),
});
export type ToolArtifact = z.infer<typeof artifactSchema>;
export const toolIdSchema = z.string().regex(/^tool_[a-f0-9]{64}$/);
export const storedToolSchema = z.strictObject({ id: toolIdSchema, visibility: z.literal("private"), manifest: manifestSchema });
export type StoredTool = z.infer<typeof storedToolSchema>;
export const toolOptionsSchema = z.strictObject({ visibility: z.literal("private").optional() });
export const environmentSettingsSchema = z.strictObject({
  git: z.boolean().optional(),
  execution: z.strictObject({ mode: z.enum(["auto", "isolate-only", "native-only"]), allowSudo: z.boolean().optional() }).optional(),
  network: z.discriminatedUnion("mode", [z.strictObject({ mode: z.literal("disabled") }), internetPolicySchema]).optional(),
  timeoutMs: z.number().int().min(1).max(300000).optional(),
  resources: resourcesSchema.optional(),
});
export const executionPreferenceSchema = z.strictObject({
  default: z.enum(["auto", "native", "v8"]).optional(),
  programs: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), z.enum(["auto", "native", "v8"])).optional(),
});
export const environmentSchema = z.strictObject({
  persistence: persistenceSchema.optional(),
  execution: executionPreferenceSchema.optional(),
  name: z.string().min(1).max(100).refine(value => value === value.trim(), "Environment names must be trimmed.").optional(),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  tools: z.array(toolIdSchema).max(64),
  settings: environmentSettingsSchema,
  template: presetIdSchema.optional(),
  env: environmentVariablesSchema.optional(),
  networkPolicy: outboundPolicySchema.optional(),
});
export type EnvironmentRecord = z.infer<typeof environmentSchema>;
export const createEnvironmentSchema = z.strictObject({
  persistence: persistenceSchema.optional(),
  execution: executionPreferenceSchema.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  template: z.union([z.literal("general"), presetIdSchema]).optional(),
  tools: z.array(toolIdSchema).max(64).optional(),
  settings: environmentSettingsSchema.optional(),
  env: environmentVariablesSchema.optional(),
  networkPolicy: outboundPolicyWriteSchema.optional(),
});
export const callOptionsSchema = z.strictObject({
  wait: z.literal(true).optional(),
  timeoutMs: z.number().int().min(1).max(300000).optional(),
  queueTimeoutMs: z.number().int().min(1).max(300000).optional(),
  resources: resourcesSchema.optional(),
});
export const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const runCommandSchema = z.strictObject({
  program: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
  args: z.array(z.string().refine(value => !value.includes("\0"), "Arguments must not contain NUL.")).max(4096).default([]),
  cwd: z.string().min(1).refine(value => !value.includes("\0") &&
    (value === "/workspace" || value.startsWith("/workspace/")) && !value.split("/").includes(".."),
    "Working directory must stay inside /workspace.").optional(),
  env: environmentVariablesSchema.optional(),
  stdinBase64: z.string().max(87384).refine(value => value.length % 4 === 0 &&
    Buffer.from(value, "base64").toString("base64") === value, "stdinBase64 must be canonical base64.").optional(),
  stdinOpen: z.literal(true).optional(),
  sudo: z.boolean().optional(),
}).superRefine((value, context) => {
  const argsBytes = Buffer.byteLength(JSON.stringify(value.args), "utf8");
  if (argsBytes + Buffer.byteLength(value.program, "utf8") + 24 > 65536 &&
      Buffer.byteLength(JSON.stringify({ program: value.program, args: value.args }), "utf8") > 65536)
    context.addIssue({ code: "custom", message: "Program and arguments exceed 64 KiB." });
  const roughTotal = argsBytes + (value.stdinBase64?.length ?? 0) + (value.cwd?.length ?? 0) * 6 + 128;
  if ((value.env || roughTotal > 256 * 1024) && Buffer.byteLength(JSON.stringify(value), "utf8") > 256 * 1024)
    context.addIssue({ code: "custom", message: "Command input exceeds 256 KiB." });
  if (value.stdinBase64) {
    const pad = value.stdinBase64.endsWith("==") ? 2 : value.stdinBase64.endsWith("=") ? 1 : 0;
    if ((value.stdinBase64.length * 3) / 4 - pad > 64 * 1024)
      context.addIssue({ code: "custom", message: "Command stdin exceeds 64 KiB." });
  }
  if (value.stdinBase64 !== undefined && value.stdinOpen)
    context.addIssue({ code: "custom", message: "Static stdin and open stdin are mutually exclusive." });
});
export function artifactId(artifact: ToolArtifact): string {
  return `tool_${createHash("sha256").update(canonical(artifact)).digest("hex")}`;
}
