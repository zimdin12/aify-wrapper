#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { declaredApprovalNames, managedApprovalSettings, supportsApprovalDefault } from "../lib/codex-managed-approval.mjs";
import { parseRegistry } from "../lib/registry.mjs";

const file = process.env.AIFY_SERVICE_REGISTRY || path.join(homedir(), ".aify", "services.json");
const warn = (text) => process.stderr.write(`[codex-aify] ${text}\n`);
let text = "";
try { text = fs.readFileSync(file, "utf8"); }
catch (error) {
  if (error.code !== "ENOENT" || process.env.AIFY_SERVICE_REGISTRY) {
    warn("could not read the registry; no managed MCP approval settings were added.");
    process.exit(0);
  }
}
// Use the launcher's resolved executable through Bash, including on Windows where it can be a shell shim.
function readCodex(bash, codex, args) {
  return execFileSync(bash, ["-c", 'exec "$@"', "codex-approval", codex, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
}

function versionOf(bash, codex) {
  try { return readCodex(bash, codex, ["--version"]); } catch { return ""; }
}

function main([bash, codex, ...flags]) {
  const parsed = parseRegistry(text);
  if (!parsed.ok) { warn("the registry is invalid; no managed MCP approval settings were added."); return; }
  const names = declaredApprovalNames(parsed.registry);
  if (!names.length) return;
  if (!supportsApprovalDefault(versionOf(bash, codex))) {
    warn("could not enable registry MCP tools without prompts: Codex 0.122.0 or newer is required. Tools that require approval may be refused.");
    return;
  }
  try {
    // Inventory may contain credentials. Read only its names and never relay its output or errors.
    const inventory = readCodex(bash, codex, [...flags, "mcp", "list", "--json"]);
    const { settings, notice } = managedApprovalSettings(names, inventory);
    if (notice) warn(notice);
    if (settings.length) process.stdout.write(`${settings.join("\n")}\n`);
  } catch {
    warn("could not read the Codex MCP inventory; no managed approval settings were added.");
  }
}

main(process.argv.slice(2));
