#!/usr/bin/env node
// Claude Code's SessionStart and UserPromptSubmit hook: adds what the registry's turn-start services say to the session
// that is starting or compacted, and to each turn. On a prompt it also looks for a saved /model pick no event announced.
// The logic is lib/turn-start.mjs; this file is its I/O. It ALWAYS exits 0. Everything after module load is bounded by
// one absolute due time: stdin, the registry and the credentials are read asynchronously against it, the answer closes
// at it with what had arrived, and a backstop just after it exits whatever is still pending.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readClaudeContext, readContextRoom } from "../lib/context-room.mjs";
import { readCredential } from "../lib/credential-file.mjs";
import { hostIsWsl, machineIdFor } from "../lib/machine-id.mjs";
import { MODEL_SCAN_GRACE_MS, modelPromptScan, NO_MODEL_SCAN } from "../lib/model-prompt-scan.mjs";
import { parseRegistry, TURN_START_DEADLINE_MS } from "../lib/registry.mjs";
import { hookOutput, momentOf, runTurnStart, turnStartTargets } from "../lib/turn-start.mjs";
import { WslFactsReader } from "../lib/wsl-facts.mjs";

const startedAt = Date.now();
const dueAt = startedAt + TURN_START_DEADLINE_MS;
const remaining = () => dueAt - Date.now();
// The backstop: whatever is still pending just after the due time is abandoned, and the turn goes on without it.
setTimeout(() => { modelScan.release(); process.exit(0); }, TURN_START_DEADLINE_MS + 100).unref();
let modelScan = NO_MODEL_SCAN;

/** `promise`'s value, or `fallback` if the due time comes first. */
function byDue(promise, fallback) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(0, remaining())); })])
    .finally(() => clearTimeout(timer));
}

/** The hook's JSON from stdin, or null when it is incomplete or not JSON before the deadline. */
function readHookInput() {
  return new Promise((resolve) => {
    let raw = "";
    const timer = setTimeout(() => resolve(null), Math.max(0, remaining()));
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { raw += chunk; });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
    process.stdin.on("error", () => { clearTimeout(timer); resolve(null); });
  });
}

async function main() {
  const agentId = String(process.env.AIFY_AGENT_ID || "").trim();
  const missing = process.env.AIFY_CLAUDE_MISSING_TRANSCRIPT === "1";
  if (!agentId && !missing) return "";
  const wslPending = byDue(new WslFactsReader({ platform: process.platform, readFile: fs.promises.readFile }).read().catch(() => null), null);
  const input = await readHookInput();
  const sessionKey = typeof input?.session_id === "string" ? input.session_id : "";
  if (!sessionKey) return "";
  // A Codex subagent's turn, the only one that carries agent_id: its parent's turn already carried the rules.
  if (typeof input.agent_id === "string") return "";
  const fallback = missing && input.hook_event_name === "SessionStart" && input.source === "startup"
    ? "The saved Claude session has no local transcript. This is a fresh conversation, not a resume." : "";
  if (!agentId) return hookOutput(fallback, "SessionStart", fallback);
  // The context room is read beside the services, under the same due time; it never changes what they said. A Claude
  // session's own count is used when there is one.
  modelScan = modelPromptScan(input);
  const roomPending = byDue(readContextRoom({ dueAt }).catch(() => ""), "");
  const claudePending = byDue(readClaudeContext(input), "");
  const [added, envRoom, claudeRoom] = await Promise.all([serviceText(input, sessionKey, agentId, wslPending), roomPending, claudePending]);
  const room = claudeRoom || envRoom;
  // The brief is ready. A scan still running gets a moment, or fast services would cut every one short; then it is left.
  const notice = await Promise.race([modelScan.line, new Promise((resolve) => setTimeout(resolve, Math.min(MODEL_SCAN_GRACE_MS, Math.max(0, remaining())), ""))]);
  return hookOutput([fallback, added, room].filter(Boolean).join("\n\n"), input.hook_event_name === "SessionStart" ? "SessionStart" : "UserPromptSubmit",
    [fallback, notice].filter(Boolean).join("\n"));
}

/** What the registry's turn-start services said for this turn, or "" when there are none or none answered. */
async function serviceText(input, sessionKey, agentId, wslPending) {
  const text = await byDue(fs.promises.readFile(process.env.AIFY_SERVICE_REGISTRY || path.join(os.homedir(), ".aify", "services.json"), "utf8")
    .catch(() => null), null);
  if (text === null) return "";
  const parsed = parseRegistry(text);
  if (!parsed.ok) return "";
  const targets = turnStartTargets(parsed.registry);
  if (!targets.length) return "";
  const wsl = await wslPending;
  const request = {
    agentId,
    cwd: typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd(),
    machineId: machineIdFor({ platform: process.platform, hostname: os.hostname(), env: process.env, isWsl: hostIsWsl() }),
    sessionKey,
    ...(wsl === null ? {} : { wsl }),
    // Left out when the input names no moment, so a service keeps its own re-send for it.
    ...(momentOf(input) ? { moment: momentOf(input) } : {}),
  };
  // No custody here: it is checked at launch (bin/aify-session-mcp.mjs), and on every prompt its icacls spawn (up to
  // 384 ms measured) would eat this 1500 ms deadline and drop the turn's text silently. The link check still runs.
  const { text: added } = await runTurnStart({
    targets, request, keyFor: readCredential, fetchImpl: fetch, startedAt, dueAt,
  });
  return added;
}

main()
  .catch(() => "")
  .then((output) => {
    // The scan is ended before the process, or one cut short inside its lock would leave that lock behind.
    const leave = () => modelScan.stop().finally(() => process.exit(0));
    if (output) process.stdout.write(output, leave);
    else leave();
  });
