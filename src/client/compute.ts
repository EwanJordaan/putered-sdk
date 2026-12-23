import { Readable, Writable } from "node:stream";
import { z } from "zod";
import { PuteredError } from "../errors.js";
import { environmentVariablesSchema } from "../outbound-policy.js";
import { runCommandSchema } from "../tool-contract.js";
import { canonical } from "../tool-definition.js";
import { commandResult, type CommandResult } from "./command-output.js";
import {
  CommandHandle, loadCommandHandle, pipeCommand, recoveryOptions, startDetachedCommand, type GetCommandOptions,
} from "./commands.js";
import { asyncExecution } from "./execution.js";
import { EnvironmentFiles } from "./files.js";
import { inputContract } from "./input-contract.js";
import { execResultSchema } from "./responses.js";
import type { Transport } from "./transport.js";

const WIRE_ENGINE = "celld-ts";

const idSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const nameInputSchema = z.string().trim().min(1).max(128);
const nameResponseSchema = z.string().min(1).max(128);
const computePresetSchema = z.enum(["nano", "small", "medium", "large", "xlarge"]);
const backendSchema = z.enum(["auto", "isolate", "native"]);
const wireBackendResponseSchema = z.enum(["auto", "isolate", "native", "celld"]).transform(
  (value): ComputeBackend => (value === "celld" ? "isolate" : value),
);
const isolationSchema = z.enum(["trusted", "sandbox"]);
const timeoutSchema = z.int().min(1).max(300000);

const computeInputSchema = z.union([
  z.literal("auto"),
  computePresetSchema,
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({ preset: computePresetSchema }),
  z.strictObject({ vcpu: z.number().min(0.1).max(16), memoryMiB: z.int().min(64).max(16384) }),
]);

const computeResponseSchema = z.union([
  z.literal("auto"),
  computePresetSchema,
  z.object({ mode: z.literal("auto") }),
  z.object({ preset: computePresetSchema }),
  z.object({ vcpu: z.number().positive(), memoryMiB: z.number().positive() }),
]);

const settingsInputSchema = z.strictObject({
  compute: computeInputSchema.optional(),
  backend: backendSchema.optional(),
  isolation: isolationSchema.optional(),
  env: environmentVariablesSchema.optional(),
  timeoutMs: timeoutSchema.optional(),
});

const createInputSchema = settingsInputSchema.extend({
  id: idSchema.optional(),
  name: nameInputSchema.optional(),
});

const settingsResponseSchema = z.looseObject({
  compute: computeResponseSchema.optional(),
  backend: wireBackendResponseSchema.optional(),
  isolation: isolationSchema.optional(),
  env: environmentVariablesSchema.optional(),
  timeoutMs: timeoutSchema.optional(),
});

const recordSchema = z.object({
  engine: z.string().optional(),
  id: idSchema,
  name: nameResponseSchema.optional(),
  settings: settingsResponseSchema.default({}),
  status: z.enum(["active", "stopped"]),
});

const listResponseSchema = z.union([
  z.array(recordSchema),
  z.object({ environments: z.array(recordSchema) }).transform(value => value.environments),
]);

const deletedResponseSchema = z.object({ id: idSchema, deleted: z.literal(true) });

const commandMetaSchema = z.strictObject({
  compute: computeInputSchema.optional(),
  backend: backendSchema.optional(),
  isolation: isolationSchema.optional(),
  timeoutMs: timeoutSchema.optional(),
  queueTimeoutMs: timeoutSchema.optional(),
});

const execPayloadSchema = commandMetaSchema.extend({
  cwd: runCommandSchema.shape.cwd,
  env: environmentVariablesSchema.optional(),
  stdinBase64: runCommandSchema.shape.stdinBase64,
});

const computeRunCommandSchema = z.strictObject({
  ...runCommandSchema.shape,
  program: z.string().min(1).max(256).refine(
    value => !value.includes("\0") && value.trim() === value,
    "Program must be a non-empty name or path without NUL.",
  ),
}).superRefine((value, context) => {
  if (Buffer.byteLength(JSON.stringify({ program: value.program, args: value.args }), "utf8") > 65536)
    context.addIssue({ code: "custom", message: "Program and arguments exceed 64 KiB." });
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 256 * 1024)
    context.addIssue({ code: "custom", message: "Command input exceeds 256 KiB." });
  if (value.env && Buffer.byteLength(JSON.stringify(value.env), "utf8") > 64 * 1024)
    context.addIssue({ code: "custom", message: "Command environment exceeds 64 KiB." });
  if (value.stdinBase64 && Buffer.from(value.stdinBase64, "base64").byteLength > 64 * 1024)
    context.addIssue({ code: "custom", message: "Command stdin exceeds 64 KiB." });
  if (value.stdinBase64 !== undefined && value.stdinOpen)
    context.addIssue({ code: "custom", message: "Static stdin and open stdin are mutually exclusive." });
});

export type ComputePreset = "nano" | "small" | "medium" | "large" | "xlarge";
export type ComputeSpec =
  | "auto"
  | ComputePreset
  | { mode: "auto" }
  | { preset: ComputePreset }
  | { vcpu: number; memoryMiB: number };
export type ComputeBackend = "auto" | "isolate" | "native";
export type ComputeIsolation = "trusted" | "sandbox";
export interface ComputeSettings {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
  isolation?: ComputeIsolation;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}
export interface CreateComputeOptions extends ComputeSettings {
  id?: string;
  name?: string;
}
export interface ComputeRecordSettings {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
  isolation?: ComputeIsolation;
  env?: Record<string, string>;
  timeoutMs?: number;
  [key: string]: unknown;
}
export interface ComputeEnvironmentRecord {
  engine?: string;
  id: string;
  name?: string;
  settings: ComputeRecordSettings;
  status: "active" | "stopped";
}
export type ComputeExecResult = CommandResult;

export interface ComputeExecOptions {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
  isolation?: ComputeIsolation;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  queueTimeoutMs?: number;
  async?: boolean;
  check?: boolean;
  requestId?: string;
  signal?: AbortSignal;
}

export interface ComputeRunOptions extends ComputeExecOptions {
  stdout?: Writable;
  stderr?: Writable;
  detached?: boolean;
}

export type ComputeRequestOptions = { signal?: AbortSignal };

const execKeys = new Set([
  "compute", "backend", "isolation", "cwd", "env", "stdin",
  "timeoutMs", "queueTimeoutMs", "async", "check", "requestId", "signal",
]);
const runKeys = new Set([...execKeys, "stdout", "stderr", "detached"]);
const execFlags = ["async", "check"] as const;
const runFlags = ["async", "check", "detached"] as const;

function omitUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

function toWireBackend(backend: ComputeBackend | undefined): "auto" | "celld" | "native" | undefined {
  return backend === "isolate" ? "celld" : backend;
}

function normalizeCompute(value: unknown): unknown {
  if (value === "auto" || (typeof value === "object" && value !== null && (value as { mode?: unknown }).mode === "auto"))
    return "auto";
  if (typeof value === "object" && value !== null && typeof (value as { preset?: unknown }).preset === "string")
    return (value as { preset: string }).preset;
  return value;
}

function assertBackendIsolation(backend?: ComputeBackend, isolation?: ComputeIsolation): void {
  if (backend === "isolate" && isolation === "sandbox")
    throw new PuteredError("Sandbox isolation requires the native backend.", "INVALID_INPUT");
}

function validateComputeCommandOptions(method: "exec" | "run", options: Record<string, unknown>): void {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new PuteredError(`${method} options must be an object.`, "INVALID_INPUT");
  if ("resources" in options)
    throw new PuteredError("Compute commands use compute instead of resources.", "INVALID_INPUT");
  if ("sudo" in options)
    throw new PuteredError("sudo is not supported on compute commands.", "INVALID_INPUT");
  const keys = method === "run" ? runKeys : execKeys;
  const unknown = Object.keys(options).filter(key => !keys.has(key));
  if (unknown.length)
    throw new PuteredError(`Unsupported ${method} options: ${unknown.join(", ")}.`, "INVALID_INPUT");
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
    throw new PuteredError("signal must be an AbortSignal.", "INVALID_INPUT");
  for (const flag of method === "run" ? runFlags : execFlags)
    if (options[flag] !== undefined && typeof options[flag] !== "boolean")
      throw new PuteredError(`${flag} must be a boolean.`, "INVALID_INPUT");
  if (options.stdin === true || options.stdin instanceof Readable)
    throw new PuteredError("Compute commands only support static string or Uint8Array stdin.", "INVALID_INPUT");
  if (options.stdin !== undefined && typeof options.stdin !== "string" && !(options.stdin instanceof Uint8Array))
    throw new PuteredError("stdin must be a string or Uint8Array.", "INVALID_INPUT");
  if (method === "run") {
    for (const sink of [options.stdout, options.stderr])
      if (sink !== undefined && !(sink instanceof Writable))
        throw new PuteredError("stdout and stderr must be writable streams.", "INVALID_INPUT");
  }
}

function encodeStaticStdin(stdin?: string | Uint8Array): string | undefined {
  if (stdin === undefined) return undefined;
  const bytes = typeof stdin === "string"
    ? Buffer.from(stdin, "utf8")
    : Buffer.isBuffer(stdin) ? stdin : Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength);
  if (bytes.byteLength > 64 * 1024)
    throw new PuteredError("Static stdin exceeds 64 KiB.", "PAYLOAD_TOO_LARGE");
  return bytes.toString("base64");
}

export function parseComputeDefaults(defaults: ComputeSettings = {}): ComputeSettings {
  const parsed = omitUndefined(inputContract(settingsInputSchema, defaults));
  assertBackendIsolation(parsed.backend, parsed.isolation);
  return parsed;
}

export async function createComputeEnvironment(
  transport: Transport,
  defaults: ComputeSettings,
  options: CreateComputeOptions = {},
  { signal }: ComputeRequestOptions = {},
): Promise<ComputeEnvironment> {
  const { id: requestedId, name: requestedName, ...overrides } = inputContract(createInputSchema, options);
  const selected = { ...defaults, ...omitUndefined(overrides) };
  assertBackendIsolation(selected.backend, selected.isolation);
  const wireSettings = selected.backend === undefined
    ? selected
    : { ...selected, backend: toWireBackend(selected.backend) };
  const response = await transport.request("/environments", "POST", recordSchema, {
    engine: WIRE_ENGINE,
    ...(requestedId ? { id: requestedId } : {}),
    ...(requestedName ? { name: requestedName } : {}),
    settings: wireSettings,
  }, signal);
  if (requestedId && response.id !== requestedId)
    throw new PuteredError("Environment ID mismatch.", "PROTOCOL_ERROR");
  if (requestedName && response.name !== requestedName)
    throw new PuteredError("Environment name mismatch.", "PROTOCOL_ERROR");
  for (const key of Object.keys(selected) as (keyof ComputeSettings)[]) {
    const wanted = selected[key];
    if (wanted === undefined) continue;
    const expected = key === "compute" ? normalizeCompute(wanted) : wanted;
    const actual = key === "compute" ? normalizeCompute(response.settings.compute ?? null) : (response.settings[key] ?? null);
    if (canonical(expected) !== canonical(actual))
      throw new PuteredError(`Server did not preserve ${key}.`, "PROTOCOL_ERROR");
  }
  return new ComputeEnvironment(transport, response);
}

export async function connectComputeEnvironment(
  transport: Transport,
  environmentId: string,
  { signal }: ComputeRequestOptions = {},
): Promise<ComputeEnvironment> {
  const key = inputContract(idSchema, environmentId);
  const response = await transport.request(`/environments/${key}`, "GET", recordSchema, undefined, signal);
  if (response.id !== key) throw new PuteredError("Environment ID mismatch.", "PROTOCOL_ERROR");
  return new ComputeEnvironment(transport, response);
}

export async function listComputeEnvironments(
  transport: Transport,
  { signal }: ComputeRequestOptions = {},
): Promise<ComputeEnvironment[]> {
  const records = await transport.request(`/environments?engine=${WIRE_ENGINE}`, "GET", listResponseSchema, undefined, signal);
  return records.map(item => new ComputeEnvironment(transport, item));
}

export class ComputeEnvironment {
  #record: ComputeEnvironmentRecord;
  readonly #transport: Transport;
  readonly id: string;
  readonly files: EnvironmentFiles;
  constructor(transport: Transport, info: ComputeEnvironmentRecord) {
    this.#record = info;
    this.#transport = transport;
    this.id = info.id;
    this.files = new EnvironmentFiles(transport, info.id);
  }
  get name(): string | undefined { return this.#record.name; }
  get settings(): ComputeRecordSettings { return structuredClone(this.#record.settings); }
  get status(): "active" | "stopped" { return this.#record.status; }
  getCommand(id: string, options: GetCommandOptions = {}): Promise<CommandHandle> {
    return loadCommandHandle(this.#transport, this.id, id, options);
  }
  async exec(command: string, options: ComputeExecOptions = {}): Promise<CommandResult> {
    if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 64 * 1024)
      throw new PuteredError("Command must be nonempty and no larger than 64 KiB.", "INVALID_INPUT");
    validateComputeCommandOptions("exec", options as Record<string, unknown>);
    const stdinBase64 = encodeStaticStdin(options.stdin);
    const payload = inputContract(execPayloadSchema, omitUndefined({
      compute: options.compute,
      backend: options.backend,
      isolation: options.isolation,
      cwd: options.cwd,
      env: options.env,
      stdinBase64,
      timeoutMs: options.timeoutMs,
      queueTimeoutMs: options.queueTimeoutMs,
    }));
    assertBackendIsolation(
      payload.backend ?? this.#record.settings.backend,
      payload.isolation ?? this.#record.settings.isolation,
    );
    const wirePayload = payload.backend === undefined
      ? payload
      : { ...payload, backend: toWireBackend(payload.backend) };
    const input = {
      command,
      ...wirePayload,
      ...recoveryOptions(options),
    };
    const result = options.async || options.requestId !== undefined
      ? await asyncExecution(this.#transport, this.id, input, options.signal, "exec", true)
      : await this.#transport.request(`/environments/${this.id}/exec`, "POST", execResultSchema, input, options.signal);
    return commandResult(result, options.check ?? true);
  }
  run(program: string, args: readonly string[] | undefined, options: ComputeRunOptions & { detached: true }): Promise<CommandHandle>;
  run(program: string, args?: readonly string[], options?: ComputeRunOptions & { detached?: false | undefined }): Promise<CommandResult>;
  run(program: string, args?: readonly string[], options?: ComputeRunOptions): Promise<CommandResult | CommandHandle>;
  async run(program: string, args: readonly string[] = [], options: ComputeRunOptions = {}): Promise<CommandResult | CommandHandle> {
    validateComputeCommandOptions("run", options as Record<string, unknown>);
    const stdinBase64 = encodeStaticStdin(options.stdin);
    const command = inputContract(computeRunCommandSchema, omitUndefined({
      program,
      args,
      cwd: options.cwd,
      env: options.env,
      stdinBase64,
    }));
    const meta = inputContract(commandMetaSchema, omitUndefined({
      compute: options.compute,
      backend: options.backend,
      isolation: options.isolation,
      timeoutMs: options.timeoutMs,
      queueTimeoutMs: options.queueTimeoutMs,
    }));
    assertBackendIsolation(
      meta.backend ?? this.#record.settings.backend,
      meta.isolation ?? this.#record.settings.isolation,
    );
    const wireMeta = meta.backend === undefined
      ? meta
      : { ...meta, backend: toWireBackend(meta.backend) };
    const input = {
      ...command,
      ...wireMeta,
      ...recoveryOptions(options),
    };
    const interactive = options.detached === true || options.stdout !== undefined || options.stderr !== undefined;
    if (interactive) {
      const handle = await startDetachedCommand(this.#transport, this.id, input, options);
      if (options.detached) return handle;
      const result = await pipeCommand(handle, options);
      return commandResult(result, options.check ?? true);
    }
    const result = options.async || options.requestId !== undefined
      ? await asyncExecution(this.#transport, this.id, input, options.signal, "run", true)
      : await this.#transport.request(`/environments/${this.id}/run`, "POST", execResultSchema, input, options.signal);
    return commandResult(result, options.check ?? true);
  }
  private async transition(action: "stop" | "resume", { signal }: ComputeRequestOptions): Promise<this> {
    const expectedStatus = action === "stop" ? "stopped" : "active";
    const response = await this.#transport.request(`/environments/${this.id}/${action}`, "POST", recordSchema, {}, signal);
    if (response.id !== this.id || response.status !== expectedStatus)
      throw new PuteredError("Environment transition response mismatch.", "PROTOCOL_ERROR");
    this.#record = response;
    return this;
  }
  stop(options: ComputeRequestOptions = {}): Promise<this> { return this.transition("stop", options); }
  resume(options: ComputeRequestOptions = {}): Promise<this> { return this.transition("resume", options); }
  async delete(options: ComputeRequestOptions = {}): Promise<{ id: string; deleted: true }> {
    const response = await this.#transport.request(`/environments/${this.id}`, "DELETE", deletedResponseSchema, undefined, options.signal);
    if (response.id !== this.id) throw new PuteredError("Environment deletion response mismatch.", "PROTOCOL_ERROR");
    return response;
  }
}
