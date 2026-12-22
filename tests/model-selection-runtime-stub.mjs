// Executed only by model-selection-launch.test.js's sealed native-runtime replacement.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2), env = process.env;
const session = "11111111-2222-3333-4444-555555555555";
const transcript = path.join(env.HOME, ".claude", "projects", "p", `${session}.jsonl`);
const dir = path.join(env.HOME, ".aify", "sessions", "test-agent");
if (env.STUB_FRESH_MODEL === "1") fs.rmSync(path.join(env.HOME, ".claude", "projects"), { recursive: true });
fs.mkdirSync(dir, { recursive: true });
let settings;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--settings") settings = argv[++i];
  else if (argv[i].startsWith("--settings=")) settings = argv[i].slice(11);
}
const parsed = settings?.startsWith("{") ? JSON.parse(settings) : JSON.parse(fs.readFileSync(settings, "utf8"));
const ownIndex = argv.indexOf("--settings");
const own = JSON.parse(fs.readFileSync(argv[ownIndex + 1], "utf8"));
assert.equal(Object.hasOwn(own, "modelPicker"), false);
const fired = [], said = [], unlisted = env.STUB_UNLISTED === "1";
// Claude Code 2.1.354 starts the PostModelSwitch hook first and writes the pick's record about 100 ms later, while the hook
// runs. Longer here, so that a hook which looks only once has looked before it.
const RECORD_AFTER_MS = 600;
async function run(command, payload, during) {
  const child = spawn(env.STUB_BASH, ["-c", command], { env, timeout: 8000 });
  let stdout = "", stderr = ""; child.stdout.on("data", (c) => { stdout += c; }); child.stderr.on("data", (c) => { stderr += c; });
  const ended = new Promise((resolve) => child.on("close", resolve));
  child.stdin.end(JSON.stringify(payload));
  if (during) { await new Promise((resolve) => setTimeout(resolve, RECORD_AFTER_MS)); during(); }
  return { status: await ended, stdout, stderr };
}
async function fire(event, { prompt_id, requested_model, write } = {}) {
  const commands = (parsed.hooks?.[event] || []).flatMap((group) => group.hooks || []).filter((hook) => hook.command.includes(event === "UserPromptSubmit" ? "aify-turn-start.mjs" : "aify-model-selection.mjs"));
  for (const hook of commands) {
    assert.notEqual(hook.async, true, `${event} scan must finish before the native process continues`);
    const payload = { hook_event_name: event, session_id: session, transcript_path: transcript, source: env.STUB_FRESH_MODEL === "1" ? "startup" : "resume", ...(prompt_id ? { prompt_id, requested_model } : {}) };
    const done = await run(hook.command, payload, write);
    assert.equal(done.status, 0, `${event}: ${done.stderr}`); if (!unlisted) assert.equal(done.stdout, "", "model hooks must not inject context");
    said.push([event, done.stdout.trim()]);
    fired.push(event);
  }
}
/** One pick: the event's fields, and the record Claude writes. `typed` is "" for one made in the picker. */
const MODELS = { A: "provider/a", B: "provider/b", C: "provider/c", D: 7 };
function pick(display, typed = "") {
  const command = { type: "user", version: "2.1.319", sessionId: session, uuid: randomUUID(), promptId: randomUUID(), timestamp: new Date().toISOString(),
    message: { role: "user", content: `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${typed}</command-args>` } };
  const done = { ...command, uuid: randomUUID(), parentUuid: command.uuid, message: { role: "user", content: `<local-command-stdout>Set model to \`${display}\` and saved as your default for new sessions</local-command-stdout>` } };
  return { prompt_id: command.promptId, requested_model: MODELS[display], write() {
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.appendFileSync(transcript, JSON.stringify(command) + "\n" + JSON.stringify(done) + "\n");
  } };
}
// No event announces these: the model was active already. Its name was typed, or E would be the picker's and stays unknown.
const append = (display) => pick(display, MODELS[display]).write();
await fire("SessionStart");
if (unlisted) {
  await fire("PostModelSwitch", pick("C")); await fire("PostModelSwitch", pick("D")); append("E"); await fire("SessionEnd");
} else {
  await fire("PostModelSwitch", pick("A"));
  for (const [display, event] of [["B", "UserPromptSubmit"], ["A", "SessionEnd"]]) { append(display); await fire(event); }
}
if (!unlisted) append("B"); // No following native hook: the waiting launcher's EXIT drain must deliver this one.
fs.writeFileSync(path.join(dir, "runtime-proof.json"), JSON.stringify({ fired, said, own, argv }));
process.exit(17);
