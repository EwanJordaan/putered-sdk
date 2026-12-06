import { isIP } from "node:net";
import { z } from "zod";
export const DEFAULT_INTERNET_BYTES = 256 * 1024 * 1024;

export const validHost = (host: string) =>
  host.length <= 253 && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));

/** Rules identify connection destinations, never encrypted URL paths. */
function validNetworkRule(value: string): boolean {
  if (!value || value !== value.trim() || value.length > 512 || /[\\\s?#@]/.test(value)) return false;
  if (value.includes("://")) {
    if (!/^https?:\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[0-9]+)?\/?$/i.test(value)) return false;
    try {
      const url = new URL(value);
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash)
        return false;
      const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
      return !!(isIP(host) || validHost(host));
    } catch { return false; }
  }
  const [address, prefix, extra] = value.split("/");
  const family = isIP(address);
  if (family) {
    if (prefix === undefined) return true;
    return extra === undefined && /^(0|[1-9][0-9]*)$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
  }
  const host = (value.startsWith("*.") ? value.slice(2) : value).toLowerCase().replace(/\.$/, "");
  if (prefix !== undefined || !validHost(host)) return false;
  try { return !isIP(new URL(`http://${host}`).hostname); } catch { return false; }
}
const networkRuleSchema = z.string().max(512).refine(validNetworkRule,
  "Use a hostname, *.hostname, IP, CIDR or HTTP(S) origin without a path.");
const networkRulesSchema = z.strictObject({
  allow: z.array(networkRuleSchema).max(128).optional(),
  deny: z.array(networkRuleSchema).max(128).optional(),
});
export const internetPolicySchema = z.strictObject({
  mode: z.literal("internet"),
  maxBytesPerExecution: z.number().int().min(1).max(1024 * 1024 * 1024).optional(),
  ...networkRulesSchema.shape,
  vm: networkRulesSchema.optional(),
  v8: networkRulesSchema.optional(),
});
export type InternetPolicy = z.infer<typeof internetPolicySchema>;
export type NetworkRuntime = "vm" | "v8";

/** Conservative SDK restriction check: allow subsets, deny supersets. Rules use
 * their exact configured spelling; no speculative wildcard/CIDR containment. */
export function preservesNetworkRules(parent: InternetPolicy, child: InternetPolicy) {
  return [undefined, "vm", "v8"].every(runtime => {
    const before = runtime ? parent[runtime as NetworkRuntime] : parent;
    const after = runtime ? child[runtime as NetworkRuntime] : child;
    return !before || ((before.allow === undefined || (after?.allow !== undefined && after.allow.every(rule => before.allow!.includes(rule)))) &&
      (before.deny ?? []).every(rule => after?.deny?.includes(rule)));
  });
}
