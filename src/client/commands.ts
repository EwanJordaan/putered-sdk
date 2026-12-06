import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { Readable, type Writable } from "node:stream";
import { PuteredError } from "../errors.js";
import { uuidSchema } from "../tool-contract.js";
import { parseWireError, type Transport } from "./transport.js";
import { asBuffer, execResultSchema, type CallOptions } from "./input-contract.js";

type ExecutionData = z.infer<typeof execResultSchema>;

/** A completed command failed. Both original streams remain available. */
export class CommandError extends PuteredError {
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly result: CommandResult;
  constructor(result: CommandResult) {
    super(result.memoryLimitExceeded
      ? `Command exceeded its memory limit (exit code ${result.exitCode}).`
      : `Command exited with code ${result.exitCode}.`, "EXECUTION_FAILED");
    this.name = "CommandError";
    this.output = result.output ?? (result.stderr ? result.stdout + result.stderr : result.stdout);
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.exitCode = result.exitCode;
    this.result = result;
  }
}

export interface CommandResult extends ExecutionData {
  /** Collected stdout followed by stderr; no extra request or chronological ordering. */
  readonly output: string;
}

export function commandResult(result: ExecutionData, check = true): CommandResult {
  const command = Object.hasOwn(result, "output") ? result as CommandResult
    : Object.defineProperty(result, "output", { enumerable: false, value: result.stderr ? result.stdout + result.stderr : result.stdout }) as CommandResult;
  if (check && command.exitCode !== 0) throw new CommandError(command);
  return command;
}

const commandJobBaseSchema = z.object({
  id: uuidSchema, environmentId: z.string(), state: z.enum(["running", "completed", "failed", "unknown"]),
  phase: z.enum(["queued", "running"]).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(), result: z.unknown().optional(), error: z.string().optional(),
});
const snapshotSchema = commandJobBaseSchema.extend({
  createdAt: z.number(), cursor: z.number().int().nonnegative(), program: z.string().optional(),
  nextSequence: z.number().int().nonnegative().optional(), stdinOpen: z.boolean().optional(), reset: z.literal(true).optional(),
  output: z.array(z.object({ stream: z.enum(["stdout", "stderr"]), data: z.string().max(87384) })).default([]),
});
type CommandSnapshot = z.infer<typeof snapshotSchema>;

export const commandTicketSchema = z.object({ jobId: uuidSchema, state: z.literal("running"), phase: z.enum(["queued", "running"]).optional(), commandPath: z.string().optional() });
const asyncExecutionResponseSchema = z.union([commandTicketSchema, execResultSchema]);
const nextSequenceSchema = z.object({ nextSequence: z.number().int().positive() });
export type OutputChunk = { stream: "stdout" | "stderr"; data: string };
export type OutputBytesChunk = { stream: "stdout" | "stderr"; data: Uint8Array };
export interface LogOptions { signal?: AbortSignal; acceptTruncation?: boolean }
export interface GetCommandOptions { cursor?: number; signal?: AbortSignal }
const commandSignalSchema = z.enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT", "SIGSTOP", "SIGCONT"]);
export type CommandSignal = z.infer<typeof commandSignalSchema>;

function decodeSnapshotOutput(value: CommandSnapshot, requestedCursor: number, collect = true): { chunks: OutputBytesChunk[]; totalBytes: number } {
  const chunks: OutputBytesChunk[] = [];
  let totalBytes = 0;
  for (const item of value.output) {
    const data = Buffer.from(item.data, "base64");
    if (data.toString("base64") !== item.data) throw new PuteredError("Invalid command output bytes.", "PROTOCOL_ERROR");
    totalBytes += data.byteLength;
    if (collect) chunks.push({ stream: item.stream, data });
  }
  if (value.cursor < requestedCursor || value.cursor < totalBytes || (!value.reset && value.cursor !== requestedCursor + totalBytes))
    throw new PuteredError("Invalid command output cursor.", "PROTOCOL_ERROR");
  return { chunks, totalBytes };
}
function commandFailure(snapshot: CommandSnapshot): never {
  if (snapshot.state === "unknown") throw new PuteredError(snapshot.error ?? "Command outcome is unknown.", "CONFLICT");
  if (snapshot.state === "failed")
    throw parseWireError(snapshot.result, snapshot.error ?? "Command execution failed.", snapshot.httpStatus);
  throw new PuteredError("Command is still running.", "PROTOCOL_ERROR");
}
function savedCommandResult(value: unknown): CommandResult {
  const result = execResultSchema.safeParse(value);
  if (!result.success) throw new PuteredError("Invalid saved command result.", "PROTOCOL_ERROR", { cause: result.error });
  return commandResult(result.data, false);
}

/** A resumable command reference. Calls to wait/logs only inspect saved output; they never replay the command. */
export class CommandHandle {
  private _result?: CommandResult;
  private inputFailure?: unknown;
  private outputFailure?: unknown;
  private inputQueue: Promise<void> = Promise.resolve();
  private logsActive = false;
  private abortCleanup?: () => void;
  private outputPump?: Promise<void>;
  constructor(private readonly transport: Transport, readonly environmentId: string, readonly id: string, private readonly path: string,
    private readonly program?: string, private lostOutputHistory = false, private nextInputSequence = 0, private stdinOpen?: boolean, private cursor = 0) {}
  /** Byte offset after the last yielded output frame. */
  get outputCursor(): number { return this.cursor; }
  get result(): CommandResult | undefined { return this._result; }
  recordInputFailure(error: unknown): void { this.inputFailure = error; }
  recordOutputFailure(error: unknown): void { this.outputFailure = error; }
  trackOutputPump(pump: Promise<void>): void { this.outputPump = pump; }
  setAbortCleanup(cleanup: () => void): void { this.abortCleanup = cleanup; }
  private finish(): void { this.abortCleanup?.(); this.abortCleanup = undefined; }
  async hasFinished(): Promise<boolean> {
    return (await this.snapshot(undefined, true, false)).snapshot.state !== "running";
  }
  private async snapshot(signal?: AbortSignal, ignoreReset = false, collect = true) {
    const requestedCursor = this.cursor;
    const value = await this.transport.request(`${this.path}?cursor=${requestedCursor}`, "GET", snapshotSchema, undefined, signal);
    if (value.id !== this.id || value.environmentId !== this.environmentId)
      throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
    const decoded = decodeSnapshotOutput(value, requestedCursor, collect);
    if (value.reset) {
      this.lostOutputHistory = true;
      if (!ignoreReset) throw new PuteredError("Command output history was truncated; use logs({ acceptTruncation: true }) to continue with retained output.", "CONFLICT");
    }
    if (value.state !== "running") this.finish();
    if (value.stdinOpen !== undefined) this.stdinOpen = value.stdinOpen;
    return { snapshot: value, chunks: decoded.chunks, totalBytes: decoded.totalBytes };
  }
  /** UTF-8 text convenience; use logsBytes() for binary output. */
  async *logs(options: LogOptions = {}): AsyncGenerator<OutputChunk> {
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    for await (const item of this.logsBytes(options)) {
      const data = decoders[item.stream].decode(item.data, { stream: true });
      if (data) yield { stream: item.stream, data };
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const data = decoders[stream].decode();
      if (data) yield { stream, data };
    }
  }
  /** Raw output bytes. Truncation requires explicit acceptance of missing history. */
  async *logsBytes(options: LogOptions = {}): AsyncGenerator<OutputBytesChunk> {
    if (this.logsActive) throw new PuteredError("Only one logs() iterator may read a command at a time.", "CONFLICT");
    this.logsActive = true;
    try {
      if (this.lostOutputHistory && !options.acceptTruncation) throw new PuteredError("Command output history was truncated; use logs({ acceptTruncation: true }) to continue with retained output.", "CONFLICT");
      for (;;) {
        options.signal?.throwIfAborted();
        const { snapshot: value, chunks, totalBytes } = await this.snapshot(options.signal, options.acceptTruncation === true);
        this.lostOutputHistory = false;
        if (value.reset) this.cursor = value.cursor - totalBytes;
        for (const chunk of chunks) { this.cursor += chunk.data.byteLength; yield chunk; }
        if (value.state === "completed") { this._result = savedCommandResult(value.result); return; }
        if (value.state === "failed" || value.state === "unknown") commandFailure(value);
        await delay(250, undefined, { signal: options.signal });
      }
    } finally { this.logsActive = false; }
  }
  async wait(options: { signal?: AbortSignal; check?: boolean } = {}): Promise<CommandResult> {
    if (this.inputFailure !== undefined) throw this.inputFailure;
    if (this.outputFailure !== undefined) throw this.outputFailure;
    for (;;) {
      options.signal?.throwIfAborted();
      const { snapshot: value } = await this.snapshot(options.signal, true, false);
      if (value.state === "completed") {
        await this.outputPump;
        this._result = savedCommandResult(value.result);
        if (this.inputFailure !== undefined) throw this.inputFailure;
        if (this.outputFailure !== undefined) throw this.outputFailure;
        if ((options.check ?? true) && this._result.exitCode !== 0) throw new CommandError(this._result);
        return this._result;
      }
      if (value.state === "failed" || value.state === "unknown") commandFailure(value);
      await delay(250, undefined, { signal: options.signal });
    }
  }
  async writeStdin(input: string | Uint8Array): Promise<void> {
    if (this.stdinOpen === false) throw new PuteredError("Command stdin is closed.", "CONFLICT");
    const bytes = asBuffer(input);
    if (!bytes.byteLength || bytes.byteLength > 32 * 1024) throw new PuteredError("Each stdin write must contain 1 to 32 KiB.", "INVALID_INPUT");
    await this.sendInput({ input: bytes.toString("base64") }, true);
  }
  async closeStdin(): Promise<void> {
    if (this.stdinOpen === false) throw new PuteredError("Command stdin is already closed.", "CONFLICT");
    await this.sendInput({ close: true }, false);
  }
  private sendInput(value: { input: string } | { close: true }, stdinOpen: boolean): Promise<void> {
    const run = this.inputQueue.then(async () => {
      const result = await this.transport.request(`${this.path}/input`, "POST", nextSequenceSchema, { sequence: this.nextInputSequence, ...value });
      if (result.nextSequence < this.nextInputSequence + 1)
        throw new PuteredError("Invalid command input sequence response.", "PROTOCOL_ERROR");
      this.nextInputSequence = result.nextSequence;
      this.stdinOpen = stdinOpen;
    });
    this.inputQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  async kill(signal: CommandSignal = "SIGTERM"): Promise<void> {
    if (!commandSignalSchema.safeParse(signal).success) throw new PuteredError("Unsupported command signal.", "INVALID_INPUT");
    if (this.program === "git" && signal !== "SIGKILL")
      throw new PuteredError("Direct Wasm Git only supports SIGKILL.", "CONFLICT");
    const result = await this.transport.request(`${this.path}/signal`, "POST", snapshotSchema, { signal });
    if (result.id !== this.id || result.environmentId !== this.environmentId)
      throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
  }
}

export function registerCommandTicket(transport: Transport, environmentId: string,
  ticket: z.output<typeof commandTicketSchema>, requestId?: string): string {
  if (requestId !== undefined && ticket.jobId !== requestId)
    throw new PuteredError("Command ticket identity mismatch.", "PROTOCOL_ERROR");
  const expected = `/environments/${environmentId}/commands/${ticket.jobId}`;
  if (ticket.commandPath !== undefined && ticket.commandPath !== expected)
    throw new PuteredError("Command ticket path is invalid.", "PROTOCOL_ERROR");
  const path = ticket.commandPath ?? `/execution-jobs/${ticket.jobId}`;
  transport.rememberCommandPath(environmentId, ticket.jobId, path);
  return path;
}

/** Submit exactly once. Polling reads the saved result; it never replays execution. */
export async function asyncExecution(transport: Transport, environmentId: string,
  input: ({ command: string; requestId?: string } | { program: string; args: string[]; requestId?: string }) &
    Pick<CallOptions, "timeoutMs" | "wait" | "resources" | "queueTimeoutMs">,
  signal?: AbortSignal, endpoint: "exec" | "run" = "exec"): Promise<ExecutionData> {
  const accepted = await transport.request(`/environments/${environmentId}/${endpoint}?async=1`, "POST",
    asyncExecutionResponseSchema, input, signal);
  // Direct core servers may return their ordinary result instead of a job ticket.
  if ("stdout" in accepted) return accepted;
  const commandPath = registerCommandTicket(transport, environmentId, accepted, input.requestId);
  let cancelCommand: (() => void) | undefined;
  if (signal) {
    cancelCommand = () => {
      void transport.request(`${commandPath}/signal`, "POST", snapshotSchema, { signal: "SIGKILL" })
        .then(snapshot => {
          if (snapshot.id !== accepted.jobId || snapshot.environmentId !== environmentId)
            throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
        }).catch(() => undefined);
    };
    if (signal.aborted) cancelCommand();
    else signal.addEventListener("abort", cancelCommand, { once: true });
  }
  const deadline = AbortSignal.timeout(30 * 60 * 1000);
  const pollingSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    for (;;) {
      pollingSignal.throwIfAborted();
      const job = await transport.request(accepted.commandPath ? `${commandPath}?cursor=0` : commandPath, "GET", commandJobBaseSchema, undefined, pollingSignal);
      if (job.id !== accepted.jobId || job.environmentId !== environmentId)
        throw new PuteredError("Execution result identity mismatch.", "PROTOCOL_ERROR");
      if (job.state === "unknown") throw new PuteredError(job.error ?? "Execution outcome is unknown.", "CONFLICT");
      if (job.state === "failed") {
        if (job.httpStatus === undefined || job.httpStatus < 300) throw new PuteredError("Invalid saved execution failure.", "PROTOCOL_ERROR");
        throw parseWireError(job.result, job.error ?? "Execution failed.", job.httpStatus);
      }
      if (job.state === "completed") {
        const result = execResultSchema.safeParse(job.result);
        if (!result.success || job.httpStatus === undefined || job.httpStatus < 200 || job.httpStatus >= 300)
          throw new PuteredError("Invalid saved execution result.", "PROTOCOL_ERROR");
        return result.data;
      }
      await delay(1000, undefined, { signal: pollingSignal });
    }
  } catch (error) {
    const code = signal?.aborted ? "CANCELLED" : deadline.aborted ? "TIMEOUT" : error instanceof PuteredError ? error.code : "NETWORK_ERROR";
    throw new PuteredError(`${error instanceof Error ? error.message : "Could not collect execution result."} Execution ID: ${accepted.jobId}. Inspect this execution before retrying; the command was not replayed.`,
      code, { ...(error instanceof PuteredError && error.code === code ? { status: error.status } : {}), cause: error });
  } finally {
    if (cancelCommand) signal?.removeEventListener("abort", cancelCommand);
  }
}

export async function loadCommandHandle(transport: Transport, environmentId: string, id: string, options: GetCommandOptions = {}): Promise<CommandHandle> {
  if (!uuidSchema.safeParse(id).success) throw new PuteredError("Command ID must be a UUID.", "INVALID_INPUT");
  const cursor = options.cursor ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new PuteredError("Invalid output cursor.", "INVALID_INPUT");
  const path = transport.commandPath(environmentId, id);
  const value = await transport.request(`${path}?cursor=${cursor}`, "GET", snapshotSchema, undefined, options.signal);
  if (value.id !== id || value.environmentId !== environmentId)
    throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
  decodeSnapshotOutput(value, cursor, false);
  return new CommandHandle(transport, environmentId, id, path, value.program, value.reset === true, value.nextSequence ?? 0, value.stdinOpen, cursor);
}

export async function pipeCommand(handle: CommandHandle, options: { stdin?: string | Uint8Array | Readable | true;
  stdout?: Writable; stderr?: Writable; signal?: AbortSignal }): Promise<CommandResult> {
  try {
    const input = options.stdin instanceof Readable ? pumpCommandInput(handle, options.stdin) : undefined;
    await Promise.all([input, pumpCommandOutput(handle, options.stdout, options.stderr, options.signal)]);
    if (!handle.result) await handle.wait();
    return handle.result!;
  } catch (error) {
    await handle.kill("SIGKILL").catch(() => undefined);
    throw error;
  }
}

export async function pumpCommandOutput(handle: CommandHandle, stdout?: Writable, stderr?: Writable,
  signal?: AbortSignal): Promise<void> {
  for await (const item of handle.logsBytes({ signal })) {
    const sink = item.stream === "stdout" ? stdout : stderr;
    if (!sink) continue;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        if (error) setImmediate(() => sink.removeListener("error", onError));
        else sink.removeListener("error", onError);
        error ? reject(error) : resolve();
      };
      const onError = (error: Error) => finish(error);
      sink.once("error", onError);
      try { sink.write(item.data, error => finish(error)); }
      catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }
}

export async function pumpCommandInput(handle: CommandHandle, input: Readable): Promise<void> {
  try {
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < bytes.byteLength; offset += 32 * 1024)
        await handle.writeStdin(bytes.subarray(offset, offset + 32 * 1024));
    }
    await handle.closeStdin();
  } catch (error) {
    if (await handle.hasFinished().catch(() => false)) return;
    await handle.kill("SIGKILL").catch(() => undefined);
    throw error;
  }
}
