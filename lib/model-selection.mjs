// Native /model command + completion pairs, not request models or hook callback times.
// Corpus/design: model-sync-probe/transcript-route-census-20261106.md. Parsing is deliberately shape-limited.
import fs from "node:fs";

const COMMAND = /^<command-name>\/model<\/command-name>\s*<command-message>model<\/command-message>\s*<command-args>([^<>\r\n]*)<\/command-args>$/;
const CONFIRMED = /^<local-command-stdout>Set model to `([^`\r\n]+)` and saved as your default for new sessions(?:\n[ \t]*ANTHROPIC_MODEL is set to `[^`\r\n]+` — new sessions use that while it is set)?(?:\nClaude Code doesn't recognize the model "[^"\r\n]+", so it assumes a context window of [^\r\n]*)?<\/local-command-stdout>$/;
const NAMED = /^<local-command-stdout>Set model to `([^`\r\n]+)`/;
const ANSI = /\u001b\[[0-9;]*m/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PURE. Whether launching with `model` again is possible: the definition store's rule for a model, and no empty or unprintable name. */
export function modelNameValid(model) {
  return typeof model === "string" && model !== "" && model.isWellFormed() && !CONTROL.test(model);
}

const DEFAULT = " (default)";
const UNKNOWN = "Claude did not say which model that is. Type /model followed by the model's full name, for example /model claude-opus-5-6, and press Enter";

/** PURE. The model a PostModelSwitch payload names: `requested_model`, null for Default. `{promptId, named}`, or null without a prompt id. */
export function switchEvent({ prompt_id: promptId, requested_model: requested } = {}) {
  if (!UUID.test(promptId || "")) return null;
  const named = requested === null ? { model: "" } : modelNameValid(requested) ? { model: requested }
    : { problem: requested === undefined ? UNKNOWN : "its name is not one an agent definition can hold" };
  return { promptId, named };
}

/** PURE. A pick no switch event announced saves the model already active, so what the last switch taught about it applies. */
function unannounced({ typed, display }, active) {
  if (active && active.label === display) return { model: active.model };
  if ((!typed || typed === "default") && display.endsWith(DEFAULT)) return { model: "" };
  // A name typed with a space in it is a label, which a launch cannot use.
  return modelNameValid(typed) && !/\s/.test(typed) ? { model: typed } : { problem: UNKNOWN };
}

/**
 * PURE. The last saved pick of `outcomes` with its `model`, or the `problem` that leaves it without one; null when none was
 * saved. `switches` holds what each switch event named, by prompt id. `active` is the label and model of the last switch.
 */
export function resolvePicks(outcomes, switches, active) {
  let last = null;
  for (const outcome of outcomes) {
    let named = Object.hasOwn(switches, outcome.promptId) ? switches[outcome.promptId] : null;
    if (named?.model === "" && !outcome.display.endsWith(DEFAULT)) named = { problem: UNKNOWN };
    if (named) active = named.problem ? null : { label: outcome.display, model: named.model };
    if (outcome.saved) last = { outcome, ...(named || unannounced(outcome, active)) };
  }
  return { last, active };
}

function nativeText(record) {
  if (!record || record.isMeta === true || record.isSidechain === true) return null;
  if (!/^2\.1\.(\d+)$/.test(record.version || "") || Number(record.version.split(".")[2]) < 273) return null;
  if (record.type === "user" && record.message?.role === "user" && typeof record.message.content === "string") return record.message.content;
  if (record.type === "system" && record.subtype === "local_command" && typeof record.content === "string") return record.content;
  return null;
}

/**
 * PURE. A streaming parser step: callers persist pending with their native cursor, never in a report queue. `outcome` is
 * what a /model command came to: the model name Claude displayed, or "", and whether it was saved as the default.
 */
export function modelCommandStep(pending, record, { session = "", sinceMs = 0 } = {}) {
  const text = nativeText(record);
  if (text === null) return { pending, outcome: null };
  const at = Date.parse(record.timestamp);
  if (!(at >= sinceMs) || !record.sessionId || (session && record.sessionId !== session)) return { pending: null, outcome: null };
  const plain = text.replace(ANSI, "");
  const command = COMMAND.exec(plain);
  if (command) {
    return { pending: { typed: command[1].trim(), session: record.sessionId, type: record.type,
      promptId: record.promptId || "", uuid: record.uuid || "" }, outcome: null };
  }
  const paired = pending && pending.session === record.sessionId && pending.type === record.type
    && (pending.promptId ? pending.promptId === record.promptId : pending.uuid && pending.uuid === record.parentUuid);
  if (!paired) return { pending: null, outcome: null };
  const display = NAMED.exec(plain)?.[1] || "", readable = !CONTROL.test(display);
  return { pending: null, outcome: { promptId: pending.promptId, typed: pending.typed, display: readable ? display : "",
    saved: readable && CONFIRMED.test(plain) && typeof record.uuid === "string" && UUID.test(record.uuid),
    at: new Date(at).toISOString(), session: record.sessionId, recordUuid: record.uuid } };
}

/** PURE. The saved picks of a whole file, retained for the original typed-command fixture; the producer uses native offsets. */
export function confirmedModelCommands(text, options = {}) {
  let pending = null;
  const found = [];
  for (const line of text.split("\n")) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const step = modelCommandStep(pending, record, options);
    pending = step.pending;
    if (step.outcome?.saved) found.push(step.outcome);
  }
  return found;
}

/** Legacy standalone helper. The launch-fenced producer uses continuity checks and NEVER resets to zero. */
export function readAppended(file, offset = 0, io = fs) {
  const size = io.statSync(file).size;
  const from = size < offset ? 0 : offset;
  if (size === from) return { text: "", offset: from };
  const fd = io.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(size - from);
    const read = io.readSync(fd, buffer, 0, buffer.length, from);
    const end = buffer.lastIndexOf(0x0a, read - 1);
    if (end < 0) return { text: "", offset: from };
    return { text: buffer.subarray(0, end + 1).toString("utf8"), offset: from + end + 1 };
  } finally { io.closeSync(fd); }
}
