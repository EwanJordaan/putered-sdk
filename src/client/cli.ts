#!/usr/bin/env node
import { PuteredError } from "../errors.js";

async function main() {
  const [group, action, source, output, ...extra] = process.argv.slice(2);
  if (!group || group === "--help" || group === "help") {
    console.log("Usage: putered plugin build <plugin.ts> <plugin.mjs>");
    return;
  }
  if (group !== "plugin" || action !== "build" || !source || !output || extra.length > 0)
    throw new Error("Usage: putered plugin build <plugin.ts> <plugin.mjs>");
  const { buildPlugin } = await import("../tool-package.js");
  console.log(await buildPlugin(source, output));
}

main().catch(error => {
  console.error(error instanceof PuteredError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "Command failed.");
  process.exitCode = error instanceof PuteredError && error.code === "CANCELLED" ? 130 : 1;
});
