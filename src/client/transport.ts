import { createRequire } from "node:module";
import { z } from "zod";
import { MAX_BYTES, encodeJson } from "../json.js";
import { ERROR_CODES, PuteredError, codeForStatus, type ErrorCode } from "../errors.js";
const { version: sdkVersion } = createRequire(import.meta.url)("../../package.json") as { version: string };

const HOSTED_COMPUTE_BASE_URL = "https://putered.com/api/compute";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const unknownSchema = z.unknown();

export class Transport {
  private readonly commandPaths = new Map<string, string>();
  get accountApi() { return this.#apiKey.startsWith('pk_live_'); }
  readonly #apiKey: string;
  constructor(apiKey: string, private readonly fetcher: typeof fetch) { this.#apiKey = apiKey; }
  rememberCommandPath(environmentId: string, commandId: string, path: string): void {
    const key = `${environmentId}:${commandId}`;
    this.commandPaths.delete(key);
    this.commandPaths.set(key, path);
    if (this.commandPaths.size > 256) this.commandPaths.delete(this.commandPaths.keys().next().value!);
  }
  commandPath(environmentId: string, commandId: string): string {
    const known = this.commandPaths.get(`${environmentId}:${commandId}`);
    if (known) return known;
    return `/execution-jobs/${commandId}`;
  }
  async request<S extends z.ZodType>(path: string, method: string, schema: S,
    input?: unknown, signal?: AbortSignal, bytes?: Uint8Array): Promise<z.output<S>> {
    const body = bytes
      ? (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
          ? bytes.buffer : bytes.slice().buffer)
      : input === undefined ? undefined : encodeJson(input);
    return this.parse(await this.send(path, {
      method, signal,
      headers: { "Content-Type": bytes ? "application/octet-stream" : "application/json" },
      ...(body === undefined ? {} : { body }),
    }), schema, signal);
  }
  async submitCommand<S extends z.ZodType>(environmentId: string, endpoint: "exec" | "run", schema: S,
    input: { requestId?: string }, signal?: AbortSignal): Promise<z.output<S>> {
    try {
      return await this.request(`/environments/${environmentId}/${endpoint}?async=1`, "POST", schema, input, signal);
    } catch (error) {
      if (error instanceof PuteredError && input.requestId)
        throw new PuteredError(error.message, error.code, { status: error.status, cause: error,
          requestId: input.requestId, environmentId });
      throw error;
    }
  }
  async upload<S extends z.ZodType>(path: string, schema: S, body: AsyncIterable<Uint8Array>,
    contentType: string, contentLength: number, signal?: AbortSignal): Promise<z.output<S>> {
    return this.parse(await this.send(path, {
      method: "POST", signal, headers: { "Content-Type": contentType, "Content-Length": String(contentLength) },
      body: body as unknown as BodyInit, duplex: "half",
    } as RequestInit), schema, signal);
  }
  async putFile<S extends z.ZodType>(path: string, schema: S, data: Uint8Array | AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    return this.parse(await this.send(path, {
      method: "PUT", signal, headers: { "Content-Type": "application/octet-stream" },
      body: data as BodyInit, duplex: "half",
    } as RequestInit), schema, signal);
  }
  async download(path: string, signal?: AbortSignal): Promise<Response> {
    const response = await this.send(path, { method: "GET", signal });
    if (!response.ok) await this.parse(response, unknownSchema, signal);
    return response;
  }
  private async send(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try { response = await this.fetcher(`${HOSTED_COMPUTE_BASE_URL}/v1${path}`, {
      ...init, redirect: "manual",
      headers: { ...init.headers, "X-Putered-SDK-Version": sdkVersion, Authorization: `Bearer ${this.#apiKey}` },
    }); } catch (error) {
      throw new PuteredError(init.signal?.aborted ? "Request cancelled; execution may have partial side effects." : "Could not reach Putered; do not retry execution blindly.",
        init.signal?.aborted ? "CANCELLED" : "NETWORK_ERROR", { cause: error });
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new PuteredError("Putered redirected the request; it was not followed or retried.", "NETWORK_ERROR", { status: response.status });
    }
    return response;
  }
  private async parse<S extends z.ZodType>(response: Response, schema: S, signal?: AbortSignal): Promise<z.output<S>> {
    const reader = response.body?.getReader();
    if (!reader) throw new PuteredError(`Empty Putered response (HTTP ${response.status}).`, response.ok ? "PROTOCOL_ERROR" : codeForStatus(response.status),
      response.ok ? {} : { status: response.status });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        // A valid byte can require six JSON escape bytes plus base64/text copies.
        if (size > MAX_BYTES * 8) throw new PuteredError("Putered response exceeds limit.", "PAYLOAD_TOO_LARGE");
        chunks.push(next.value);
      }
    } catch (error) {
      if (error instanceof PuteredError) throw error;
      throw new PuteredError(signal?.aborted ? "Request cancelled." : "Could not read the Putered response.",
        signal?.aborted ? "CANCELLED" : "NETWORK_ERROR", { cause: error });
    } finally { await reader.cancel().catch(() => undefined); }
    let value: unknown;
    const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    try { value = JSON.parse(UTF8_DECODER.decode(payload)); }
    catch (error) { throw new PuteredError(`Invalid JSON response from Putered (HTTP ${response.status}); execution was not retried.`,
      response.ok ? "PROTOCOL_ERROR" : codeForStatus(response.status), { cause: error, ...(response.ok ? {} : { status: response.status }) }); }
    if (!response.ok) throw parseWireError(value, "Putered request failed.", response.status);
    try { return await schema.parseAsync(value); }
    catch (error) { throw new PuteredError("Putered response does not match its contract.", "PROTOCOL_ERROR", { cause: error }); }
  }
}

const wireErrorSchema = z.object({ path: z.string().optional(), operation: z.string().optional(), error: z.string(), code: z.string().optional() });
const errorCodeSchema = z.enum(ERROR_CODES);

export function parseWireError(value: unknown, fallbackMessage: string, status?: number, fallbackCode?: ErrorCode): PuteredError {
  const parsed = wireErrorSchema.safeParse(value);
  const parsedCode = parsed.success && parsed.data.code ? errorCodeSchema.safeParse(parsed.data.code) : undefined;
  const code = parsedCode?.success ? parsedCode.data
    : status === undefined ? (fallbackCode ?? "EXECUTION_FAILED") : codeForStatus(status);
  return new PuteredError(parsed.success ? parsed.data.error : fallbackMessage, code,
    { status, path: parsed.data?.path, operation: parsed.data?.operation });
}

