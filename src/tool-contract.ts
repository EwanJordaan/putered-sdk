import { z } from "zod";
import { createHash } from "node:crypto";
import { canonical, validName } from "./tool-definition.js";
import { assetReferenceSchema } from "./asset-contract.js";

const name = z.string().refine(validName);
const schema = z.record(z.string(), z.unknown());

export const manifestSchema = z.strictObject({
  name,
  version: z.string().min(1).max(64),
  execution: z.strictObject({ backend: z.enum(["v8", "native"]) }),
  assets: z.record(name, assetReferenceSchema).refine(assets => Object.keys(assets).length > 0 && Object.keys(assets).length <= 16).optional(),
  tools: z.record(name, z.strictObject({
    description: z.string().max(1024).optional(),
    inputSchema: schema,
    outputSchema: schema,
  })).refine(tools => Object.keys(tools).length > 0 && Object.keys(tools).length <= 32),
}).refine(value => !value.assets || value.execution.backend === "native", "Binary assets require native execution.");

export const artifactSchema = z.strictObject({
  format: z.literal(1),
  target: z.literal("node22"),
  manifest: manifestSchema,
  code: z.string().min(1).max(2 * 1024 * 1024),
});

export type ToolArtifact = z.infer<typeof artifactSchema>;

export function artifactId(artifact: ToolArtifact): string {
  return `tool_${createHash("sha256").update(canonical(artifact)).digest("hex")}`;
}
