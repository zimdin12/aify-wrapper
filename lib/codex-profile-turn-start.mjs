// The installed UserPromptSubmit group for plain Codex and Codex Desktop. The comms
// installer imports this file from its pinned wrapper and writes the returned group.
import path from "node:path";

const RUNNER = "node_modules/aify-wrapper/bin/aify-turn-start.mjs";
const TIMEOUT = 5;

function runnerPaths(bridgeDir, windows) {
  if (typeof bridgeDir !== "string" || /[\x00-\x1f"$`%!]/.test(bridgeDir) || bridgeDir.split(/[\\/]/).some(part => part === "." || part === "..")) return null;
  if (!windows) {
    if (!path.posix.isAbsolute(bridgeDir) || bridgeDir.includes("\\")) return null;
    const native = path.posix.join(bridgeDir, RUNNER);
    return { native, shell: native };
  }
  const drivePath = bridgeDir.replace(/^\/([A-Za-z])(?:\/|$)/, (_, drive) => `${drive}:/`).replace(/\\/g, "/");
  if (!/^[A-Za-z]:\/[^:]*$/.test(drivePath)) return null;
  const native = path.win32.join(drivePath, RUNNER).replace(/\\/g, "/");
  const shell = `/${native[0].toLowerCase()}${native.slice(2)}`;
  return { native, shell };
}

const groupFor = (runner) => ({ hooks: [{ type: "command", command: 'if [ -n "${AIFY_AGENT_ID:-}" ]; then node "' + runner + '"; fi', timeout: TIMEOUT }] });

/** Pure installer contract: one standalone prompt group or null if the path is unsupported. */
export function codexProfileTurnStartGroup(bridgeDir, { windows = process.platform === "win32" } = {}) {
  const paths = runnerPaths(bridgeDir, windows);
  return paths ? groupFor(paths.shell) : null;
}

/** Pure: find only the installed group. Preserve its original text and group index for Codex's trust hash. */
export function codexProfileTurnStartMatches(profile, bridgeDir, { windows = process.platform === "win32" } = {}) {
  const paths = runnerPaths(bridgeDir, windows);
  const groups = profile?.hooks?.UserPromptSubmit;
  if (!paths || !Array.isArray(groups)) return null;
  const expected = groupFor(paths.shell).hooks[0];
  const fields = Object.entries(expected);
  const matches = groups.flatMap((group, index) => {
    if (!Array.isArray(group?.hooks) || group.hooks.length !== 1 || Object.keys(group).length !== 1) return [];
    const [hook] = group.hooks;
    return hook && Object.keys(hook).length === fields.length && fields.every(([key, value]) => hook[key] === value)
      ? [{ index, hook }] : [];
  });
  return matches.length ? { runner: paths.native, matches } : null;
}
