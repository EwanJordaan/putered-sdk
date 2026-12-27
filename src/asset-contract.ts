import { z } from "zod";
import { PuteredError } from "./errors.js";

export const assetIdSchema = z.string().regex(/^asset_[a-f0-9]{64}$/);
export const assetPlatformSchema = z.enum(["linux-x64", "linux-arm64"]);
export function safeAssetPath(path: string): boolean {
  return path.length > 0 && path.length <= 512 && !/[\\\x00-\x1f\x7f]/.test(path) &&
    !path.startsWith("/") && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}
export const assetPathSchema = z.string().refine(safeAssetPath, "Expected a relative asset path without traversal.");
export const entrypointsSchema = z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)
  .refine(name => !["constructor", "prototype", "__proto__"].includes(name)), assetPathSchema)
  .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 64);
export const assetReferenceSchema = z.strictObject({
  id: assetIdSchema, platform: assetPlatformSchema, entrypoints: entrypointsSchema,
});
export type AssetPlatform = z.infer<typeof assetPlatformSchema>;
export interface AssetReference<K extends string = string> {
  readonly id: string;
  readonly platform: AssetPlatform;
  readonly entrypoints: Readonly<Record<K, string>>;
}

/** A reference to uploaded bytes; schemas and handlers remain in local source. */
export function defineAsset<const K extends string>(reference: AssetReference<K>): AssetReference<K> {
  try {
    const value = assetReferenceSchema.parse(reference);
    return Object.freeze({ ...value, entrypoints: Object.freeze(value.entrypoints) }) as AssetReference<K>;
  } catch (error) { throw new PuteredError("Invalid stored asset reference.", "PACKAGE_INVALID", { cause: error }); }
}
export interface AssetExecOptions {
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string | Uint8Array;
}
export interface AssetExecResult { stdout: string; stderr: string; stdoutBase64: string; exitCode: number }
export type AssetExecutor = <const K extends string>(asset: AssetReference<K>, entrypoint: NoInfer<K>,
  args?: readonly string[], options?: AssetExecOptions) => Promise<AssetExecResult>;
