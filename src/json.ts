import { PuteredError } from "./errors.js";

/** Hard ceiling for bounded wire payloads and stdout/stderr responses. */
export const MAX_BYTES = 4 * 1024 * 1024;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const JSON_MAX_BYTES = 8 * 1024 * 1024;
const JSON_MAX_DEPTH = 64;
export interface JsonLimits { maxBytes?: number; maxDepth?: number; maxNodes?: number }

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CLEAN_ASCII = /^[\x20-\x21\x23-\x5b\x5d-\x7f]*$/;

/** Validate and clone JSON before serialization, bounded by exact UTF-8 wire size. */
export function jsonValue(value: unknown, limits: JsonLimits = {}): Json {
  const maxBytes = limits.maxBytes ?? JSON_MAX_BYTES;
  const maxDepth = limits.maxDepth ?? JSON_MAX_DEPTH;
  const maxNodes = limits.maxNodes ?? 1_000_000;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || !Number.isInteger(maxDepth) || maxDepth <= 0 || !Number.isInteger(maxNodes) || maxNodes <= 0)
    throw new PuteredError("Invalid JSON limits.", "INVALID_INPUT");
  const ancestors = new WeakSet<object>();
  let bytes = 0, nodes = 0;
  const add = (amount: number) => {
    bytes += amount;
    if (bytes > maxBytes) throw new PuteredError(`JSON payload exceeds ${maxBytes} bytes.`, "PAYLOAD_TOO_LARGE");
  };
  const stringBytes = (text: string) => {
    const len = text.length;
    if (len + 2 > maxBytes - bytes) throw new PuteredError(`JSON payload exceeds ${maxBytes} bytes.`, "PAYLOAD_TOO_LARGE");
    if (CLEAN_ASCII.test(text)) { add(len + 2); return; }
    let count = 2;
    for (let i = 0; i < len; i++) {
      const u = text.charCodeAt(i);
      if (u >= 32 && u < 128 && u !== 34 && u !== 92) count++;
      else if (u === 34 || u === 92 || (u >= 8 && u <= 13 && u !== 11)) count += 2;
      else if (u < 32) count += 6;
      else if (u < 2048) count += 2;
      else if (u >= 0xd800 && u <= 0xdbff && i + 1 < len && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { count += 4; i++; }
      else if (u >= 0xd800 && u <= 0xdfff) count += 6;
      else count += 3;
      if (bytes + count > maxBytes) throw new PuteredError(`JSON payload exceeds ${maxBytes} bytes.`, "PAYLOAD_TOO_LARGE");
    }
    bytes += count;
  };
  const visit = (entry: unknown, depth: number): Json => {
    if (++nodes > maxNodes || depth > maxDepth)
      throw new PuteredError("JSON payload is too deeply nested or complex.", "PAYLOAD_TOO_LARGE");
    if (entry === null || typeof entry === "boolean") { add(entry === false ? 5 : 4); return entry; }
    if (typeof entry === "string") { stringBytes(entry); return entry; }
    if (typeof entry === "number" && Number.isFinite(entry)) { add(String(entry).length); return entry; }
    if (typeof entry !== "object" || !entry)
      throw new PuteredError("Tool data must be finite JSON values.", "INVALID_INPUT");
    const isArray = Array.isArray(entry);
    if (!isArray) {
      const proto = Object.getPrototypeOf(entry);
      if (proto !== Object.prototype && proto !== null)
        throw new PuteredError("Tool data must be finite JSON values.", "INVALID_INPUT");
    }
    if (ancestors.has(entry)) throw new PuteredError("JSON payload contains a cycle.", "INVALID_INPUT");
    ancestors.add(entry);
    try {
      add(2);
      if (isArray) {
        const result: Json[] = [];
        for (let i = 0; i < entry.length; i++) {
          if (i) add(1);
          const property = Object.getOwnPropertyDescriptor(entry, i);
          if (!property || !Object.hasOwn(property, "value"))
            throw new PuteredError("JSON arrays cannot be sparse or contain accessors.", "INVALID_INPUT");
          result.push(visit(property.value, depth + 1));
        }
        return result;
      }
      const result: Record<string, Json> = {};
      const keys = Object.keys(entry);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (UNSAFE_KEYS.has(key)) throw new PuteredError("Unsafe JSON object key.", "INVALID_INPUT");
        const property = Object.getOwnPropertyDescriptor(entry, key)!;
        if (!Object.hasOwn(property, "value")) throw new PuteredError("JSON properties cannot be accessors.", "INVALID_INPUT");
        if (i) add(1);
        stringBytes(key); add(1);
        result[key] = visit(property.value, depth + 1);
      }
      return result;
    } finally { ancestors.delete(entry); }
  };
  return visit(value, 0);
}

export function encodeJson(value: unknown, limits: JsonLimits = {}): string {
  return JSON.stringify(jsonValue(value, limits));
}

function encodeCanonical(entry: Json): string {
  if (Array.isArray(entry)) return `[${entry.map(encodeCanonical).join(",")}]`;
  if (entry !== null && typeof entry === "object")
    return `{${Object.keys(entry).sort().map(key => `${JSON.stringify(key)}:${encodeCanonical(entry[key])}`).join(",")}}`;
  return JSON.stringify(entry);
}

export function canonical(value: unknown, limits: JsonLimits = {}): string {
  return encodeCanonical(jsonValue(value, limits));
}
