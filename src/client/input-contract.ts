import { z } from "zod";
import { PuteredError, type ErrorCode } from "../errors.js";
import { DEFAULT_INTERNET_BYTES, preservesNetworkRules } from "../network-policy.js";
import { redactOutboundPolicy } from "../outbound-policy.js";
import { callOptionsSchema, environmentSchema, environmentSettingsSchema, resourcesSchema, storedToolSchema, type EnvironmentRecord } from "../tool-contract.js";
import { assetId, assetReferenceSchema, assetSummarySchema, assetUploadSchema } from "../asset-contract.js";
import { presetId, presetSchema } from "../preset-contract.js";
import { MAX_BYTES, canonical, jsonValue } from "../json.js";

export interface CallOptions {
  wait?: true;
  timeoutMs?: number;
  queueTimeoutMs?: number;
  resources?: { cpu?: number; memoryMiB?: number };
  signal?: AbortSignal;
}

export const asBuffer = (input: string | Uint8Array): Buffer =>
  typeof input === "string" ? Buffer.from(input) : Buffer.from(input.buffer, input.byteOffset, input.byteLength);

export function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) result[key] = entry;
  return result as Partial<T>;
}

export function inputContract<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  try { return schema.parse(value); }
  catch (error) { throw new PuteredError("Input does not match the SDK contract.", "INVALID_INPUT", { cause: error }); }
}

/** Validate each override before merging, and treat explicit undefined as omission. */
export function mergeResources(...values: unknown[]): z.output<typeof resourcesSchema> {
  const merged: z.output<typeof resourcesSchema> = {};
  for (const value of values) {
    if (value === undefined) continue;
    Object.assign(merged, defined(inputContract(resourcesSchema, value)));
  }
  return merged;
}

export function executionCallOptions(options: CallOptions, ...resourceLayers: unknown[]) {
  const resources = mergeResources(...resourceLayers, options.resources);
  return inputContract(callOptionsSchema, defined({
    wait: options.wait, timeoutMs: options.timeoutMs, queueTimeoutMs: options.queueTimeoutMs,
    resources: Object.keys(resources).length ? resources : undefined,
  }));
}

export function assertEnvAndOutboundPolicy(
  requested: { env?: EnvironmentRecord["env"]; networkPolicy?: Parameters<typeof redactOutboundPolicy>[0] },
  record: Pick<EnvironmentRecord, "env" | "networkPolicy">,
): void {
  if (requested.env !== undefined && canonical(record.env ?? null) !== canonical(requested.env))
    throw new PuteredError("Environment response does not preserve the requested environment variables.", "PROTOCOL_ERROR");
  if (requested.networkPolicy !== undefined && canonical(record.networkPolicy ?? null) !== canonical(redactOutboundPolicy(requested.networkPolicy)))
    throw new PuteredError("Environment response does not preserve the requested outbound network policy.", "PROTOCOL_ERROR");
}

export function assertNetworkPreserved(
  expected: EnvironmentRecord["settings"]["network"],
  actual: EnvironmentRecord["settings"]["network"],
  code: ErrorCode,
  messages: { rules: string; limit: string },
): void {
  if (expected?.mode !== "internet" || actual?.mode !== "internet") return;
  if (!preservesNetworkRules(expected, actual)) throw new PuteredError(messages.rules, code);
  if (expected.maxBytesPerExecution !== undefined &&
      (actual.maxBytesPerExecution ?? DEFAULT_INTERNET_BYTES) > expected.maxBytesPerExecution)
    throw new PuteredError(messages.limit, code);
}

// Ignore additive envelope metadata, never unknown request/policy/manifest fields.
export const environmentResponseSchema = environmentSchema.strip();
export const storedToolResponseSchema = storedToolSchema.strip().superRefine((value, ctx) => {
  try { jsonValue(value.manifest); }
  catch { ctx.addIssue({ code: "custom", message: "Tool manifest must contain bounded JSON data." }); }
});
export const assetReferenceResponseSchema = assetReferenceSchema.strip();
export const assetSummaryResponseSchema = assetSummarySchema.strip();
export const cancelledResponseSchema = z.object({ cancelled: z.literal(true) });
export const toolCallResponseSchema = z.object({ output: z.unknown() });
export const assetUploadResponseSchema = assetUploadSchema.strip().superRefine((value, ctx) => {
  const files = new Map(value.manifest.files.map(file => [file.sha256, file]));
  if (assetId(value.manifest) !== value.id)
    ctx.addIssue({ code: "custom", message: "Upload ID does not match its manifest." });
  const offsetKeys = Object.keys(value.offsets);
  if (offsetKeys.length !== files.size || offsetKeys.some(hash => !files.has(hash)))
    ctx.addIssue({ code: "custom", message: "Upload offsets do not match its files." });
  for (const [hash, file] of files) {
    const offset = value.offsets[hash];
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.bytes ||
        (offset !== file.bytes && offset % value.chunkBytes !== 0) ||
        ((value.state === "ready" || value.state === "validating") && offset !== file.bytes))
      ctx.addIssue({ code: "custom", message: "Invalid upload offset or state." });
  }
});
export const presetResponseSchema = presetSchema.extend({
  defaults: presetSchema.shape.defaults.unwrap().extend({ settings: environmentSettingsSchema }).optional(),
}).strip().superRefine((value, ctx) => {
  if (presetId(value.name, value.archiveSha256) !== value.id)
    ctx.addIssue({ code: "custom", message: "Preset ID does not match its name and archive." });
});
const count = z.number().int().nonnegative();
const duration = z.number().nonnegative();
export const allocationUsageSchema = z.object({
  enforced: z.literal(true), durationMs: count,
  cpuQuotaMicros: z.number().int().positive(), memoryBytes: z.number().int().positive(),
  cpuMicros: count.optional(),
});
export const execResultSchema = z.object({
  stdout: z.string().max(MAX_BYTES), stdoutBase64: z.string().max(Math.ceil(MAX_BYTES / 3) * 4), stderr: z.string().max(MAX_BYTES),
  exitCode: z.number().int(), durationMs: duration, hostDurationMs: duration,
  memoryLimitExceeded: z.boolean().optional(),
  allocationUsage: allocationUsageSchema.optional(),
  networkUsage: z.object({ sentBytes: count, receivedBytes: count, connections: count, limitBytes: count }).optional(),
  gitMetrics: z.array(z.object({ durationMs: duration, wasmMemoryBytes: count, helperCount: count })).optional(),
  pythonMetrics: z.object({
    backend: z.enum(["wasm", "native"]), warm: z.boolean(), sessionId: z.string().optional(),
    initMs: duration, executionMs: duration, rssBytes: count, cpuMicros: count.optional(), wasmMemoryBytes: count.optional(),
  }).optional(),
}).superRefine((value, ctx) => {
  if (Buffer.byteLength(value.stdout, "utf8") === value.stdout.length) {
    if (value.stdout.length > MAX_BYTES || Buffer.from(value.stdout, "latin1").toString("base64") !== value.stdoutBase64)
      ctx.addIssue({ code: "custom", message: "Execution stdout does not match its base64 bytes." });
    return;
  }
  const bytes = Buffer.from(value.stdoutBase64, "base64");
  if (bytes.length > MAX_BYTES || bytes.toString("base64") !== value.stdoutBase64 || bytes.toString("utf8") !== value.stdout)
    ctx.addIssue({ code: "custom", message: "Execution stdout does not match its base64 bytes." });
});
