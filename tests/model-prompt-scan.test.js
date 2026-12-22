// The real turn-start and switch hooks, as processes: a saved pick no event announced is reported at the next prompt,
// nothing the scan does changes the brief, and neither hook starts a process (#40).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { AgentLease, leaseDirectory } from "../lib/agent-lease.mjs";
import { MODEL_SCAN_GRACE_MS, modelPromptScan, NO_MODEL_SCAN } from "../lib/model-prompt-scan.mjs";
import { TranscriptCursor } from "../lib/model-transcript-cursor.mjs";
import { answer, host, service } from "./turn-start-host.mjs";

const ROOT = path.resolve(import.meta.dirname, ".."), AGENT = "probe-agent", SESSION = "11111111-2222-3333-4444-555555555555", RULE = "OPERATOR RULE";
const temp = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-prompt-scan-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

/** A pick as Claude records it: typed by name, or with "" made in the picker. */
function pick(file, display, typed = "provider/b", promptId = randomUUID()) {
  const command = { type: "user", version: "2.1.354", sessionId: SESSION, uuid: randomUUID(), promptId, timestamp: new Date(Date.now() - 60_000).toISOString(),
    message: { role: "user", content: `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${typed}</command-args>` } };
  fs.appendFileSync(file, `${JSON.stringify(command)}\n${JSON.stringify({ ...command, uuid: randomUUID(), parentUuid: command.uuid,
    message: { role: "user", content: `<local-command-stdout>Set model to \`${display}\` and saved as your default for new sessions</local-command-stdout>` } })}\n`);
}

/**
 * A launch whose lease and cursor are in place, with one local server as both the turn-start service and Env.
 * The service takes 600 of its 800 ms: a scan that is to finish, or to reach its lock, must not race an instant brief.
 */
async function launched(t, ...picks) {
  const svc = await service(t, (request, response) => request.url === "/events/turn-start" ? setTimeout(answer(RULE), 600, request, response) : response.end("{}"));
  const lifetime = randomUUID(), pid = process.pid;
  const env = host(t, { endpoint: svc.endpoint, env: { AIFY_AGENT_ID: AGENT, AIFY_ENV_INSTANCE: "test-instance", AIFY_LIFETIME: lifetime, AIFY_AGENT_LEASE: String(pid) } });
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); return file; };
  put(path.join(env.HOME, ".aify", "env", "test-instance.json"), { instance: "test-instance", pid, startedAt: new Date().toISOString(), url: svc.endpoint });
  put(new AgentLease({ agentId: AGENT, directory: leaseDirectory({ env, home: env.HOME }) }).file, { agentId: AGENT, instance: { pid } });
  const file = put(path.join(env.HOME, ".claude", "projects", "p", `${SESSION}.jsonl`), "{}\n");
  const state = put(path.join(env.HOME, ".aify", "sessions", AGENT, "model-selection.json"), { version: 1, agent: AGENT, instance: "test-instance", lifetime, pid,
    disabled: "", blocked: false, fresh: false, cursor: TranscriptCursor.capture({ file, session: SESSION }).state, switches: {}, active: null });
  for (const display of picks) pick(file, display, display === "Unknown" ? "" : undefined);
  return { env, file, state, saved: () => svc.seen.filter((r) => r.url.endsWith("/model-selection")).map((r) => r.body.value), moved: () => JSON.parse(fs.readFileSync(state)).cursor.offset === fs.statSync(file).size,
    input: (hook_event_name, more = {}) => ({ hook_event_name, session_id: SESSION, transcript_path: file, cwd: env.HOME, ...more }) };
}
function run(script, args, env, input) {
  return new Promise((resolve) => {
    const started = Date.now(), child = spawn(process.execPath, [script, ...args], { env }), out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].on("data", (chunk) => { out[name] += chunk; });
    child.on("close", (code) => resolve({ code, took: Date.now() - started, ...out })); child.stdin.end(JSON.stringify(input));
  });
}
const prompt = (w, { root = ROOT, env = {} } = {}) => run(path.join(root, "bin", "aify-turn-start.mjs"), [], { ...w.env, ...env }, w.input("UserPromptSubmit"));
const switchHook = (w, event, more = {}, env = {}) => run(path.join(ROOT, "bin", "aify-model-selection.mjs"), ["hook"], { ...w.env, ...env }, w.input(event, more));
const BRIEF = JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: RULE } });
/** This package with one file of lib/ replaced or edited. */
function packageWith(t, name, edit) {
  const root = temp(t);
  for (const dir of ["bin", "lib"]) fs.cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(root, "package.json")); fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
  const file = path.join(root, "lib", name), before = fs.readFileSync(file, "utf8"), after = edit(before); assert.notEqual(after, before, "control: the edit applies");
  fs.writeFileSync(file, after); return root;
}

test("the next prompt saves a pick no event announced, beside an unchanged brief", async (t) => {
  const w = await launched(t, "B"), first = await prompt(w), again = await prompt(w);
  assert.equal(first.stdout, BRIEF, first.stderr); assert.equal(again.stdout, BRIEF);
  assert.deepEqual({ saved: w.saved(), moved: w.moved() }, { saved: ["provider/b"], moved: true });
});

test("a pick that cannot be saved is told beside the same brief", async (t) => {
  const w = await launched(t, "Unknown"); assert.equal((await prompt(w)).stdout, BRIEF, "told before the switch hook had its turn");
  const { stdout } = await prompt(w), { systemMessage, ...brief } = JSON.parse(stdout);
  assert.equal(JSON.stringify(brief), BRIEF); assert.match(systemMessage, /^\[claude-aify\] the model pick "Unknown" was not saved for probe-agent: /);
  assert.equal((await prompt(w)).stdout, BRIEF, "told again");
});

test("A SCAN THAT THROWS, HANGS OR FINDS ITS LOCK HELD leaves the brief as it was, in time, and the pick for later", async (t) => {
  assert.ok(MODEL_SCAN_GRACE_MS <= 150, "the brief waits longer for the scan than was agreed");
  for (const [name, worker] of [["throws", 'throw new Error("fixture");'], ["hangs", "for (;;);"], ["is not a module", "}{"]]) {
    const w = await launched(t, "B"), broken = await prompt(w, { root: packageWith(t, "model-prompt-scan-worker.mjs", () => worker) });
    assert.deepEqual({ code: broken.code, stdout: broken.stdout }, { code: 0, stdout: BRIEF }, `${name}: ${broken.stderr}`);
    assert.ok(broken.took < 2800, `${name}: the hook took ${broken.took} ms`);
    await prompt(w); assert.deepEqual(w.saved(), ["provider/b"], `${name}: the next prompt lost the pick`);
  }
  const w = await launched(t, "B"); fs.writeFileSync(`${w.state}.lock`, JSON.stringify({ pid: process.pid, atMs: Date.now(), nonce: "x" }));
  const held = fs.readFileSync(`${w.state}.lock`, "utf8"); assert.equal((await prompt(w)).stdout, BRIEF); assert.deepEqual(w.saved(), [], "control: the lock was held");
  assert.equal(fs.readFileSync(`${w.state}.lock`, "utf8"), held, "a living process's lock was taken");
  fs.rmSync(`${w.state}.lock`); await prompt(w); assert.deepEqual(w.saved(), ["provider/b"]);
});

// The real thread, reporter and lock; only the read under the lock never ends. The marker is written while it is held.
test("A SCAN CUT SHORT INSIDE ITS LOCK leaves no lock and no temporary file, and the next prompt saves the pick", async (t) => {
  const w = await launched(t, "B"), marker = path.join(w.env.HOME, "held.txt"), dir = path.dirname(w.state);
  const root = packageWith(t, "model-transcript-cursor.mjs", (text) => text.replace("  scan({ until = \"\", maxBytes = MAX_APPEND_BYTES } = {}) {\n",
    `$&    fs.writeFileSync(${JSON.stringify(path.join(dir, ".model-selection.json."))} + process.pid + ".tmp", "partial"); fs.copyFileSync(${JSON.stringify(`${w.state}.lock`)}, ${JSON.stringify(marker)}); for (;;);\n`));
  const { stdout, stderr } = await prompt(w, { root }); assert.equal(stdout, BRIEF, stderr);
  assert.ok(JSON.parse(fs.readFileSync(marker, "utf8")).pid > 0, "control: the scan held the lock when it was cut"); assert.deepEqual(fs.readdirSync(dir), ["model-selection.json"]);
  await prompt(w); assert.deepEqual(w.saved(), ["provider/b"]);
});

test("modelPromptScan starts no thread except on a prompt of a launch that reports picks", async () => {
  const worker = new URL(`data:text/javascript,import{parentPort}from"node:worker_threads";parentPort.postMessage("started")`), on = { AIFY_LIFETIME: randomUUID() };
  assert.equal(await modelPromptScan({ hook_event_name: "UserPromptSubmit" }, { env: on, worker }).line, "started", "control");
  for (const [event, env] of [["SessionStart", on], ["UserPromptSubmit", {}]]) assert.equal(modelPromptScan({ hook_event_name: event }, { env, worker }), NO_MODEL_SCAN);
});

// Every way node starts a process, recorded in the hook's own thread and in the scan's.
const RECORDER = `import cp from "node:child_process"; import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { isMainThread } from "node:worker_threads";
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) { const real = cp[name]; cp[name] = (...args) => { fs.appendFileSync(process.env.RECORD, (isMainThread ? "main " : "thread ") + name + " " + args[0] + "\\n"); return real(...args); }; }
syncBuiltinESMExports();\n`;
/** A recorder's environment, and what it has seen since it was last asked. */
function recorder(t) {
  const dir = temp(t), record = path.join(dir, "record.txt"), preload = path.join(dir, "recorder.mjs"); fs.writeFileSync(preload, RECORDER);
  return { dir, watched: { RECORD: record, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    started: () => { const text = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim() : ""; fs.rmSync(record, { force: true }); return text ? text.split("\n") : []; } };
}
test("NEITHER HOOK STARTS A PROCESS: a pick, a session start and a held lock, on a prompt and on a switch", async (t) => {
  const { dir, watched, started } = recorder(t);
  const start = 'import { spawnSync } from "node:child_process"; spawnSync(process.execPath, ["--version"]);';
  const control = path.join(dir, "control.mjs"); fs.writeFileSync(control, `import { Worker } from "node:worker_threads"; ${start} new Worker(${JSON.stringify(start)}, { eval: true, execArgv: ["--input-type=module"] });`);
  await run(control, [], { ...process.env, ...watched }, {}); assert.deepEqual(started().map((line) => line.split(" ")[0]).sort(), ["main", "thread"], "control: the recorder sees both threads");
  const hook = (w, event, more) => switchHook(w, event, more, watched);
  for (const [name, fire, held] of [["prompt", (w) => prompt(w, { env: watched })], ["switch", (w) => hook(w, "PostModelSwitch")], ["session start", (w) => hook(w, "SessionStart", { source: "resume" })],
    ["prompt, lock held", (w) => prompt(w, { env: watched }), true], ["switch, lock held", (w) => hook(w, "PostModelSwitch"), true]]) {
    const w = await launched(t, "B"); if (held) fs.writeFileSync(`${w.state}.lock`, JSON.stringify({ pid: process.pid, atMs: Date.now(), nonce: "x" }));
    const { code, stderr } = await fire(w); assert.equal(code, 0, stderr);
    assert.deepEqual(started(), [], `${name} started a process`); assert.deepEqual(w.saved(), held ? [] : ["provider/b"], `${name}: control, the hook did its work`);
  }
});

// A running agent keeps the hooks it was launched with, and its state file, when the package under it is updated.
test("AN AGENT LAUNCHED BEFORE THE CHANGE, its launch cut off while it read the picker: its prompt and stop hooks end quietly, start no process, and no pick is lost or repeated", async (t) => {
  const { watched, started } = recorder(t), w = await launched(t);
  const { switches, active, ...old } = JSON.parse(fs.readFileSync(w.state)); w.env.AIFY_MODEL_SELECTION = "";
  fs.writeFileSync(w.state, JSON.stringify({ ...old, catalog: { rows: [], problem: "managed settings cannot be read as a policy" }, picker: { ownSettings: "x", fixed: false } }));
  const quiet = async (event) => { const { code, stdout, stderr } = await switchHook(w, event, {}, watched); assert.deepEqual({ code, stdout, stderr }, { code: 0, stdout: "", stderr: "" }, event); };
  const turn = async () => { await Promise.all([quiet("UserPromptSubmit"), prompt(w, { env: watched }).then(({ stdout }) => assert.equal(stdout, BRIEF))]); await quiet("Stop"); };
  const prompt_id = randomUUID(); pick(w.file, "B", "", prompt_id); await switchHook(w, "PostModelSwitch", { prompt_id, requested_model: "provider/b" }, watched); await turn(); assert.deepEqual(w.saved(), ["provider/b"], "a pick with its event");
  pick(w.file, "B"); await quiet("Stop"); assert.equal(w.saved().length, 1, "control: a stop no longer looks"); await turn(); await turn(); assert.deepEqual(w.saved(), ["provider/b", "provider/b"], "a pick without one");
  assert.deepEqual(started(), []); assert.equal(w.moved(), true);
});
