import { Readable, Writable } from "node:stream";
import { z } from "zod";
import { PuteredError } from "../errors.js";
import { canonical } from "../json.js";
import { commandResult, type CommandResult } from "./command-output.js";
import {
  CommandHandle, loadCommandHandle, pipeCommand, recoveryOptions, startDetachedCommand, type GetCommandOptions,
} from "./commands.js";
import { asyncExecution } from "./execution.js";
import { EnvironmentFiles } from "./files.js";
import { ForegroundRunTracker } from "./interrupts.js";
import { execResultSchema } from "./responses.js";
import { Transport } from "./transport.js";

export { PuteredError, ERROR_CODES } from "../errors.js";
export type { ErrorCode } from "../errors.js";
export { CommandError } from "./command-output.js";
export type { CommandResult } from "./command-output.js";
export { CommandHandle } from "./commands.js";
export type { CommandSignal, OutputChunk, OutputBytesChunk, LogOptions, GetCommandOptions } from "./commands.js";
export * from "./files.js";

const WIRE_ENGINE = "celld-ts";

const idSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const nameInputSchema = z.string().trim().min(1).max(128);
const nameResponseSchema = z.string().min(1).max(128);
const computePresetSchema = z.enum(["nano", "small", "medium", "large", "xlarge"]);
const backendSchema = z.enum(["auto", "isolate", "native"]);
const wireBackendResponseSchema = z.enum(["auto", "isolate", "native", "celld"]).transform(
  (value): ComputeBackend => (value === "celld" ? "isolate" : value),
);
const timeoutSchema = z.int().min(1).max(300000);
const envSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z.string().refine(value => !value.includes("\0"), "Environment values must not contain NUL."),
).refine(value => Buffer.byteLength(JSON.stringify(value), "utf8") <= 64 * 1024, "Environment variables exceed 64 KiB.");

const cwdSchema = z.string().min(1).refine(
  value => !value.includes("\0") && (value === "/workspace" || value.startsWith("/workspace/")) && !value.split("/").includes(".."),
  "Working directory must stay inside /workspace.",
).optional();

const stdinBase64Schema = z.string().max(87384).refine(
  value => value.length % 4 === 0
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    && Buffer.from(value, "base64").toString("base64") === value,
  "stdinBase64 must be canonical base64.",
).optional();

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
  env: envSchema.optional(),
  timeoutMs: timeoutSchema.optional(),
});

const createInputSchema = settingsInputSchema.extend({
  id: idSchema.optional(),
  name: nameInputSchema.optional(),
});

const settingsResponseSchema = z.looseObject({
  compute: computeResponseSchema.optional(),
  backend: wireBackendResponseSchema.optional(),
  env: envSchema.optional(),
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
  timeoutMs: timeoutSchema.optional(),
  queueTimeoutMs: timeoutSchema.optional(),
});

const execPayloadSchema = commandMetaSchema.extend({
  cwd: cwdSchema,
  env: envSchema.optional(),
  stdinBase64: stdinBase64Schema,
});

const runPayloadSchema = execPayloadSchema.extend({
  program: z.string().min(1).max(256).refine(
    value => !value.includes("\0") && value.trim() === value,
    "Program must be a non-empty name or path without NUL.",
  ),
  args: z.array(z.string().refine(value => !value.includes("\0"), "Arguments must not contain NUL.")).max(4096).default([]),
}).superRefine((value, context) => {
  let argChars = value.program.length;
  for (let i = 0; i < value.args.length; i++) argChars += value.args[i].length;
  const maxArgJsonBytes = argChars * 6 + value.args.length * 4 + 64;
  if (maxArgJsonBytes > 65536 && Buffer.byteLength(JSON.stringify({ program: value.program, args: value.args }), "utf8") > 65536)
    context.addIssue({ code: "custom", message: "Program and arguments exceed 64 KiB." });
  const mightExceedTotal = maxArgJsonBytes > 256 * 1024 || value.env !== undefined ||
    (value.stdinBase64 !== undefined && value.stdinBase64.length > 1024) ||
    (value.cwd !== undefined && value.cwd.length > 1024);
  if (mightExceedTotal) {
    const commandBytes = Buffer.byteLength(JSON.stringify({
      program: value.program,
      args: value.args,
      ...(value.cwd !== undefined ? { cwd: value.cwd } : {}),
      ...(value.env !== undefined ? { env: value.env } : {}),
      ...(value.stdinBase64 !== undefined ? { stdinBase64: value.stdinBase64 } : {}),
    }), "utf8");
    if (commandBytes > 256 * 1024)
      context.addIssue({ code: "custom", message: "Command input exceeds 256 KiB." });
  }
  if (value.stdinBase64 && value.stdinBase64.length > 87380 && Buffer.from(value.stdinBase64, "base64").byteLength > 64 * 1024)
    context.addIssue({ code: "custom", message: "Command stdin exceeds 64 KiB." });
});

export type ComputePreset = "nano" | "small" | "medium" | "large" | "xlarge";
export type ComputeSpec =
  | "auto"
  | ComputePreset
  | { mode: "auto" }
  | { preset: ComputePreset }
  | { vcpu: number; memoryMiB: number };
export type ComputeBackend = "auto" | "isolate" | "native";

export interface EnvironmentSettings {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
}

export interface CreateEnvironmentOptions extends EnvironmentSettings {
  id?: string;
  name?: string;
}

export interface EnvironmentRecordSettings {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
  env?: Record<string, string>;
  timeoutMs?: number;
  [key: string]: unknown;
}

export interface EnvironmentRecord {
  engine?: string;
  id: string;
  name?: string;
  settings: EnvironmentRecordSettings;
  status: "active" | "stopped";
}

export interface PuteredOptions {
  apiKey?: string;
  defaults?: EnvironmentSettings;
  fetch?: typeof fetch;
  /** Cancel active foreground runs on process SIGINT/SIGTERM (default true). */
  cancelOnInterrupt?: boolean;
}

export type RequestOptions = { signal?: AbortSignal };
export type ExecResult = CommandResult;

export interface ExecOptions {
  compute?: ComputeSpec;
  backend?: ComputeBackend;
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

export interface RunOptions extends ExecOptions {
  stdout?: Writable;
  stderr?: Writable;
  detached?: boolean;
}

const execKeys = new Set([
  "compute", "backend", "cwd", "env", "stdin",
  "timeoutMs", "queueTimeoutMs", "async", "check", "requestId", "signal",
]);
const runKeys = new Set([...execKeys, "stdout", "stderr", "detached"]);
const execFlags = ["async", "check"] as const;
const runFlags = ["async", "check", "detached"] as const;

function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw new PuteredError(`${path}${issue?.message ?? "Invalid input."}`, "INVALID_INPUT");
  }
  return parsed.data;
}

function omitUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const key in value) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) result[key] = value[key];
  }
  return result as Partial<T>;
}

function normalizeCompute(value: unknown): unknown {
  if (value === "auto" || (typeof value === "object" && value !== null && (value as { mode?: unknown }).mode === "auto"))
    return "auto";
  if (typeof value === "object" && value !== null && typeof (value as { preset?: unknown }).preset === "string")
    return (value as { preset: string }).preset;
  return value;
}

function validateCommandOptions(method: "exec" | "run", options: Record<string, unknown>): void {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new PuteredError(`${method} options must be an object.`, "INVALID_INPUT");
  if ("resources" in options)
    throw new PuteredError("Commands use compute instead of resources.", "INVALID_INPUT");
  if ("sudo" in options)
    throw new PuteredError("sudo is not supported.", "INVALID_INPUT");
  const keys = method === "run" ? runKeys : execKeys;
  let unknown: string[] | undefined;
  for (const key in options) {
    if (Object.hasOwn(options, key) && !keys.has(key)) (unknown ??= []).push(key);
  }
  if (unknown)
    throw new PuteredError(`Unsupported ${method} options: ${unknown.join(", ")}.`, "INVALID_INPUT");
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
    throw new PuteredError("signal must be an AbortSignal.", "INVALID_INPUT");
  for (const flag of method === "run" ? runFlags : execFlags)
    if (options[flag] !== undefined && typeof options[flag] !== "boolean")
      throw new PuteredError(`${flag} must be a boolean.`, "INVALID_INPUT");
  if (options.stdin === true || options.stdin instanceof Readable)
    throw new PuteredError("Commands only support static string or Uint8Array stdin.", "INVALID_INPUT");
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

const deletionIds = z.array(z.string().regex(/^env_[a-zA-Z0-9_-]{1,60}$/)).min(1).max(50)
  .refine(ids => new Set(ids).size === ids.length, "Duplicate environment IDs.");
const deletionResults = z.array(z.object({
  id: idSchema,
  status: z.enum(["active", "busy", "deleting", "delete_failed", "deleted", "not_found"]),
}));
export type DeletionResult = z.output<typeof deletionResults>[number];

async function deleteEnvironment(transport: Transport, id: string, signal?: AbortSignal) {
  const response = await transport.request(`/environments/${id}`, "DELETE", deletedResponseSchema, undefined, signal);
  if (response.id !== id) throw new PuteredError("Environment deletion response mismatch.", "PROTOCOL_ERROR");
  return response;
}

/** Putered SDK client for persistent hybrid-compute environments. */
export class Putered {
  readonly #transport: Transport;
  readonly #defaults: EnvironmentSettings;
  readonly #foreground: ForegroundRunTracker;
  constructor(options: PuteredOptions = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new PuteredError("Invalid Putered client options.", "INVALID_INPUT");
    if ((options as { baseUrl?: unknown }).baseUrl !== undefined)
      throw new PuteredError("Custom Putered base URL is not supported.", "INVALID_INPUT");
    if (options.cancelOnInterrupt !== undefined && typeof options.cancelOnInterrupt !== "boolean")
      throw new PuteredError("cancelOnInterrupt must be a boolean.", "INVALID_INPUT");
    const apiKey = options.apiKey ?? process.env.PUTERED_API_KEY;
    if (typeof apiKey !== "string" || apiKey.length < 32)
      throw new PuteredError("A valid Putered API key is required.", "INVALID_INPUT");
    const defaults = omitUndefined(parseInput(settingsInputSchema, options.defaults ?? {}));
    this.#defaults = defaults;
    this.#transport = new Transport(apiKey, options.fetch ?? fetch);
    this.#foreground = new ForegroundRunTracker(options.cancelOnInterrupt ?? true);
  }
  /** Cancels and awaits termination requests for all active foreground runs on this client. */
  cancelActiveRuns(): Promise<void> { return this.#foreground.cancelAll(); }
  async create(options: CreateEnvironmentOptions = {}, { signal }: RequestOptions = {}): Promise<Environment> {
    const { id: requestedId, name: requestedName, ...overrides } = parseInput(createInputSchema, options);
    const selected = { ...this.#defaults, ...omitUndefined(overrides) };
    const response = await this.#transport.request("/environments", "POST", recordSchema, {
      engine: WIRE_ENGINE,
      ...(requestedId ? { id: requestedId } : {}),
      ...(requestedName ? { name: requestedName } : {}),
      settings: selected,
    }, signal);
    if (requestedId && response.id !== requestedId)
      throw new PuteredError("Environment ID mismatch.", "PROTOCOL_ERROR");
    if (requestedName && response.name !== requestedName)
      throw new PuteredError("Environment name mismatch.", "PROTOCOL_ERROR");
    for (const key of Object.keys(selected) as (keyof EnvironmentSettings)[]) {
      const wanted = selected[key];
      if (wanted === undefined) continue;
      const expected = key === "compute" ? normalizeCompute(wanted) : wanted;
      const actual = key === "compute" ? normalizeCompute(response.settings.compute ?? null) : (response.settings[key] ?? null);
      if (canonical(expected) !== canonical(actual))
        throw new PuteredError(`Server did not preserve ${key}.`, "PROTOCOL_ERROR");
    }
    return new Environment(this.#transport, response, this.#foreground);
  }
  async connect(environmentId: string, { signal }: RequestOptions = {}): Promise<Environment> {
    const key = parseInput(idSchema, environmentId);
    const response = await this.#transport.request(`/environments/${key}`, "GET", recordSchema, undefined, signal);
    if (response.id !== key) throw new PuteredError("Environment ID mismatch.", "PROTOCOL_ERROR");
    return new Environment(this.#transport, response, this.#foreground);
  }
  /** Delete or retry by ID after losing the original environment handle. */
  async delete(id: string, { signal }: RequestOptions = {}): Promise<{ id: string; deleted: true }> {
    return deleteEnvironment(this.#transport, parseInput(idSchema, id), signal);
  }

  /** Queue up to 50 distinct hosted environments in one request. */
  deleteMany(ids: readonly string[], { signal }: RequestOptions = {}): Promise<DeletionResult[]> {
    return this.deletionBatch("delete-many", ids, signal);
  }

  /** Inspect the current lifecycle of each ID without queuing more work. */
  deletionStatus(ids: readonly string[], { signal }: RequestOptions = {}): Promise<DeletionResult[]> {
    return this.deletionBatch("deletion-status", ids, signal);
  }

  private async deletionBatch(action: "delete-many" | "deletion-status", input: readonly string[], signal?: AbortSignal) {
    const ids = parseInput(deletionIds, input);
    const results = await this.#transport.request(`/environments/${action}`, "POST", deletionResults, { ids }, signal);
    if (results.length !== ids.length || results.some((result, i) => result.id !== ids[i] ||
        result.status === (action === "delete-many" ? "active" : "busy")))
      throw new PuteredError("Environment deletion batch response mismatch.", "PROTOCOL_ERROR");
    return results;
  }

  async list({ signal }: RequestOptions = {}): Promise<Environment[]> {
    const records = await this.#transport.request(`/environments?engine=${WIRE_ENGINE}`, "GET", listResponseSchema, undefined, signal);
    return records.map(item => new Environment(this.#transport, item, this.#foreground));
  }
}

export class Environment {
  #record: EnvironmentRecord;
  readonly #transport: Transport;
  readonly #foreground: ForegroundRunTracker;
  readonly id: string;
  readonly files: EnvironmentFiles;
  constructor(transport: Transport, info: EnvironmentRecord, foreground = new ForegroundRunTracker(true)) {
    this.#record = info;
    this.#transport = transport;
    this.#foreground = foreground;
    this.id = info.id;
    this.files = new EnvironmentFiles(transport, info.id);
  }
  get name(): string | undefined { return this.#record.name; }
  get settings(): EnvironmentRecordSettings { return structuredClone(this.#record.settings); }
  get status(): "active" | "stopped" { return this.#record.status; }
  getCommand(id: string, options: GetCommandOptions = {}): Promise<CommandHandle> {
    return loadCommandHandle(this.#transport, this.id, id, options);
  }
  private async executeCommand(
    endpoint: "exec" | "run",
    input: ({ command: string; requestId?: string } | { program: string; args: string[]; requestId?: string }) & Record<string, unknown>,
    options: ExecOptions,
  ): Promise<CommandResult> {
    const result = await this.#foreground.run(options.signal, (signal) =>
      options.async || options.requestId !== undefined
        ? asyncExecution(this.#transport, this.id, input, signal, endpoint, true)
        : this.#transport.request(`/environments/${this.id}/${endpoint}`, "POST", execResultSchema, input, signal),
    );
    return commandResult(result, options.check ?? true);
  }
  async exec(command: string, options: ExecOptions = {}): Promise<CommandResult> {
    if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 64 * 1024)
      throw new PuteredError("Command must be nonempty and no larger than 64 KiB.", "INVALID_INPUT");
    validateCommandOptions("exec", options as Record<string, unknown>);
    const payload = parseInput(execPayloadSchema, omitUndefined({
      compute: options.compute,
      backend: options.backend,
      cwd: options.cwd,
      env: options.env,
      stdinBase64: encodeStaticStdin(options.stdin),
      timeoutMs: options.timeoutMs,
      queueTimeoutMs: options.queueTimeoutMs,
    }));
    return this.executeCommand("exec", { command, ...payload, ...recoveryOptions(options) }, options);
  }
  run(program: string, args: readonly string[] | undefined, options: RunOptions & { detached: true }): Promise<CommandHandle>;
  run(program: string, args?: readonly string[], options?: RunOptions & { detached?: false | undefined }): Promise<CommandResult>;
  run(program: string, args?: readonly string[], options?: RunOptions): Promise<CommandResult | CommandHandle>;
  async run(program: string, args: readonly string[] = [], options: RunOptions = {}): Promise<CommandResult | CommandHandle> {
    validateCommandOptions("run", options as Record<string, unknown>);
    const payload = parseInput(runPayloadSchema, omitUndefined({
      program,
      args,
      cwd: options.cwd,
      env: options.env,
      stdinBase64: encodeStaticStdin(options.stdin),
      compute: options.compute,
      backend: options.backend,
      timeoutMs: options.timeoutMs,
      queueTimeoutMs: options.queueTimeoutMs,
    }));
    const input = { ...payload, ...recoveryOptions(options) };
    if (options.detached === true) return startDetachedCommand(this.#transport, this.id, input, options);
    if (options.stdout !== undefined || options.stderr !== undefined) {
      const result = await this.#foreground.run(options.signal, async (signal) => {
        const streamedOptions = { ...options, signal };
        const handle = await startDetachedCommand(this.#transport, this.id, input, streamedOptions);
        return pipeCommand(handle, streamedOptions);
      });
      return commandResult(result, options.check ?? true);
    }
    return this.executeCommand("run", input, options);
  }
  private async transition(action: "stop" | "resume", { signal }: RequestOptions): Promise<this> {
    const expectedStatus = action === "stop" ? "stopped" : "active";
    const response = await this.#transport.request(`/environments/${this.id}/${action}`, "POST", recordSchema, {}, signal);
    if (response.id !== this.id || response.status !== expectedStatus)
      throw new PuteredError("Environment transition response mismatch.", "PROTOCOL_ERROR");
    this.#record = response;
    return this;
  }
  stop(options: RequestOptions = {}): Promise<this> { return this.transition("stop", options); }
  resume(options: RequestOptions = {}): Promise<this> { return this.transition("resume", options); }
  async delete(options: RequestOptions = {}): Promise<{ id: string; deleted: true }> {
    return deleteEnvironment(this.#transport, this.id, options.signal);
  }
}
