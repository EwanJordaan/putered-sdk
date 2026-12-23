import { z } from "zod";
import { MAX_BYTES } from "../json.js";

const count = z.number().int().nonnegative();
const duration = z.number().nonnegative();

export const executionMetricsSchema = z.object({
  tier: z.string().transform(value => value === "celld" ? "isolate" : value),
  computeMode: z.string(),
  preset: z.string().optional(),
  reservedVcpu: z.number().nonnegative(),
  reservedMemoryMiB: z.number().nonnegative(),
  strictReserve: z.boolean(),
  host: z.string(),
  workerId: z.string(),
  queueWaitMs: duration,
  planReason: z.string().optional(),
});

export const execResultSchema = z.object({
  stdout: z.string().max(MAX_BYTES),
  stdoutBase64: z.string().max(Math.ceil(MAX_BYTES / 3) * 4),
  stderr: z.string().max(MAX_BYTES),
  exitCode: z.number().int(),
  durationMs: duration,
  hostDurationMs: duration,
  memoryLimitExceeded: z.boolean().optional(),
  epoch: count.optional(),
  durableSeq: count.optional(),
  isolateId: z.union([count, z.string()]).optional(),
  execution: executionMetricsSchema.optional(),
}).superRefine((value, ctx) => {
  const bytes = Buffer.from(value.stdoutBase64, "base64");
  if (bytes.length > MAX_BYTES || bytes.toString("base64") !== value.stdoutBase64 || bytes.toString("utf8") !== value.stdout)
    ctx.addIssue({ code: "custom", message: "Execution stdout does not match its base64 bytes." });
});
