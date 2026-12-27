import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { MAX_BYTES } from "../json.js";
import { PuteredError } from "../errors.js";
import type { Transport } from "./transport.js";

const entry = z.object({ name: z.string(), path: z.string(), type: z.enum(["directory","file"]),
  size: z.int().nonnegative(), modifiedAt: z.iso.datetime(), version: z.string().optional() });
const ok = z.object({ ok: z.literal(true) });
const entries = z.object({ results: z.array(entry) });
const match = z.object({ path: z.string(), line: z.int().positive(), column: z.int().positive(), text: z.string() });
const edited = z.object({ path: z.string(), bytes: z.int().nonnegative(), replacements: z.int().positive(), version: z.string() });
const existsResponseSchema = z.object({ exists: z.boolean() });
const globResponseSchema = z.object({ results: z.array(z.string()) });
const searchResponseSchema = z.object({ results: z.array(match) });
const readManyResponseSchema = z.object({ files: z.array(z.object({ path: z.string(), data: z.base64() })) });
export type FileEntry = z.output<typeof entry>;
export type FileMatch = z.output<typeof match>;
export type FileEdit = { oldText: string; newText: string; replaceAll?: boolean };
export type FileChange = { type: "create" | "modify" | "delete"; path: string };
export type FileContent = string | Uint8Array | AsyncIterable<string | Uint8Array>;
type Options = { signal?: AbortSignal };
type Filter = Options & { exclude?: string | string[]; depth?: number };
type Page = Filter & { path?: string; limit?: number; offset?: number };
type Watch = Filter & { intervalMs?: number; onError?: (error: unknown) => void };

const MAX_BATCH_FILES = 256;

function toBuffer(value: string | Uint8Array): Buffer {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function checkSize(size: number, path: string, operation: string) {
  if (size > MAX_BYTES) throw new PuteredError("File or batch exceeds 4 MiB.", "FILE_TOO_LARGE", { path, operation });
}
function checkPath(path: string) {
  if (typeof path !== "string" || !path || path.length > 4096 || path.includes("\0") ||
    (/[\uD800-\uDFFF]/.test(path) && Buffer.from(path).toString() !== path))
    throw new PuteredError("Expected a non-empty workspace path.", "INVALID_INPUT");
}
function normalizeTreePath(value: string): string {
  const stripped = value.replace(/^\/workspace(?=\/|$)/, "").replace(/^\.\//, "");
  return stripped.split("/").filter(part => part && part !== ".").join("/") || ".";
}
function render(root: string, files: FileEntry[]) {
  const rootPath = normalizeTreePath(root);
  const children = new Map<string, Array<FileEntry & { normalizedPath: string }>>();
  for (const file of files) {
    const normalizedPath = normalizeTreePath(file.path);
    if (normalizedPath === rootPath) continue;
    const slash = normalizedPath.lastIndexOf("/");
    const parent = slash === -1 ? "." : normalizedPath.slice(0, slash);
    const group = children.get(parent) ?? [];
    group.push({ ...file, normalizedPath });
    children.set(parent, group);
  }
  for (const group of children.values()) {
    group.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const lines = [root];
  function visit(path: string, prefix: string) {
    const group = children.get(path) ?? [];
    group.forEach((file, i) => {
      const last = i === group.length - 1;
      lines.push(prefix + (last ? "└── " : "├── ") + file.name);
      if (file.type === "directory") visit(file.normalizedPath, prefix + (last ? "    " : "│   "));
    });
  }
  visit(rootPath, "");
  return lines.join("\n");
}

export class EnvironmentFiles {
  private readonly base: string;
  constructor(private readonly transport: Transport, id: string) { this.base = `/environments/${id}/fs/`; }
  private call<S extends z.ZodType>(op: string, schema: S, input: object, options?: Options) {
    return this.transport.request(this.base + op, "POST", schema, input, options?.signal);
  }
  read(path: string, options?: Options & { format?: "text" }): Promise<string>;
  read(path: string, options: Options & { format: "bytes" }): Promise<Uint8Array>;
  read(path: string, options: Options & { format: "stream" }): Promise<Readable>;
  async read(path: string, { format = "text", signal }: Options & { format?: "text" | "bytes" | "stream" } = {}): Promise<Uint8Array | string | Readable> {
    checkPath(path);
    const response = await this.transport.download(this.base + "read?path=" + encodeURIComponent(path), signal);
    if (!response.body || !response.headers.get("content-type")?.startsWith("application/octet-stream")) {
      await response.body?.cancel();
      throw new PuteredError("Expected a binary file response.", "PROTOCOL_ERROR");
    }
    const body = response.body;
    const rawLength = response.headers.get("content-length");
    if (rawLength !== null) {
      const declared = Number(rawLength);
      if (Number.isFinite(declared) && declared > MAX_BYTES) {
        await body.cancel().catch(() => undefined);
        checkSize(declared, path, "read");
      }
    }
    if (format === "stream") {
      return Readable.from((async function* () {
        let size = 0;
        const reader = body.getReader();
        try {
          for (;;) {
            signal?.throwIfAborted();
            const { value, done } = await reader.read();
            if (done) break;
            checkSize(size += value.byteLength, path, "read");
            yield value;
          }
        } finally { await reader.cancel().catch(() => undefined); }
      })(), { objectMode: false, signal });
    }
    const reader = body.getReader();
    let first: Uint8Array | undefined;
    let parts: Uint8Array[] | undefined;
    let size = 0;
    let finished = false;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) { finished = true; break; }
        checkSize(size += value.byteLength, path, "read");
        if (first === undefined) first = value;
        else (parts ??= [first]).push(value);
      }
    } finally {
      if (!finished) await reader.cancel().catch(() => undefined);
    }
    const result = parts ? Buffer.concat(parts, size) : first ? toBuffer(first) : Buffer.alloc(0);
    return format === "bytes" ? result : result.toString("utf8");
  }
  private async send(op: "write" | "append", path: string, content: FileContent, options: Options) {
    checkPath(path);
    let streamError: PuteredError | undefined;
    let body: Uint8Array | AsyncIterable<Uint8Array>;
    if (typeof content === "string") {
      const bytes = Buffer.from(content, "utf8");
      checkSize(bytes.byteLength, path, op);
      body = bytes;
    } else if (content instanceof Uint8Array) {
      checkSize(content.byteLength, path, op);
      body = content;
    } else if (content && typeof content[Symbol.asyncIterator] === "function") {
      async function* encodeAndBound(source: AsyncIterable<string | Uint8Array>) {
        let size = 0;
        for await (const chunk of source) {
          options.signal?.throwIfAborted();
          let bytes: Uint8Array;
          if (typeof chunk === "string") bytes = Buffer.from(chunk, "utf8");
          else if (chunk instanceof Uint8Array) bytes = chunk;
          else {
            streamError = new PuteredError("Expected text or bytes in file stream.", "INVALID_INPUT", { path, operation: op });
            throw streamError;
          }
          try { checkSize(size += bytes.byteLength, path, op); }
          catch (error) {
            if (error instanceof PuteredError) streamError = error;
            throw error;
          }
          yield bytes;
        }
      }
      body = encodeAndBound(content);
    } else {
      throw new PuteredError("Expected text, bytes or a readable stream.", "INVALID_INPUT");
    }
    try {
      await this.transport.putFile(this.base + op + "?path=" + encodeURIComponent(path), ok, body, options.signal);
    } catch (error) {
      if (streamError) throw streamError;
      throw error;
    }
  }
  write(path: string, content: FileContent, options: Options = {}) { return this.send("write", path, content, options); }
  append(path: string, content: FileContent, options: Options = {}) { return this.send("append", path, content, options); }
  async upload(local: string, path: string, options: Options = {}) {
    checkPath(path);
    const stream = createReadStream(local, { signal: options.signal });
    try { await this.write(path, stream, options); } finally { stream.destroy(); }
  }
  async download(path: string, local: string, options: Options = {}) {
    checkPath(path);
    const tmp = local + "." + randomUUID() + ".part";
    try {
      const stream = await this.read(path, { format: "stream", signal: options.signal });
      await pipeline(stream, createWriteStream(tmp, { flags: "wx", mode: 0o600 }), options);
      await rename(tmp, local);
    } finally { await rm(tmp, { force: true }); }
  }
  async exists(path: string, options?: Options) {
    checkPath(path);
    return (await this.call("exists", existsResponseSchema, { path }, options)).exists;
  }
  async stat(path: string, options?: Options) {
    checkPath(path);
    return this.call("stat", entry, { path }, options);
  }
  async mkdir(path: string, options?: Options) {
    checkPath(path);
    await this.call("mkdir", ok, { path }, options);
  }
  async remove(path: string, options: Options & { recursive?: boolean } = {}) {
    checkPath(path);
    await this.call("remove", ok, { path, recursive: options.recursive ?? false }, options);
  }
  async copy(path: string, to: string, options?: Options) {
    checkPath(path);
    checkPath(to);
    await this.call("copy", ok, { path, to }, options);
  }
  async move(path: string, to: string, options?: Options) {
    checkPath(path);
    checkPath(to);
    await this.call("move", ok, { path, to }, options);
  }
  async list(path = ".", options?: Options) {
    checkPath(path);
    return (await this.call("list", entries, { path }, options)).results;
  }
  tree(path?: string, options?: Filter & { format?: "entries" }): Promise<FileEntry[]>;
  tree(path: string, options: Filter & { format: "text" }): Promise<string>;
  async tree(path = ".", { format, signal, ...filters }: Filter & { format?: "text" | "entries" } = {}) {
    checkPath(path);
    const { results } = await this.call("tree", entries, { path, ...filters }, { signal });
    return format === "text" ? render(path, results) : results;
  }
  async writeMany(values: Readonly<Record<string, string | Uint8Array>>, options?: Options) {
    const items = Object.entries(values);
    if (items.length > MAX_BATCH_FILES)
      throw new PuteredError(`Batch exceeds ${MAX_BATCH_FILES} files.`, "INVALID_INPUT", { operation: "writeMany" });
    let size = 0;
    const files = items.map(([path, value]) => {
      checkPath(path);
      if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new PuteredError("Expected text or bytes.", "INVALID_INPUT");
      const bytes = toBuffer(value);
      checkSize(size += bytes.byteLength, path, "writeMany");
      return { path, data: bytes.toString("base64") };
    });
    await this.call("writeMany", ok, { files }, options);
  }
  readMany(paths: readonly string[], options?: Options & { format?: "text" }): Promise<Record<string,string>>;
  readMany(paths: readonly string[], options: Options & { format: "bytes" }): Promise<Record<string,Uint8Array>>;
  async readMany(paths: readonly string[], options: Options & { format?: "text" | "bytes" } = {}): Promise<Record<string, string | Uint8Array>> {
    const keys = [...paths];
    if (keys.length > MAX_BATCH_FILES)
      throw new PuteredError(`Batch exceeds ${MAX_BATCH_FILES} files.`, "INVALID_INPUT", { operation: "readMany" });
    const seen = new Set<string>();
    for (const path of keys) {
      checkPath(path);
      if (seen.has(path))
        throw new PuteredError(`Duplicate path in readMany: ${path}.`, "INVALID_INPUT", { path, operation: "readMany" });
      seen.add(path);
    }
    const { files } = await this.call("readMany", readManyResponseSchema, { paths: keys }, options);
    if (files.length !== keys.length) throw new PuteredError("File response count mismatch.", "PROTOCOL_ERROR");
    return Object.fromEntries(files.map(({ path, data }, i) => {
      if (path !== keys[i]) throw new PuteredError("File response path mismatch.", "PROTOCOL_ERROR");
      const bytes = Buffer.from(data, "base64");
      return [path, options.format === "bytes" ? bytes : bytes.toString()];
    }));
  }
  async edit(path: string, edits: FileEdit | readonly FileEdit[], { signal, ...options }: Options & { version?: string } = {}) {
    checkPath(path);
    return this.call("edit", edited, { path, edits: Array.isArray(edits) ? edits : [edits], ...options }, { signal });
  }
  async glob(pattern: string, { signal, path = ".", ...options }: Page = {}) {
    checkPath(path);
    return (await this.call("glob", globResponseSchema, { path, pattern, ...options }, { signal })).results;
  }
  async search(query: string, { signal, path = ".", ...options }: Page & { include?: string; regex?: boolean; caseSensitive?: boolean } = {}) {
    checkPath(path);
    return (await this.call("search", searchResponseSchema, { path, query, ...options }, { signal })).results;
  }
  /** Poll coherent directory snapshots. Intermediate changes between samples can coalesce. */
  async watch(path: string, callback: (event: FileChange) => void | Promise<void>, options: Watch = {}) {
    checkPath(path);
    const { signal, intervalMs = 1000, onError, ...filters } = options;
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 3600000)
      throw new PuteredError("intervalMs must be 100–3600000.", "INVALID_INPUT");
    const controller = new AbortController();
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const snapshot = async () => new Map((await this.tree(path, { ...filters, signal: stop }))
      .map(item => [item.path, [item.type, item.size, item.modifiedAt, item.version ?? ""].join("/")]));
    let previous = await snapshot();
    const loop = (async () => {
      while (!stop.aborted) {
        try {
          await delay(intervalMs, undefined, { signal: stop });
          const next = await snapshot();
          for (const [entryPath, stamp] of next) {
            if (stop.aborted) return;
            if (previous.get(entryPath) !== stamp) await callback({ path: entryPath, type: previous.has(entryPath) ? "modify" : "create" });
          }
          for (const entryPath of previous.keys()) {
            if (stop.aborted) return;
            if (!next.has(entryPath)) await callback({ path: entryPath, type: "delete" });
          }
          previous = next;
        } catch (error) {
          if (stop.aborted) return;
          if (error instanceof PuteredError && error.code === "CONFLICT") continue;
          throw error;
        }
      }
    })();
    const done = onError ? loop.catch(error => { onError(error); }) : loop;
    return { close: () => controller.abort(), done };
  }
}
