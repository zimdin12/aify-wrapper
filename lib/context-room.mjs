// How much context room a managed agent has left, as aify-env reads it from the agent's own console (aify-env #47),
// rendered as one line of the turn-start brief.
//
// ONLY WHAT WAS VALIDATED IS SAID. Env's answer is checked field by field (version 1, this agent and lifetime, exact
// keys, safe integers that add up, a UTC read time) and the line is built from those numbers or from a fixed text per
// known reason code, except the two reasons that say nothing. No string Env sends is printed. Any other answer, a refusal, a redirect, an old Env or a late
// one adds nothing: the brief stays exactly what the services said.
//
// NO CREDENTIALS. The request goes only to this launch's own Env, found through its loopback descriptor, and names the
// launch by its instance and lifetime headers.
//
// CLAUDE SHOWS NO FIGURE AIFY-ENV CAN READ, so for a Claude prompt the count comes from its own transcript instead
// (`readClaudeContext`): the tokens its last answer was given. That leaves out the answer itself and the new prompt.

import fs from "node:fs";
import { idProblems } from "./agent-definition-schema.mjs";
import { readEnvInstanceUrl } from "./env-instance.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
// Read off the wire in bytes and stopped there: a longer answer is cut, not buffered.
const MAX_BODY_BYTES = 16 * 1024;
// Env's closed set of reasons for having no reading, each with the only text that is ever shown for it. The two that
// hold for a launch's whole life have none: repeated on every prompt, they would tell the agent nothing.
const REASONS = {
  "resident": "",
  "not-running": "no live console for this launch",
  "unsupported-runtime": "",
  "no-footer": "the console's status bar shows no figure right now",
  "screen-unreadable": "the console screen could not be read, or has not been read yet",
};
const keysAre = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).sort().join() === [...keys].sort().join();

/**
 * PURE. Env's answer, as `{reading}` or `{reason}`, or null when it is not a valid answer for this agent and lifetime.
 * Over-window is a real state: `used` may exceed `window`, and `remaining` (= window - used) may be negative.
 * Env and this reader share a host clock, so a reading observed after `receivedAt` (when the answer arrived) is refused;
 * one observed while the request was in flight is not.
 */
export function contextVerdict(status, body, { agentId, lifetime, receivedAt }) {
  if (status !== 200 || body === null || typeof body !== "object" || body.version !== 1 || body.agentId !== agentId || body.lifetime !== lifetime) return null;
  if (body.reading === null) {
    return keysAre(body, ["version", "agentId", "lifetime", "reading", "reason"]) && typeof body.reason === "string" && Object.hasOwn(REASONS, body.reason)
      ? { reason: body.reason } : null;
  }
  const reading = body.reading;
  if (!keysAre(body, ["version", "agentId", "lifetime", "reading"]) || !keysAre(reading, ["used", "window", "remaining", "observedAt"])) return null;
  const { used, window, remaining, observedAt } = reading;
  if (![used, window, remaining].every(Number.isSafeInteger) || window <= 0 || used < 0 || remaining !== window - used) return null;
  if (typeof observedAt !== "string" || !UTC.test(observedAt)) return null;
  const at = Date.parse(observedAt);
  if (Number.isNaN(at) || !Number.isFinite(receivedAt) || at > receivedAt) return null;
  return { reading: { used, window, remaining, observedAt: new Date(at).toISOString() } };
}

const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** PURE. The brief's line for a verdict, "" for a silent reason. The read time has its date when it is not from today (UTC). */
export function contextRoomLine(verdict, now = Date.now()) {
  if (verdict?.reason) return REASONS[verdict.reason] && `Context room: no reading (${REASONS[verdict.reason]}).`;
  const { used, window, remaining, observedAt } = verdict.reading;
  const today = new Date(now).toISOString().slice(0, 10);
  const read = `${observedAt.slice(0, 10) === today ? "" : `${observedAt.slice(0, 10)} `}${observedAt.slice(11, 19)} UTC`;
  const figures = `${grouped(used)} of ${grouped(window)} used, read ${read}`;
  return remaining >= 0 ? `Context room: ${grouped(remaining)} tokens left (${figures}).` : `Context room: over the window by ${grouped(-remaining)} tokens (${figures}).`;
}

/** The body as text, read under the request's signal and stopped at `limit` bytes; null when it is longer or not UTF-8. */
async function boundedText(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); } catch { return null; }
}

/**
 * The line for this launch, or "" when it is not a managed launch, has no Env, gets a silent reason, or no valid answer by `dueAt`.
 * Every await (the descriptor read included) is inside the caller's deadline; nothing here blocks the event loop.
 * @param {{env?: object, home?: string, fetchImpl?: Function, readFile?: Function, dueAt: number, now?: () => number}} input
 */
export async function readContextRoom({ env = process.env, home, fetchImpl = fetch, readFile, dueAt, now = Date.now }) {
  const agentId = String(env.AIFY_AGENT_ID || "").trim(), instance = env.AIFY_ENV_INSTANCE, lifetime = env.AIFY_LIFETIME;
  if (idProblems(agentId).length || typeof lifetime !== "string" || !UUID.test(lifetime)) return "";
  const base = await readEnvInstanceUrl(instance, { env, ...(home ? { home } : {}), ...(readFile ? { readFile } : {}) });
  if (!base) return "";
  const allowanceMs = dueAt - now();
  if (allowanceMs <= 0) return "";
  try {
    const response = await fetchImpl(new URL(`/agents/${encodeURIComponent(agentId)}/context`, base), {
      method: "GET", headers: { "x-aify-env-instance": instance, "x-aify-lifetime": lifetime },
      redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(allowanceMs),
    });
    const raw = await boundedText(response, MAX_BODY_BYTES);
    const receivedAt = now();
    if (raw === null || receivedAt > dueAt) return "";
    const verdict = contextVerdict(response.status, JSON.parse(raw), { agentId, lifetime, receivedAt });
    return verdict ? contextRoomLine(verdict, receivedAt) : "";
  } catch { return ""; }
}

// Read from the end only: a transcript can pass 2 GB. At 560 real prompts the last count lay within 84 KB of the end 99 times
// in 100 and 2.7 MB at most; a prompt whose tail holds none gets no line.
const TAIL_BYTES = 512 * 1024;

/**
 * PURE. The tokens Claude's last answer in the main conversation was given, or null when these transcript lines hold no
 * such answer or a compaction came after it: the count from before one says nothing about the context now.
 */
export function claudeContextTokens(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"') && !lines[i].includes('"compact_boundary"')) continue;
    let record;
    try { record = JSON.parse(lines[i]); } catch { continue; } // Cut at the start of the tail, or still being written.
    if (record?.type === "system" && record.subtype === "compact_boundary") return null;
    const usage = record?.type === "assistant" && record.isSidechain !== true && record.message?.usage;
    if (!usage) continue;
    const counts = [usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0];
    const total = counts.reduce((sum, count) => sum + count, 0);
    if (counts.every((count) => Number.isSafeInteger(count) && count >= 0) && total > 0) return total;
  }
  return null;
}

/** PURE. `autoCompact` is Claude's auto-compact setting, not the model's window, and the line calls it that. */
export function claudeContextLine(tokens, autoCompact) {
  const limit = /^[1-9]\d{0,14}$/.test(autoCompact ?? "") ? Number(autoCompact) : 0;
  return `Context room: ${grouped(tokens)} tokens used at the last answer${limit ? `, ${Math.round((tokens / limit) * 100)}% of the ${grouped(limit)} auto-compact is set to` : ""}.`;
}

/** The line for a prompt of a Claude session, or "" for any other moment and when its transcript gives no count. */
export async function readClaudeContext(input, { env = process.env } = {}) {
  if (input?.hook_event_name !== "UserPromptSubmit" || typeof input.transcript_path !== "string") return "";
  let handle;
  try {
    handle = await fs.promises.open(input.transcript_path, "r");
    const { size } = await handle.stat(), length = Math.min(size, TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const tokens = claudeContextTokens(buffer.toString("utf8", 0, bytesRead).split("\n"));
    return tokens === null ? "" : claudeContextLine(tokens, env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  } catch { return ""; } finally { await handle?.close().catch(() => {}); }
}
