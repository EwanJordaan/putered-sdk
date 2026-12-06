import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PuteredError } from "../errors.js";
import { BASE64_RE, uuidSchema } from "../tool-contract.js";
import { allocationUsageSchema, asBuffer, defined, inputContract } from "./input-contract.js";
import type { Transport } from "./transport.js";

const columnsSchema = z.number().int().min(20).max(300);
const rowsSchema = z.number().int().min(5).max(120);
const cursorSchema = z.number().int().nonnegative();
const resizeSchema = z.object({ columns: columnsSchema, rows: rowsSchema });
const startTerminalSchema = z.object({ id: uuidSchema, columns: columnsSchema.optional(), rows: rowsSchema.optional() });
const nextSequenceSchema = z.object({ nextSequence: z.number().int().positive() });
const stateSchema = z.object({
  id: uuidSchema,
  environmentId: z.string(),
  state: z.enum(["starting", "running", "stopping", "saving", "closed", "failed", "unknown"]),
  nextSequence: cursorSchema,
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  exitCode: z.number().int().optional(),
  error: z.string().optional(),
  output: z.string().regex(BASE64_RE).max(90000).optional(),
  cursor: cursorSchema.optional(),
  reset: z.boolean().optional(),
  allocationUsage: allocationUsageSchema.optional(),
});
export type TerminalState = z.infer<typeof stateSchema>;

export class TerminalSession {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly transport: Transport, readonly id: string, readonly environmentId: string, private sequence = 0) {}
  private checked(state: TerminalState) {
    if (state.id !== this.id || state.environmentId !== this.environmentId)
      throw new PuteredError("Terminal identity mismatch.", "PROTOCOL_ERROR");
    this.sequence = Math.max(this.sequence, state.nextSequence);
    return state;
  }
  async read(options: { cursor?: number; signal?: AbortSignal } = {}) {
    const cursor = inputContract(cursorSchema, options.cursor ?? 0);
    const state = this.checked(await this.transport.request(
      `/terminals/${this.id}?cursor=${cursor}`, "GET", stateSchema, undefined, options.signal,
    ));
    if (state.cursor !== undefined && state.cursor < cursor)
      throw new PuteredError("Terminal cursor moved backwards.", "PROTOCOL_ERROR");
    return { ...state, outputBytes: Buffer.from(state.output ?? "", "base64") };
  }
  private input(value: object, signal?: AbortSignal) {
    const next = this.pending.then(async () => {
      const sequence = this.sequence;
      const result = await this.transport.request(`/terminals/${this.id}/input`, "POST", nextSequenceSchema, { sequence, ...value }, signal);
      if (result.nextSequence < sequence + 1) throw new PuteredError("Putered response does not match its contract.", "PROTOCOL_ERROR");
      this.sequence = result.nextSequence;
      return result;
    });
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }
  write(input: string | Uint8Array, options: { signal?: AbortSignal } = {}) {
    const bytes = asBuffer(input);
    if (bytes.length > 24576) throw new PuteredError("Terminal input exceeds 24 KiB.", "PAYLOAD_TOO_LARGE");
    return this.input({ input: bytes.toString("base64") }, options.signal);
  }
  resize(columns: number, rows: number, options: { signal?: AbortSignal } = {}) {
    return this.input(inputContract(resizeSchema, { columns, rows }), options.signal);
  }
  async stop(options: { signal?: AbortSignal } = {}) {
    return this.checked(await this.transport.request(`/terminals/${this.id}`, "DELETE", stateSchema, undefined, options.signal));
  }
}

export class EnvironmentTerminals {
  constructor(private readonly transport: Transport, private readonly environmentId: string) {}
  async start(options: { id?: string; columns?: number; rows?: number; signal?: AbortSignal } = {}) {
    const request = inputContract(startTerminalSchema, { id: options.id ?? randomUUID(), ...defined({ columns: options.columns, rows: options.rows }) });
    const result = await this.transport.request(`/environments/${this.environmentId}/terminals`, "POST", stateSchema, request, options.signal);
    if (result.id !== request.id || result.environmentId !== this.environmentId)
      throw new PuteredError("Terminal identity mismatch.", "PROTOCOL_ERROR");
    return new TerminalSession(this.transport, result.id, this.environmentId, result.nextSequence);
  }
  async connect(id: string, options: { signal?: AbortSignal } = {}) {
    inputContract(uuidSchema, id);
    const terminal = new TerminalSession(this.transport, id, this.environmentId);
    await terminal.read(options);
    return terminal;
  }
}
