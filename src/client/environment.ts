import { z } from "zod";
import { Readable, Writable } from "node:stream";
import { runCommandSchema, resourcesSchema, samePersistence, uuidSchema, type EnvironmentRecord, type Persistence } from "../tool-contract.js";
import { freezeRecord, type DeepReadonly } from "../tool-definition.js";
import { PuteredError } from "../errors.js";
import { updateEnvironmentSchema, type OutboundPolicy } from "../outbound-policy.js";
import type { Transport } from "./transport.js";
import { asBuffer, assertEnvAndOutboundPolicy, defined, environmentResponseSchema, execResultSchema, executionCallOptions, inputContract, type CallOptions } from "./input-contract.js";
import {
  asyncExecution, CommandHandle, commandResult, commandTicketSchema, loadCommandHandle, pipeCommand,
  pumpCommandInput, pumpCommandOutput, registerCommandTicket, type CommandResult, type GetCommandOptions,
} from "./commands.js";
import { capturePreset, type CapturePresetOptions } from "./presets.js";
import { EnvironmentTerminals } from "./terminals.js";
import { EnvironmentTools } from "./tools.js";

export interface ExecOptions extends CallOptions { async?: boolean; check?: boolean; requestId?: string }
interface RunOptionsBase extends CallOptions {
  async?: boolean; check?: boolean; cwd?: string; env?: Readonly<Record<string, string>>;
  stdout?: Writable; stderr?: Writable; sudo?: boolean; requestId?: string;
}
export type RunOptions = RunOptionsBase & (
  { stdin?: string | Uint8Array | Readable; detached?: boolean } |
  { stdin: true; detached: true }
);
export type ExecResult = CommandResult;

const stopResponseSchema = z.object({ id: z.string(), stopped: z.literal(true) });
const deleteResponseSchema = z.object({ id: z.string(), deleted: z.literal(true) });

function assertBooleanFlags(options: Record<string, unknown>, names: readonly string[]): void {
  for (const name of names)
    if (options[name] !== undefined && typeof options[name] !== "boolean")
      throw new PuteredError(`${name} must be a boolean.`, "INVALID_INPUT");
}

/** Caller IDs are supported by the direct server and force async submission. */
function recoveryOptions(options: { requestId?: string; async?: boolean }): { requestId?: string } {
  if (options.requestId === undefined) return {};
  if (!uuidSchema.safeParse(options.requestId).success || options.requestId !== options.requestId.toLowerCase())
    throw new PuteredError("requestId must be a lowercase UUID.", "INVALID_INPUT");
  if (options.async === false) throw new PuteredError("requestId requires async execution.", "INVALID_INPUT");
  return { requestId: options.requestId };
}

export class Environment {
  readonly terminals: EnvironmentTerminals;
  readonly tools: EnvironmentTools;
  readonly id: string;
  constructor(private readonly transport: Transport, private readonly record: EnvironmentRecord,
    private readonly configResources?: z.infer<typeof resourcesSchema>) {
    this.id = record.id;
    this.terminals = new EnvironmentTerminals(transport, record.id);
    this.tools = new EnvironmentTools(transport, record, configResources);
  }
  /** Display name returned by Putered; older records may omit it. */
  get name(): string | undefined { return this.record.name; }
  /** Stored creation-time policy. Reconnect keeps this choice. */
  get persistence(): Persistence { return structuredClone(this.record.persistence ?? "full"); }
  /** Environment variables stored with this environment. */
  get env(): DeepReadonly<Record<string, string>> | undefined {
    return this.record.env === undefined ? undefined : freezeRecord(structuredClone(this.record.env));
  }
  /** Outbound request policy stored with this environment; transformed header values may be redacted. */
  get networkPolicy(): DeepReadonly<OutboundPolicy> | undefined {
    return this.record.networkPolicy === undefined ? undefined : freezeRecord(structuredClone(this.record.networkPolicy));
  }
  capturePreset(options: CapturePresetOptions) { return capturePreset(this.transport, this.id, options); }
  getCommand(id: string, options: GetCommandOptions = {}): Promise<CommandHandle> {
    return loadCommandHandle(this.transport, this.id, id, options);
  }
  /** Save the selected filesystem scope and release local state. Finish or cancel
   * active commands/terminals first. Does not save live processes or RAM. */
  async stop(options: { signal?: AbortSignal } = {}): Promise<{ id: string; stopped: true }> {
    const res = await this.transport.request(`/environments/${this.id}/stop`, "POST", stopResponseSchema, {}, options.signal);
    if (res.id !== this.id) throw new PuteredError("Environment response identity mismatch.", "PROTOCOL_ERROR");
    return res;
  }
  /** Restore saved files now. exec/run also resume automatically on demand. */
  async resume(options: { signal?: AbortSignal } = {}): Promise<Environment> {
    const record = await this.transport.request(`/environments/${this.id}/resume`, "POST", environmentResponseSchema, {}, options.signal);
    if (record.id !== this.id) throw new PuteredError("Environment response identity mismatch.", "PROTOCOL_ERROR");
    if (!samePersistence(this.persistence, record.persistence ?? "full"))
      throw new PuteredError("Resume response changed the environment's persistence policy.", "PROTOCOL_ERROR");
    return new Environment(this.transport, record, this.configResources);
  }
  /** Replace stored environment variables and/or outbound request policy. */
  async update(value: z.input<typeof updateEnvironmentSchema>, options: { signal?: AbortSignal } = {}): Promise<this> {
    const request = inputContract(updateEnvironmentSchema, value);
    const record = await this.transport.request(`/environments/${this.id}`, "PATCH", environmentResponseSchema, request, options.signal);
    if (record.id !== this.id) throw new PuteredError("Environment response identity mismatch.", "PROTOCOL_ERROR");
    assertEnvAndOutboundPolicy(request, record);
    Object.assign(this.record, record);
    return this;
  }
  /** Permanently delete this environment and its stored workspace data. */
  async delete(options: { signal?: AbortSignal } = {}): Promise<{ id: string; deleted: true }> {
    const res = await this.transport.request(`/environments/${this.id}`, "DELETE", deleteResponseSchema, undefined, options.signal);
    if (res.id !== this.id) throw new PuteredError("Environment response identity mismatch.", "PROTOCOL_ERROR");
    return res;
  }
  /** Stored settings from create/connect; no request or live health check. */
  describe(): DeepReadonly<EnvironmentRecord> { return freezeRecord(structuredClone(this.record)); }
  private async executeCommand(endpoint: "exec" | "run", input: Parameters<typeof asyncExecution>[2], options: ExecOptions): Promise<ExecResult> {
    const result = options.async || options.requestId !== undefined
      ? await asyncExecution(this.transport, this.id, input, options.signal, endpoint)
      : await this.transport.request(`/environments/${this.id}/${endpoint}`, "POST", execResultSchema, input, options.signal);
    return commandResult(result, options.check ?? true);
  }
  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 64 * 1024)
      throw new PuteredError("Command must be nonempty and no larger than 64 KiB.", "INVALID_INPUT");
    assertBooleanFlags(options as Record<string, unknown>, ["async", "check"]);
    return this.executeCommand("exec", {
      command, ...recoveryOptions(options),
      ...executionCallOptions(options, this.configResources, this.record.settings.resources),
    }, options);
  }
  run(program: string, args: readonly string[] | undefined, options: RunOptions & { detached: true }): Promise<CommandHandle>;
  run(program: string, args?: readonly string[], options?: RunOptions & { detached?: false | undefined }): Promise<ExecResult>;
  run(program: string, args?: readonly string[], options?: RunOptions): Promise<ExecResult | CommandHandle>;
  async run(program: string, args: readonly string[] = [], options: RunOptions = {}): Promise<ExecResult | CommandHandle> {
    const openStdin = options.stdin === true || options.stdin instanceof Readable;
    assertBooleanFlags(options as Record<string, unknown>, ["async", "check", "detached"]);
    if (options.stdin === true && options.detached !== true)
      throw new PuteredError("stdin: true requires detached: true so the command can be written interactively.", "INVALID_INPUT");
    if (options.stdin !== undefined && options.stdin !== true && typeof options.stdin !== "string" &&
        !(options.stdin instanceof Uint8Array) && !(options.stdin instanceof Readable))
      throw new PuteredError("stdin must be text, bytes, a Node Readable, or true.", "INVALID_INPUT");
    for (const sink of [options.stdout, options.stderr])
      if (sink !== undefined && !(sink instanceof Writable))
        throw new PuteredError("stdout and stderr must be writable streams.", "INVALID_INPUT");
    if (options.sudo && !this.record.settings.execution?.allowSudo)
      throw new PuteredError("Sudo was not enabled for this environment.", "POLICY_DENIED");
    if (options.sudo && program === "git")
      throw new PuteredError("Sudo is unsupported for direct Wasm Git.", "INVALID_INPUT");
    if (program === "git" && openStdin)
      throw new PuteredError("Interactive stdin is unsupported for direct Wasm Git.", "INVALID_INPUT");
    const stdinBytes = typeof options.stdin === "string" || options.stdin instanceof Uint8Array ? asBuffer(options.stdin) : undefined;
    if (stdinBytes && stdinBytes.byteLength > 64 * 1024)
      throw new PuteredError("Static stdin exceeds 64 KiB.", "PAYLOAD_TOO_LARGE");
    const command = inputContract(runCommandSchema, defined({
      program, args, cwd: options.cwd, env: options.env,
      stdinBase64: stdinBytes?.toString("base64"), stdinOpen: openStdin ? true : undefined, sudo: options.sudo,
    }));
    const input = {
      ...command, ...recoveryOptions(options),
      ...executionCallOptions(options, this.configResources, this.record.settings.resources),
    };
    if (options.detached === true || options.stdout !== undefined || options.stderr !== undefined || openStdin) {
      const handle = await this.startRun(input, options);
      if (options.detached) return handle;
      return commandResult(await pipeCommand(handle, options), options.check ?? true);
    }
    return this.executeCommand("run", input, options);
  }
  private async startRun(input: Record<string, unknown>, options: RunOptions): Promise<CommandHandle> {
    const ticket = await this.transport.request(`/environments/${this.id}/run?async=1`, "POST", commandTicketSchema, input, options.signal);
    const path = registerCommandTicket(this.transport, this.id, ticket, input.requestId as string | undefined);
    const handle = new CommandHandle(this.transport, this.id, ticket.jobId, path, input.program as string, false, 0, input.stdinOpen === true);
    if (options.signal) {
      if (options.signal.aborted) {
        await handle.kill("SIGKILL").catch(() => undefined);
        throw new PuteredError("Command cancelled after submission.", "CANCELLED");
      }
      const abort = () => { void handle.kill("SIGKILL").catch(() => undefined); };
      options.signal.addEventListener("abort", abort, { once: true });
      handle.setAbortCleanup(() => options.signal?.removeEventListener("abort", abort));
    }
    if (options.detached && options.stdin instanceof Readable)
      void pumpCommandInput(handle, options.stdin).catch(error => handle.recordInputFailure(error));
    if (options.detached && (options.stdout || options.stderr)) {
      handle.trackOutputPump(pumpCommandOutput(handle, options.stdout, options.stderr).catch(error => {
        handle.recordOutputFailure(error);
        return handle.kill("SIGKILL").catch(() => undefined);
      }));
    }
    if (options.detached) void handle.wait({ check: false }).catch(() => undefined);
    return handle;
  }
}
