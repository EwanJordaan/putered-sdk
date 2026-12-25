import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { Readable, type Writable } from "node:stream";
import { PuteredError } from "../errors.js";
import { parseWireError, type Transport } from "./transport.js";
import { commandResult, CommandError, type CommandResult } from "./command-output.js";
import { execResultSchema } from "./responses.js";
import { CANCEL_REQUEST_TIMEOUT_MS, cancelSignalFromReason } from "./interrupts.js";

export const commandJobBaseSchema = z.object({
  id: z.string().uuid(), environmentId: z.string(), state: z.enum(["running", "completed", "failed", "unknown"]),
  phase: z.enum(["queued", "running"]).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(), result: z.unknown().optional(), error: z.string().optional(),
});

export const snapshotSchema = commandJobBaseSchema.extend({
  createdAt: z.number(), cursor: z.number().int().nonnegative(), program: z.string().optional(),
  nextSequence: z.number().int().nonnegative().optional(), stdinOpen: z.boolean().optional(), reset: z.literal(true).optional(),
  output: z.array(z.object({ stream: z.enum(["stdout", "stderr"]), data: z.string().max(87384) })).default([]),
});
type CommandSnapshot = z.infer<typeof snapshotSchema>;

const uuidSchema = z.string().uuid();
const inputAckSchema = z.object({ nextSequence: z.number().int().positive() });
export const commandTicketSchema = z.object({ jobId: uuidSchema, state: z.enum(["running", "completed", "failed"]), phase: z.enum(["queued", "running"]).optional(), commandPath: z.string().optional() });
export type OutputChunk = { stream: "stdout" | "stderr"; data: string };
export type OutputBytesChunk = { stream: "stdout" | "stderr"; data: Uint8Array };
export interface LogOptions { signal?: AbortSignal; acceptTruncation?: boolean }
export interface GetCommandOptions { cursor?: number; signal?: AbortSignal }
const commandSignalSchema = z.enum(["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP", "SIGQUIT", "SIGSTOP", "SIGCONT"]);
export type CommandSignal = z.infer<typeof commandSignalSchema>;

/** Caller IDs are supported by the direct server and force async submission. */
export function recoveryOptions(options: { requestId?: string; async?: boolean }): { requestId?: string } {
  if (options.requestId === undefined) return {};
  if (!uuidSchema.safeParse(options.requestId).success || options.requestId !== options.requestId.toLowerCase())
    throw new PuteredError("requestId must be a lowercase UUID.", "INVALID_INPUT");
  if (options.async === false) throw new PuteredError("requestId requires async execution.", "INVALID_INPUT");
  return { requestId: options.requestId };
}

function decodeBase64(value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw new PuteredError("Invalid command output bytes.", "PROTOCOL_ERROR");
  return bytes;
}
function decodeSnapshotOutput(value: CommandSnapshot, requestedCursor: number): { chunks: OutputBytesChunk[]; totalBytes: number } {
  const chunks: OutputBytesChunk[] = [];
  let totalBytes = 0;
  for (const item of value.output) {
    const data = decodeBase64(item.data);
    totalBytes += data.byteLength;
    chunks.push({ stream: item.stream, data });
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
  if (!result.success)
    throw new PuteredError("Invalid saved command result.", "PROTOCOL_ERROR", { cause: result.error });
  return commandResult(result.data, false);
}

/** A resumable command reference. Calls to wait/logs only inspect saved output; they never replay the command. */
export class CommandHandle {
  readonly id: string;
  private cursor = 0;
  private nextInputSequence = 0;
  private stdinOpen?: boolean;
  private _result?: CommandResult;
  private inputFailure?: unknown;
  private outputFailure?: unknown;
  private lostOutputHistory = false;
  private inputQueue: Promise<void> = Promise.resolve();
  private logsActive = false;
  private abortCleanup?: () => void;
  private cancelPromise?: Promise<void>;
  private outputPump?: Promise<void>;
  private outputPumpController?: AbortController;
  private polling?: { controller: AbortController; done: Promise<void>; readers: number };
  constructor(private readonly transport: Transport, readonly environmentId: string, id: string, private readonly path: string,
    private readonly program?: string, historyLost = false, nextInputSequence = 0, stdinOpen?: boolean, cursor = 0) {
    this.id = id;
    this.cursor = cursor;
    this.lostOutputHistory = historyLost;
    this.nextInputSequence = nextInputSequence;
    this.stdinOpen = stdinOpen;
  }
  /** Byte offset after the last yielded output frame. */
  get outputCursor(): number { return this.cursor; }
  get result(): CommandResult | undefined { return this._result; }
  recordInputFailure(error: unknown): void { this.inputFailure = error; }
  recordOutputFailure(error: unknown): void { this.outputFailure = error; }
  trackOutputPump(pump: Promise<void>, controller?: AbortController): void {
    this.outputPump = pump;
    this.outputPumpController = controller;
  }
  setAbortCleanup(cleanup: () => void): void { this.abortCleanup = cleanup; }
  requestCancel(signal: CommandSignal = "SIGTERM"): Promise<void> {
    if (!this.cancelPromise) {
      const effective: CommandSignal = this.program === "git" ? "SIGKILL" : signal;
      this.cancelPromise = this.kill(effective, AbortSignal.timeout(CANCEL_REQUEST_TIMEOUT_MS))
        .catch(() => undefined);
    }
    return this.cancelPromise;
  }
  awaitCancel(): Promise<void> { return this.cancelPromise ?? Promise.resolve(); }
  private finish(): void { this.abortCleanup?.(); this.abortCleanup = undefined; }
  async hasFinished(): Promise<boolean> {
    const { snapshot } = await this.snapshot(undefined, false, true);
    return snapshot.state !== "running";
  }
  private async snapshot(signal?: AbortSignal, advance = true, ignoreReset = false) {
    const requestedCursor = this.cursor;
    const value = await this.transport.request(`${this.path}?cursor=${requestedCursor}`, "GET", snapshotSchema, undefined, signal);
    if (value.id !== this.id || value.environmentId !== this.environmentId)
      throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
    const decoded = decodeSnapshotOutput(value, requestedCursor);
    if (value.reset) {
      this.lostOutputHistory = true;
      if (!ignoreReset) throw new PuteredError("Command output history was truncated; use logs({ acceptTruncation: true }) to continue with retained output.", "CONFLICT");
    }
    if (value.state !== "running") this.finish();
    if (advance) this.cursor = Math.max(this.cursor, value.cursor);
    if (value.stdinOpen !== undefined) this.stdinOpen = value.stdinOpen;
    return { snapshot: value, ...decoded };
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
        const { snapshot: value, chunks, totalBytes } = await this.snapshot(options.signal, false, options.acceptTruncation === true);
        this.lostOutputHistory = false;
        if (value.reset) this.cursor = value.cursor - totalBytes;
        for (const chunk of chunks) {
          this.cursor += chunk.data.byteLength;
          yield chunk;
        }
        if (value.state === "completed") {
          this._result = savedCommandResult(value.result);
          return;
        }
        if (value.state === "failed" || value.state === "unknown") commandFailure(value);
        await delay(250, undefined, { signal: options.signal });
      }
    } finally { this.logsActive = false; }
  }
  async wait(options: { signal?: AbortSignal; check?: boolean } = {}): Promise<CommandResult> {
    const { signal } = options;
    signal?.throwIfAborted();
    if (!this._result && !this.polling) {
      const controller = new AbortController();
      const poll = { controller, done: this.collect(controller.signal), readers: 0 };
      this.polling = poll;
      void poll.done.finally(() => {
        if (this.polling === poll) this.polling = undefined;
      }).catch(() => undefined);
    }
    const poll = this.polling;
    if (poll) {
      poll.readers++;
      let abort: (() => void) | undefined;
      try {
        if (!signal) await poll.done;
        else await Promise.race([poll.done, new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        })]);
      } catch (error) {
        if (signal?.aborted) await this.awaitCancel();
        if (error instanceof PuteredError)
          throw new PuteredError(error.message, error.code, {
            status: error.status,
            cause: error,
            environmentId: this.environmentId,
            commandId: this.id,
            requestId: error.requestId,
            path: error.path,
            operation: error.operation,
          });
        throw error;
      } finally {
        if (abort) signal!.removeEventListener("abort", abort);
        if (--poll.readers === 0) {
          if (this.polling === poll) this.polling = undefined;
          poll.controller.abort();
        }
      }
    }
    if (this.inputFailure !== undefined) throw this.inputFailure;
    if (this.outputFailure !== undefined) throw this.outputFailure;
    const result = this._result!;
    if ((options.check ?? true) && result.exitCode !== 0) throw new CommandError(result);
    return result;
  }
  private async collect(signal: AbortSignal): Promise<void> {
    if (this.outputPump) {
      const pump = this.outputPump;
      const controller = this.outputPumpController;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([pump, new Promise<never>((_, reject) => {
          onAbort = () => {
            controller?.abort(signal.reason);
            if (this.outputPump === pump) {
              this.outputPump = undefined;
              this.outputPumpController = undefined;
            }
            reject(signal.reason);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        })]);
      } finally {
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
      if (this.outputPump === pump) {
        this.outputPump = undefined;
        this.outputPumpController = undefined;
      }
    }
    signal.throwIfAborted();
    if (this.inputFailure !== undefined) throw this.inputFailure;
    if (this.outputFailure !== undefined) throw this.outputFailure;
    while (!this._result) {
      const { snapshot: value } = await this.snapshot(signal, false, true);
      if (value.state === "completed") {
        this._result = savedCommandResult(value.result);
        return;
      }
      if (value.state !== "running") commandFailure(value);
      await delay(250, undefined, { signal });
    }
  }
  async writeStdin(input: string | Uint8Array): Promise<void> {
    if (this.stdinOpen === false) throw new PuteredError("Command stdin is closed.", "CONFLICT");
    const bytes = typeof input === "string"
      ? Buffer.from(input, "utf8")
      : Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (!bytes.byteLength || bytes.byteLength > 32 * 1024) throw new PuteredError("Each stdin write must contain 1 to 32 KiB.", "INVALID_INPUT");
    await this.sendInput({ input: bytes.toString("base64") }, true);
  }
  async closeStdin(): Promise<void> {
    if (this.stdinOpen === false) throw new PuteredError("Command stdin is already closed.", "CONFLICT");
    await this.sendInput({ close: true }, false);
  }
  private sendInput(value: { input: string } | { close: true }, stdinOpen: boolean): Promise<void> {
    return this.enqueueInput(async () => {
      const result = await this.transport.request(`${this.path}/input`, "POST",
        inputAckSchema,
        { sequence: this.nextInputSequence, ...value });
      if (result.nextSequence < this.nextInputSequence + 1)
        throw new PuteredError("Invalid command input sequence response.", "PROTOCOL_ERROR");
      this.nextInputSequence = result.nextSequence;
      this.stdinOpen = stdinOpen;
    });
  }
  async kill(signal: CommandSignal = "SIGTERM", abortSignal?: AbortSignal): Promise<void> {
    if (!commandSignalSchema.safeParse(signal).success) throw new PuteredError("Unsupported command signal.", "INVALID_INPUT");
    if (this.program === "git" && signal !== "SIGKILL")
      throw new PuteredError("Direct Wasm Git only supports SIGKILL.", "CONFLICT");
    const result = await this.transport.request(`${this.path}/signal`, "POST", snapshotSchema, { signal }, abortSignal);
    if (result.id !== this.id || result.environmentId !== this.environmentId)
      throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
  }
  private enqueueInput<T>(action: () => Promise<T>): Promise<T> {
    const result = this.inputQueue.then(action);
    this.inputQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function validateCommandPath(path: string | undefined, environmentId: string, jobId: string): string {
  const expected = `/environments/${environmentId}/commands/${jobId}`;
  if (path === `/v1${expected}`) return expected;
  if (path !== undefined && path !== expected) throw new PuteredError("Command ticket path is invalid.", "PROTOCOL_ERROR");
  return path ?? `/execution-jobs/${jobId}`;
}

export function registerCommandTicket(transport: Transport, environmentId: string,
  ticket: z.output<typeof commandTicketSchema>, requestId?: string): string {
  if (requestId !== undefined && ticket.jobId !== requestId)
    throw new PuteredError("Command ticket identity mismatch.", "PROTOCOL_ERROR");
  const path = validateCommandPath(ticket.commandPath, environmentId, ticket.jobId);
  transport.rememberCommandPath(environmentId, ticket.jobId, path);
  return path;
}

export async function loadCommandHandle(transport: Transport, environmentId: string, id: string, options: GetCommandOptions = {}): Promise<CommandHandle> {
  if (!uuidSchema.safeParse(id).success) throw new PuteredError("Command ID must be a UUID.", "INVALID_INPUT");
  const cursor = options.cursor ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new PuteredError("Invalid output cursor.", "INVALID_INPUT");
  let path = transport.commandPath(environmentId, id);
  const read = () => transport.request(`${path}?cursor=${cursor}`, "GET", snapshotSchema, undefined, options.signal);
  const value = await read().catch(error => {
    // Without a ticket, direct servers only know the environment-scoped read route.
    if (!(error instanceof PuteredError) || ![404, 426].includes(error.status) || path !== `/execution-jobs/${id}`) throw error;
    path = `/environments/${environmentId}/commands/${id}`;
    return read();
  });
  if (value.id !== id || value.environmentId !== environmentId)
    throw new PuteredError("Command result identity mismatch.", "PROTOCOL_ERROR");
  decodeSnapshotOutput(value, cursor);
  transport.rememberCommandPath(environmentId, id, path);
  return new CommandHandle(transport, environmentId, id, path, value.program, value.reset === true,
    value.nextSequence ?? 0, value.stdinOpen, cursor);
}

export async function startDetachedCommand(
  transport: Transport,
  environmentId: string,
  input: Record<string, unknown> & { requestId?: string },
  options: {
    detached?: boolean;
    stdin?: string | Uint8Array | Readable | true;
    stdout?: Writable;
    stderr?: Writable;
    signal?: AbortSignal;
    requestId?: string;
  },
): Promise<CommandHandle> {
  const ticket = await transport.submitCommand(environmentId, "run", commandTicketSchema, input, options.signal);
  const path = registerCommandTicket(transport, environmentId, ticket, input.requestId);
  const handle = new CommandHandle(transport, environmentId, ticket.jobId, path, input.program as string,
    false, 0, input.stdinOpen === true);
  let outputController: AbortController | undefined;
  if (options.signal) {
    if (options.signal.aborted) {
      await handle.requestCancel(cancelSignalFromReason(options.signal.reason));
      throw new PuteredError("Command cancelled after submission.", "CANCELLED", {
        environmentId, commandId: ticket.jobId, requestId: options.requestId,
      });
    }
    const abort = () => {
      outputController?.abort(options.signal?.reason);
      void handle.requestCancel(cancelSignalFromReason(options.signal?.reason));
    };
    options.signal.addEventListener("abort", abort, { once: true });
    handle.setAbortCleanup(() => options.signal?.removeEventListener("abort", abort));
  }
  if (options.detached && options.stdin instanceof Readable) {
    void pumpCommandInput(handle, options.stdin).catch(error => handle.recordInputFailure(error));
  }
  if (options.detached && (options.stdout || options.stderr)) {
    outputController = new AbortController();
    const controller = outputController;
    const outputPump = pumpCommandOutput(handle, options.stdout, options.stderr, controller.signal)
      .catch(error => {
        if (controller.signal.aborted) return;
        handle.recordOutputFailure(error);
        return handle.requestCancel("SIGTERM");
      });
    handle.trackOutputPump(outputPump, controller);
  }
  return handle;
}

export async function pipeCommand(handle: CommandHandle, options: { stdin?: string | Uint8Array | Readable | true;
  stdout?: Writable; stderr?: Writable; signal?: AbortSignal }): Promise<CommandResult> {
  try {
    const input = options.stdin instanceof Readable ? pumpCommandInput(handle, options.stdin) : undefined;
    await Promise.all([input, pumpCommandOutput(handle, options.stdout, options.stderr, options.signal)]);
    if (!handle.result) await handle.wait();
    return handle.result!;
  } catch (error) {
    await handle.requestCancel(cancelSignalFromReason(options.signal?.reason));
    if (options.signal?.aborted) {
      throw new PuteredError(
        error instanceof Error ? error.message : "Command cancelled.",
        "CANCELLED",
        { environmentId: handle.environmentId, commandId: handle.id, cause: error },
      );
    }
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
