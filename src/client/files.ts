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
export type FileEntry = z.output<typeof entry>;
export type FileMatch = z.output<typeof match>;
export type FileEdit = { oldText: string; newText: string; replaceAll?: boolean };
export type FileChange = { type: "create" | "modify" | "delete"; path: string };
export type FileContent = string | Uint8Array | AsyncIterable<string | Uint8Array>;
type Options = { signal?: AbortSignal };
type Filter = Options & { exclude?: string | string[]; depth?: number };
type Page = Filter & { path?: string; limit?: number; offset?: number };
type Watch = Filter & { intervalMs?: number; onError?: (error: unknown) => void };

function checkSize(size: number, path: string, operation: string) {
  if (size > MAX_BYTES) throw new PuteredError("File or batch exceeds 4 MiB.", "FILE_TOO_LARGE", { path, operation });
}
function checkPath(path: string) {
  if (typeof path !== "string" || !path || path.length > 4096 || Buffer.from(path).toString() !== path)
    throw new PuteredError("Expected a non-empty workspace path.", "INVALID_INPUT");
}
function render(root: string, files: FileEntry[]) {
  const children = new Map<string, FileEntry[]>();
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const parent = slash === -1 ? "." : file.path.slice(0, slash);
    const group = children.get(parent) ?? [];
    group.push(file);
    children.set(parent, group);
  }
  const lines = [root];
  function visit(path: string, prefix: string) {
    const group = children.get(path) ?? [];
    group.forEach((file, i) => {
      const last = i === group.length - 1;
      lines.push(prefix + (last ? "└── " : "├── ") + file.name);
      if (file.type === "directory") visit(file.path, prefix + (last ? "    " : "│   "));
    });
  }
  visit(root.replace(/^\/workspace(\/|$)/, "").split("/").filter(p => p && p !== ".").join("/") || ".", "");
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
    async function* chunks() {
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
    }
    if (format === "stream") return Readable.from(chunks(), { objectMode: false, signal });
    const parts = [];
    for await (const chunk of chunks()) parts.push(chunk);
    const result = Buffer.concat(parts);
    return format === "bytes" ? result : result.toString("utf8");
  }
  private async send(op: "write" | "append", path: string, content: FileContent, options: Options) {
    checkPath(path);
    const data = typeof content === "string" ? Buffer.from(content) : content;
    if (data instanceof Uint8Array) checkSize(data.length, path, op);
    else if (!data || typeof data[Symbol.asyncIterator] !== "function")
      throw new PuteredError("Expected text, bytes or a readable stream.", "INVALID_INPUT");
    await this.transport.putFile(this.base + op + "?path=" + encodeURIComponent(path), ok, data, options.signal);
  }
  write(path: string, content: FileContent, options: Options = {}) { return this.send("write", path, content, options); }
  append(path: string, content: FileContent, options: Options = {}) { return this.send("append", path, content, options); }
  async upload(local: string, path: string, options: Options = {}) {
    const stream = createReadStream(local, { signal: options.signal });
    try { await this.write(path, stream, options); } finally { stream.destroy(); }
  }
  async download(path: string, local: string, options: Options = {}) {
    const tmp = local + "." + randomUUID() + ".part";
    try {
      const stream = await this.read(path, { format: "stream", signal: options.signal });
      await pipeline(stream, createWriteStream(tmp, { flags: "wx", mode: 0o600 }), options);
      await rename(tmp, local);
    } finally { await rm(tmp, { force: true }); }
  }
  async exists(path: string, options?: Options) { return (await this.call("exists", z.object({ exists: z.boolean() }), { path }, options)).exists; }
  stat(path: string, options?: Options) { return this.call("stat", entry, { path }, options); }
  async mkdir(path: string, options?: Options) { await this.call("mkdir", ok, { path }, options); }
  async remove(path: string, options: Options & { recursive?: boolean } = {}) {
    await this.call("remove", ok, { path, recursive: options.recursive ?? false }, options);
  }
  async copy(path: string, to: string, options?: Options) { await this.call("copy", ok, { path, to }, options); }
  async move(path: string, to: string, options?: Options) { await this.call("move", ok, { path, to }, options); }
  async list(path = ".", options?: Options) { return (await this.call("list", entries, { path }, options)).results; }
  tree(path?: string, options?: Filter & { format?: "entries" }): Promise<FileEntry[]>;
  tree(path: string, options: Filter & { format: "text" }): Promise<string>;
  async tree(path = ".", { format, signal, ...filters }: Filter & { format?: "text" | "entries" } = {}) {
    const { results } = await this.call("tree", entries, { path, ...filters }, { signal });
    return format === "text" ? render(path, results) : results;
  }
  async writeMany(values: Readonly<Record<string, string | Uint8Array>>, options?: Options) {
    let size = 0;
    const files = Object.entries(values).map(([path, value]) => {
      if (typeof value !== "string" && !(value instanceof Uint8Array)) throw new PuteredError("Expected text or bytes.", "INVALID_INPUT");
      const bytes = Buffer.from(value);
      checkSize(size += bytes.length, path, "writeMany");
      return { path, data: bytes.toString("base64") };
    });
    await this.call("writeMany", ok, { files }, options);
  }
  readMany(paths: readonly string[], options?: Options & { format?: "text" }): Promise<Record<string,string>>;
  readMany(paths: readonly string[], options: Options & { format: "bytes" }): Promise<Record<string,Uint8Array>>;
  async readMany(paths: readonly string[], options: Options & { format?: "text" | "bytes" } = {}): Promise<Record<string, string | Uint8Array>> {
    const keys = [...paths];
    const schema = z.object({ files: z.array(z.object({ path: z.string(), data: z.base64() })).length(keys.length) });
    const { files } = await this.call("readMany", schema, { paths: keys }, options);
    return Object.fromEntries(files.map(({ path, data }, i) => {
      if (path !== keys[i]) throw new PuteredError("File response path mismatch.", "PROTOCOL_ERROR");
      const bytes = Buffer.from(data, "base64");
      return [path, options.format === "bytes" ? bytes : bytes.toString()];
    }));
  }
  edit(path: string, edits: FileEdit | readonly FileEdit[], { signal, ...options }: Options & { version?: string } = {}) {
    return this.call("edit", edited, { path, edits: Array.isArray(edits) ? edits : [edits], ...options }, { signal });
  }
  async glob(pattern: string, { signal, path = ".", ...options }: Page = {}) {
    return (await this.call("glob", z.object({ results: z.array(z.string()) }), { path, pattern, ...options }, { signal })).results;
  }
  async search(query: string, { signal, path = ".", ...options }: Page & { include?: string; regex?: boolean; caseSensitive?: boolean } = {}) {
    return (await this.call("search", z.object({ results: z.array(match) }), { path, query, ...options }, { signal })).results;
  }
  /** Poll coherent directory snapshots. Intermediate changes between samples can coalesce. */
  async watch(path: string, callback: (event: FileChange) => void | Promise<void>, options: Watch = {}) {
    const { signal, intervalMs = 1000, onError, ...filters } = options;
    if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 3600000)
      throw new PuteredError("intervalMs must be 100–3600000.", "INVALID_INPUT");
    const controller = new AbortController();
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const snapshot = async () => new Map((await this.tree(path, { ...filters, signal: stop }))
      .map(item => [item.path, [item.type, item.size, item.modifiedAt].join("/")]));
    let previous = await snapshot();
    const done = (async () => {
      while (!stop.aborted) {
        try {
          await delay(intervalMs, undefined, { signal: stop });
          const next = await snapshot();
          for (const [path, stamp] of next) {
            if (stop.aborted) return;
            if (previous.get(path) !== stamp) await callback({ path, type: previous.has(path) ? "modify" : "create" });
          }
          for (const path of previous.keys()) {
            if (stop.aborted) return;
            if (!next.has(path)) await callback({ path, type: "delete" });
          }
          previous = next;
        } catch (error) {
          if (stop.aborted) return;
          if (error instanceof PuteredError && error.code === "CONFLICT") continue;
          throw error;
        }
      }
    })();
    void done.catch(error => onError?.(error));
    return { close: () => controller.abort(), done };
  }
}
