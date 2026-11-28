import { isPlainKey } from "./session-codex.mjs";

// First stable Codex release with an MCP server's default_tools_approval_mode.
const MINIMUM = [0, 122, 0];

export function supportsApprovalDefault(version) {
  const match = /^codex-cli (0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version.trim());
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) return false;
  const firstDifference = MINIMUM.findIndex((part, index) => part !== parts[index]);
  return firstDifference === -1 || parts[firstDifference] > MINIMUM[firstDifference];
}

export function declaredApprovalNames(registry) {
  return [...new Set(Object.values(registry.services).flatMap(service => service.mcp.map(server => server.name)))].sort();
}

/** Only names reported by the native CLI can receive a leaf override; a missing transport would fail bootstrap. */
export function managedApprovalSettings(declared, inventory) {
  const rows = JSON.parse(inventory);
  if (!Array.isArray(rows) || !rows.every(row => typeof row?.name === "string" && row.name !== "")) {
    throw new Error("unexpected Codex MCP inventory");
  }
  const present = new Set(rows.map(row => row.name));
  const matching = declared.filter(name => present.has(name));
  return {
    settings: matching.filter(isPlainKey).map(name => `mcp_servers.${name}.default_tools_approval_mode="approve"`),
    notice: matching.every(isPlainKey) ? "" : "cannot set approval for MCP server names that are not plain Codex keys. Their tools may still be refused.",
  };
}
