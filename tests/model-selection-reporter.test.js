// Real parser/catalog/cursor -> exact POST capture. Env's own suite owns definition CAS/native-offset admission.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { definitionProblems } from "../lib/agent-definition-schema.mjs";
import { modelNameValid } from "../lib/model-selection.mjs";
import { MODEL_RECORD_WAIT_MS, ModelSelectionReporter, explicitLaunchModel, hasForwardedSettings } from "../lib/model-selection-reporter.mjs";
import { filler } from "./transcript-filler.mjs";

const SESSION = "11111111-2222-3333-4444-555555555555";
const MODELS = { A: "provider/a", B: "provider/b", C: "provider/c", "A (default)": null };
/**
 * What Claude records for a /model pick. The arguments are what was typed: by default the model's own name, which is all a
 * pick with no switch event can go by; "" for the picker.
 */
function append(file, display = "A", { promptId = randomUUID(), saved = "and saved as your default for new sessions", typed = MODELS[display] === null ? "default" : MODELS[display] ?? "" } = {}) {
  const command = { type: "user", version: "2.1.319", sessionId: SESSION, uuid: randomUUID(), promptId, timestamp: "2026-11-06T18:00:00.000Z",
    message: { role: "user", content: `<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>${typed}</command-args>` } };
  const done = { ...command, uuid: randomUUID(), parentUuid: command.uuid,
    message: { role: "user", content: `<local-command-stdout>Set model to \`${display}\` ${saved}</local-command-stdout>` } };
  fs.appendFileSync(file, JSON.stringify(command) + "\n" + JSON.stringify(done) + "\n");
}
async function world(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aify-model-report-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".claude"), project = path.join(root, "projects", "project"); fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, `${SESSION}.jsonl`); fs.writeFileSync(file, "");
  const lifetime = randomUUID(); const env = { HOME: home, USERPROFILE: home, AIFY_AGENT_ID: "test-agent", AIFY_LIFETIME: lifetime, AIFY_ENV_INSTANCE: "test-instance", AIFY_AGENT_LEASE: String(process.pid) };
  const descriptors = path.join(home, ".aify", "env"); fs.mkdirSync(descriptors, { recursive: true });
  fs.writeFileSync(path.join(descriptors, "test-instance.json"), JSON.stringify({ instance: "test-instance", pid: process.pid, startedAt: new Date().toISOString(), url: "http://127.0.0.1:45678" }));
  const posted = [], logs = [], told = []; let owned = true;
  const fetchImpl = async (url, options) => { posted.push({ url: String(url), options, body: JSON.parse(options.body) }); return { ok: true }; };
  const reporter = new ModelSelectionReporter({ env, home, owns: () => owned, fetchImpl, recordWaitMs: 50, log: (line) => logs.push(line), tell: (line) => told.push(line),
    folder: async () => { const dir = path.join(home, ".aify", "sessions", "test-agent"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return { ok: true, dir }; }, ...extra });
  const payload = (event = "PostModelSwitch", more = {}) => ({ hook_event_name: event, session_id: SESSION, transcript_path: file, source: "startup", ...more });
  /** A pick in the picker that changes the model: its record, then the hook with the event Claude sends for it. */
  const switched = async (display = "A", { model = MODELS[display], ...more } = {}) => {
    const prompt_id = randomUUID(); append(file, display, { promptId: prompt_id, typed: "", ...more });
    return reporter.hook(payload("PostModelSwitch", { prompt_id, requested_model: model }));
  };
  return { home, env, file, reporter, posted, logs, told, switched, payload, lose: () => { owned = false; } };
}

// The launch report sees only the original argv, and must not turn a missing option value into a model.
test("original explicit model argument extraction keeps the last supplied value and rejects missing option values", async (t) => {
  for (const [name, argv, expected] of [
    ["none", [], null], ["spaced", ["--model", "provider/a"], "provider/a"], ["equals", ["--model=provider/b"], "provider/b"],
    ["last", ["--model", "a", "--model=b"], "b"], ["missing", ["--model"], null],
    ["long flag", ["--model", "--safe"], null], ["short flag", ["--model", "-h"], null],
  ]) await t.test(name, () => assert.equal(explicitLaunchModel(argv), expected));
});

test("hasForwardedSettings: both spellings, and no other settings flag", () => {
  for (const argv of [["--settings", "x"], ["--safe", "--settings={}"]]) assert.equal(hasForwardedSettings(argv), true);
  for (const argv of [undefined, [], ["--managed-settings", "x"], ["--settingsx"]]) assert.equal(hasForwardedSettings(argv), false);
});

test("init captures launch and resumed fence; repeated completion sends exact agreed body", async (t) => {
  const w = await world(t); append(w.file, "B");
  const init = await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION, argv: ["--model", "provider/a"] });
  assert.equal(init.ready, true); assert.equal(w.posted.length, 1);
  assert.equal(fs.existsSync(path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json")), true, "writeSessionFileSync completes the claimed cursor write before ready");
  assert.deepEqual(w.posted[0].body, { instance: "test-instance", lifetime: w.env.AIFY_LIFETIME, harness: "claude", source: "launch", session: "", transcriptIdentity: null, endOffset: null, recordUuid: null, value: "provider/a" });
  await w.reporter.hook(w.payload("SessionStart")); assert.equal(w.posted.length, 1, "resumed history replayed");
  await w.switched(); await w.switched();
  assert.equal(w.posted.length, 3, "repeat A must not value-deduplicate");
  const bodies = w.posted.slice(1).map((r) => r.body);
  assert.equal(bodies[0].value, "provider/a"); assert.equal(bodies[1].value, "provider/a");
  assert.ok(bodies[1].endOffset > bodies[0].endOffset); assert.notEqual(bodies[1].recordUuid, bodies[0].recordUuid);
  assert.match(bodies[0].transcriptIdentity, /^[0-9a-f]{64}$/); assert.equal(bodies[0].session, SESSION);
  for (const p of w.posted) { assert.equal(p.options.redirect, "manual"); assert.equal(p.options.credentials, "omit"); assert.equal(p.url, "http://127.0.0.1:45678/agents/test-agent/model-selection"); assert.equal(Object.hasOwn(p.body, "firedAtUs"), false); }
});

test("a pathless SessionStart for the fenced resume skips only that trigger, never replays or rebinds", async t => {
  const w = await world(t); append(w.file, "B");
  await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION });
  const state = () => JSON.parse(fs.readFileSync(w.reporter.file, "utf8"));
  const before = state();
  assert.ok(before.cursor.identity && before.cursor.fence === fs.statSync(w.file).size && before.cursor.fence > 0);
  const start = { hook_event_name: "SessionStart", source: "resume", session_id: SESSION };
  await w.reporter.hook(start);
  const atStart = state();
  append(w.file, "A");
  await w.reporter.hook({ ...start, source: "startup", transcript_path: "" });
  await w.reporter.hook({ ...start, transcript_path: null });
  const beforeValid = state(), count = w.posted.length;
  await w.reporter.hook(w.payload("PostModelSwitch")); await w.reporter.finish();
  assert.deepEqual({ blocked: atStart.blocked, offset: atStart.cursor.offset, count, values: w.posted.map(p => p.body.value) },
    { blocked: false, offset: before.cursor.fence, count: 1, values: [null, "provider/a"] }, "incomplete startup poisoned the resume or reported without a path");
  assert.deepEqual(atStart, before); assert.deepEqual(beforeValid, before);
  assert.equal(w.posted[1].body.transcriptIdentity, before.cursor.identity);
  assert.equal(w.posted[1].body.endOffset, fs.statSync(w.file).size);
});

test("a resumed SessionStart with contrary identity permanently refuses even before the first pick", async t => {
  for (const change of [{ session_id: randomUUID(), transcript_path: null }, { transcript_path: path.join("other", `${SESSION}.jsonl`) }]) {
    const w = await world(t); append(w.file, "B");
    await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION });
    const before = JSON.parse(fs.readFileSync(w.reporter.file, "utf8"));
    const transcript_path = change.transcript_path && path.join(path.dirname(w.file), change.transcript_path);
    if (transcript_path) { fs.mkdirSync(path.dirname(transcript_path)); fs.copyFileSync(w.file, transcript_path); }
    await w.reporter.hook(w.payload("SessionStart", { source: "resume", ...change, transcript_path }));
    await w.switched(); await w.reporter.finish();
    assert.deepEqual(JSON.parse(fs.readFileSync(w.reporter.file, "utf8")), { ...before, blocked: true }, "conflicting session or path did not block the original cursor");
    assert.equal(w.posted.length, 1, "a later valid trigger or EXIT undid a switch refusal");
  }
});

// The native file can be created after fresh SessionStart; its absence is the zero-history witness.
test("fresh SessionStart binds an absent transcript at zero, then A and B are reported without a late EOF fence", async (t) => {
  const w = await world(t); fs.rmSync(path.dirname(path.dirname(w.file)), { recursive: true });
  await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] });
  await w.reporter.hook(w.payload("SessionStart"));
  fs.mkdirSync(path.dirname(w.file), { recursive: true }); append(w.file);
  await w.reporter.hook(w.payload()); append(w.file, "B"); await w.reporter.finish();
  assert.deepEqual(w.posted.slice(1).map((p) => p.body.value), ["provider/a", "provider/b"]);
  assert.ok(w.posted[2].body.endOffset > w.posted[1].body.endOffset);
});

test("fresh SessionStart with an existing file fences its history at the current length", async (t) => {
  const w = await world(t); append(w.file, "B");
  await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  await w.reporter.hook(w.payload()); assert.equal(w.posted.length, 1, "fresh existing history was replayed");
  append(w.file); await w.reporter.finish();
  assert.deepEqual(w.posted.map((p) => p.body.value), [null, "provider/a"]);
});

for (const argv of [["--resume", SESSION], ["-r", SESSION], ["--continue"], ["-c"], ["--session-id", SESSION]]) {
  test(`${argv[0]} with an absent transcript cannot acquire a zero fence`, async (t) => {
    const w = await world(t); fs.unlinkSync(w.file);
    await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: argv[0] === "--resume" ? SESSION : "", argv });
    await w.reporter.hook(w.payload("SessionStart", { source: "resume" })); append(w.file); await w.reporter.finish();
    assert.equal(w.posted.length, 1, "resumed/seeded history was reported as a fresh choice");
  });
}

test("SessionEnd and normal-exit drain find choices with no further prompt; they never replay the same position", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] });
  await w.reporter.hook(w.payload("SessionStart")); append(w.file);
  await w.reporter.hook(w.payload("SessionEnd")); assert.equal(w.posted.at(-1).body.value, "provider/a");
  const before = w.posted.length; await w.reporter.finish(); assert.equal(w.posted.length, before);
  append(w.file, "B"); await w.reporter.finish(); assert.equal(w.posted.at(-1).body.value, "provider/b");
});

test("unresolved advances a later no-write position; explicit Default is not launch null", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] });
  assert.equal(w.posted[0].body.value, null); await w.reporter.hook(w.payload("SessionStart"));
  await w.switched("unknown"); const unresolved = w.posted.at(-1).body;
  assert.equal(unresolved.value, null); assert.ok(unresolved.endOffset > 0);
  await w.switched("A (default)");
  assert.equal(w.posted.at(-1).body.value, ""); assert.ok(w.posted.at(-1).body.endOffset > unresolved.endOffset);
});

for (const argv of [["--settings", "operator.json"], ["--settings={}"], ["--fork-session"]]) {
  test(`${argv[0]} retains explicit launch reporting; settings warning belongs to the shell helper`, async (t) => {
    const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [...argv, "--model=provider/a"] });
    await w.reporter.hook(w.payload("SessionStart")); append(w.file); await w.reporter.hook(w.payload("SessionEnd")); await w.reporter.finish();
    assert.equal(w.posted.length, 1); assert.equal(w.posted[0].body.value, "provider/a");
    if (argv[0] === "--fork-session") { assert.equal(w.logs.length, 1); assert.match(w.logs[0], /disabled/); assert.equal(w.told.length, 1); }
    else assert.deepEqual(w.logs, [], 'the general settings warning must not be duplicated by the reporter');
  });
}

test("lost ownership cannot overwrite current cursor or publish a report", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  append(w.file); const file = path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json"), before = fs.readFileSync(file);
  w.lose(); await w.reporter.hook(w.payload()); assert.deepEqual(fs.readFileSync(file), before); assert.equal(w.posted.length, 1);
});

// State from the new lifetime is independently supplied; keeping the old lease PID must not let old hooks write it.
test("a foreign lifetime's persisted cursor is not overwritten by an old hook or EXIT drain", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const file = path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json");
  const state = JSON.parse(fs.readFileSync(file)); state.lifetime = randomUUID(); fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file); append(w.file);
  await w.reporter.hook(w.payload()); await w.reporter.finish();
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(w.posted.length, 1, "old lifetime sent a current completion");
});

test("a failed POST consumes its position, logs once and never queues or replays it", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  let attempts = 0; w.reporter.fetchImpl = async () => { attempts++; throw new Error("fixture transport failure"); };
  await w.switched(); await w.reporter.finish();
  assert.equal(attempts, 1); assert.equal(w.logs.length, 1); assert.match(w.logs[0], /failed; not queued or replayed/);
  assert.deepEqual(w.told, ['the model pick "A" was not saved for test-agent: aify-env did not answer. Pick it again'], "Claude hides the log of a hook, so the operator was told nothing");
});

test("a later native-session switch is blocked rather than rebound or scanned as a new lifetime", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const nextSession = randomUUID(), nextFile = path.join(path.dirname(w.file), `${nextSession}.jsonl`); fs.writeFileSync(nextFile, "{}\n");
  await w.reporter.hook(w.payload("SessionStart", { session_id: nextSession, transcript_path: nextFile, source: "resume" })); append(w.file);
  await w.reporter.hook(w.payload()); assert.equal(w.posted.length, 1);
});

// #40: hours of turns with no scan, then a switch. The same pick under the real 64 MiB bound is the positive control.
// Each switch must post its own pick at its absolute end; each EXIT drain after it must post nothing.
test("a pick behind more than 64 MiB of populated growth posts at its switch, nothing at EXIT, then the next pick once", async (t) => {
  for (const before of [1024 * 1024, 65 * 1024 * 1024]) {
    const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
    const seen = () => ({ posts: w.posted.length, value: w.posted.at(-1).body.value, endOffset: w.posted.at(-1).body.endOffset });
    fs.appendFileSync(w.file, filler(before, { session: SESSION })); append(w.file, "B");
    const atB = { posts: 2, value: "provider/b", endOffset: fs.statSync(w.file).size };
    await w.reporter.hook(w.payload("PostModelSwitch")); assert.deepEqual(seen(), atB, `${before} bytes: the switch did not post B`);
    await w.reporter.finish(); assert.deepEqual(seen(), atB, `${before} bytes: EXIT posted after B`);
    append(w.file);
    const atA = { posts: 3, value: "provider/a", endOffset: fs.statSync(w.file).size };
    await w.reporter.hook(w.payload("PostModelSwitch")); assert.deepEqual(seen(), atA, `${before} bytes: the switch did not post A`);
    await w.reporter.finish(); assert.deepEqual(seen(), atA, `${before} bytes: EXIT posted after A`);
    const skips = w.logs.filter((line) => /earlier bytes were not scanned/.test(line)).length;
    assert.deepEqual({ skips, other: w.logs.length - skips }, { skips: before > 64 * 1024 * 1024 ? 1 : 0, other: 0 }, `${before} bytes: logs`);
  }
});

async function launched(t, { argv = [], ...extra } = {}) {
  const w = await world(t, extra);
  await w.reporter.initialize({ claimedAgent: "test-agent", argv }); await w.reporter.hook(w.payload("SessionStart"));
  return { ...w, state: () => JSON.parse(fs.readFileSync(w.reporter.file, "utf8")), values: () => w.posted.slice(1).map((p) => p.body.value) };
}
const ONLY = "for this session only";
const notSaved = (label, why) => `the model pick "${label}" was not saved for test-agent: ${why}`;
const ASK = "Claude did not say which model that is. Type /model followed by the model's full name, for example /model claude-opus-5-6, and press Enter";

test("a switch saves the model its event names, listed or not, and Default as no model", async (t) => {
  const w = await launched(t);
  await w.switched("Anything at all", { model: "vendor/new-model[1m]" }); await w.switched("Opus", { model: "opus", typed: "opus" }); await w.switched("Opus 5.6 (default)", { model: null });
  await w.switched("Mine (default)", { model: "provider/mine" });
  assert.deepEqual({ values: w.values(), told: w.told, switches: w.state().switches }, { values: ["vendor/new-model[1m]", "opus", "", "provider/mine"], told: [], switches: {} });
});

test("a name the definition could not hold, or none, saves nothing and tells the operator once", async (t) => {
  const refused = "its name is not one an agent definition can hold";
  for (const [model, why] of [["", refused], [7, refused], ["a\u0007b", refused], ["\ud800", refused], [undefined, ASK]]) {
    const w = await launched(t); await w.switched("Odd", { model });
    for (let i = 0; i < 3; i++) assert.equal(await w.reporter.prompt(w.payload("UserPromptSubmit")), "");
    assert.deepEqual({ values: w.values(), told: w.told }, { values: [null], told: [notSaved("Odd", why)] }, JSON.stringify(model));
  }
  const w = await launched(t); await w.switched("Opus 5.6", { model: null }); assert.deepEqual({ values: w.values(), told: w.told.length }, { values: [null], told: 1 }, "null is Default only when Claude calls it that");
});

test("every name we would save, the definition store accepts", () => {
  const names = ["provider/a", "claude-opus-5-6[1m]", "a b", "", "a\nb", "\ud800", "x".repeat(5000), 7, null];
  const agent = (model) => ({ schemaVersion: 1, revision: 1, updatedAt: "2026-12-22T00:00:00Z", agent: { id: "a", model } });
  const stored = (model) => !definitionProblems(agent(model), "a").some((problem) => problem.startsWith("agent.model"));
  const ours = names.filter(modelNameValid); assert.deepEqual(ours.filter((name) => !stored(name)), []);
  assert.equal(ours.length, 4); assert.deepEqual([stored("\ud800"), stored(7)], [false, false], "control: the store's rule was reached");
});

// Saving the model already active sends no event. The last switch, made for this session only, named it.
test("a pick with no event saves the active model: the exact label of the last switch, never a similar one", async (t) => {
  const w = await launched(t), again = async (display) => { append(w.file, display, { typed: "" }); await w.reporter.prompt(w.payload("UserPromptSubmit")); return w.reporter.prompt(w.payload("UserPromptSubmit")); };
  await w.switched("Stub Two", { model: "stub/two", saved: ONLY }); await w.switched("Stub Two Plus", { model: "stub/two-plus", saved: ONLY }); assert.deepEqual(w.values(), []);
  assert.equal(await again("Stub Two Plus"), ""); assert.deepEqual(w.values(), ["stub/two-plus"]);
  assert.equal(await again("Stub Two"), notSaved("Stub Two", ASK)); assert.deepEqual(w.values(), ["stub/two-plus", null]);
  await w.switched("Stub Two", { model: "stub/two", saved: ONLY }); assert.equal(await again("Stub Two Plus"), notSaved("Stub Two Plus", ASK));
  assert.equal(await again("Stub Two"), ""); assert.deepEqual(w.values(), ["stub/two-plus", null, null, "stub/two"]);
  await w.switched("Stub Two", { model: 7, saved: ONLY }); assert.equal(await again("Stub Two"), notSaved("Stub Two", ASK), "the active model is no longer the one that label named");
});

test("a pick with no event and no known label goes by the name that was typed, or tells the operator what to type", async (t) => {
  const w = await launched(t), typed = async (display, words) => { append(w.file, display, { typed: words }); await w.reporter.prompt(w.payload("UserPromptSubmit")); return w.reporter.prompt(w.payload("UserPromptSubmit")); };
  assert.equal(await typed("Stub Two", "stub/two"), ""); assert.equal(await typed("Opus 5.6 (default)", "default"), ""); assert.equal(await typed("Opus 5.6 (default)", ""), "");
  assert.equal(await typed("Stub Two", ""), notSaved("Stub Two", ASK)); assert.equal(await typed("Stub Two", "Stub Two"), notSaved("Stub Two", ASK), "a label is not a name a launch can use");
  assert.deepEqual(w.values(), ["stub/two", "", "", null, null]);
});

test("two switches whose records are both there: each hook reports its own", async (t) => {
  const w = await launched(t), [first, second] = [randomUUID(), randomUUID()];
  append(w.file, "A", { promptId: first, typed: "" }); append(w.file, "B", { promptId: second, typed: "" });
  await w.reporter.hook(w.payload("PostModelSwitch", { prompt_id: first, requested_model: "provider/a" })); assert.deepEqual(w.values(), ["provider/a"]);
  await w.reporter.hook(w.payload("PostModelSwitch", { prompt_id: second, requested_model: "provider/b" })); assert.deepEqual(w.values(), ["provider/a", "provider/b"]); assert.deepEqual(w.told, []);
});

test("an event whose record never comes saves nothing, and stored events stay few", async (t) => {
  const w = await launched(t, { recordWaitMs: 1 });
  for (let i = 0; i < 12; i++) await w.reporter.hook(w.payload("PostModelSwitch", { prompt_id: randomUUID(), requested_model: "provider/a" }));
  await w.reporter.prompt(w.payload("UserPromptSubmit")); await w.reporter.finish();
  assert.deepEqual({ values: w.values(), stored: Object.keys(w.state().switches).length }, { values: [], stored: 8 });
});

test("a pick without a model found at SessionEnd, whose output Claude discards, is told by the EXIT drain instead", async (t) => {
  const w = await launched(t); append(w.file, "Unknown"); await w.reporter.hook(w.payload("SessionEnd"));
  assert.deepEqual({ told: w.told, logs: w.logs }, { told: [], logs: [] });
  await w.reporter.finish(); await w.reporter.finish();
  assert.deepEqual({ told: w.told, logs: w.logs, values: w.values() }, { told: [], logs: [notSaved("Unknown", ASK)], values: [null] });
});

const OFF = "model picks made in this session will not be saved for test-agent: ";
test("a session that cannot save picks says so when it starts, once, and a healthy or unclaimed one says nothing", async (t) => {
  const start = (w, more) => w.reporter.hook(w.payload("SessionStart", more));
  const unprepared = await world(t); await start(unprepared); assert.deepEqual(unprepared.told, [`${OFF}the launch could not prepare it. Restart the agent`]);
  await start(unprepared, { source: "clear" }); await start(unprepared, { source: "compact" }); assert.equal(unprepared.told.length, 1);
  const forked = await launched(t, { argv: ["--fork-session"] }); assert.deepEqual(forked.told, [`${OFF}it was started with --fork-session`]);
  const other = await launched(t); assert.deepEqual(other.told, [], "a healthy start");
  const session_id = randomUUID(), transcript_path = path.join(path.dirname(other.file), `${session_id}.jsonl`); fs.writeFileSync(transcript_path, "");
  for (let i = 0; i < 2; i++) await start(other, { session_id, transcript_path, source: "clear" });
  assert.deepEqual(other.told, [`${OFF}it is no longer the session the agent was launched with. Restart the agent`]);
  const unclaimed = await world(t); unclaimed.lose(); await start(unclaimed); assert.deepEqual(unclaimed.told, []);
});

// A session launched before this change, as two running agents were found: its launch ran out of time reading the picker.
test("a session whose stored picker is empty saves its next pick without a restart", async (t) => {
  const w = await launched(t); const { switches, active, ...old } = w.state();
  fs.writeFileSync(w.reporter.file, JSON.stringify({ ...old, catalog: { rows: [], problem: "managed settings cannot be read as a policy" }, picker: { ownSettings: "hooks.json", fixed: false } }));
  await w.switched("B"); append(w.file, "A"); await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.deepEqual(w.values(), ["provider/b", "provider/a"]);
});

// #40. Sessions launched before the change keep their prompt and stop registrations, and run this code after an update.
test("a prompt or stop reaching the switch hook does nothing; the folder's custody is judged at launch only", async (t) => {
  let folders = 0;
  const w = await world(t, { folder: async () => { folders++; const dir = path.join(w.home, ".aify", "sessions", "test-agent"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return { ok: true, dir }; } });
  await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const before = fs.readFileSync(w.reporter.file); append(w.file);
  for (const event of ["UserPromptSubmit", "Stop"]) assert.deepEqual(await w.reporter.hook(w.payload(event)), { posted: false });
  assert.deepEqual(fs.readFileSync(w.reporter.file), before, "a prompt or stop moved the cursor");
  await w.reporter.hook(w.payload("PostModelSwitch")); await w.reporter.finish();
  assert.deepEqual({ values: w.posted.map((p) => p.body.value), folders }, { values: [null, "provider/a"], folders: 1 });
});

test("a prompt reports a pick no event announced, once, whichever hook looks first", async (t) => {
  const w = await launched(t), prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit"));
  append(w.file, "B"); assert.equal(await prompt(), ""); assert.deepEqual(w.values(), ["provider/b"]);
  assert.equal(w.state().cursor.offset, fs.statSync(w.file).size); await prompt(); await w.reporter.hook(w.payload()); assert.equal(w.values().length, 1, "reported again");
  await w.switched("A"); await prompt(); assert.deepEqual(w.values(), ["provider/b", "provider/a"]);
  for (const event of ["Stop", "SessionStart", "PostModelSwitch"]) { append(w.file, "B"); assert.equal(await w.reporter.prompt(w.payload(event)), ""); }
  assert.equal(w.values().length, 2, "control: only a prompt is looked at");
});

test("a prompt with nothing new writes nothing; one with new lines and no pick moves on", async (t) => {
  const w = await launched(t), at = () => fs.statSync(w.reporter.file, { bigint: true }).mtimeNs, before = at();
  await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.equal(at(), before, "an unchanged transcript rewrote the state");
  fs.appendFileSync(w.file, "{}\n"); await w.reporter.prompt(w.payload("UserPromptSubmit"));
  assert.equal(w.state().cursor.offset, 3, "the next prompt would read these bytes again"); assert.equal(w.values().length, 0);
});

test("a prompt cut short after its report has consumed nothing, and the next one sends the same position", async (t) => {
  const w = await launched(t), send = w.reporter.fetchImpl; append(w.file, "B"); let sent; const reached = new Promise((resolve) => { sent = resolve; });
  w.reporter.fetchImpl = (...args) => { send(...args); sent(); return new Promise(() => {}); };
  w.reporter.prompt(w.payload("UserPromptSubmit")); await reached; assert.equal(w.state().cursor.offset, 0, "consumed before the report was answered");
  w.reporter.fetchImpl = send; await w.reporter.prompt(w.payload("UserPromptSubmit"));
  const [first, again] = w.posted.slice(1).map((p) => p.body); assert.deepEqual(again, first); assert.equal(w.state().cursor.offset, again.endOffset);
});

test("a pick another hook takes during a prompt's report is not taken back", async (t) => {
  const w = await launched(t), send = w.reporter.fetchImpl; append(w.file, "B"); let once = true;
  w.reporter.fetchImpl = async (...args) => { if (once) { once = false; await w.switched("A"); } return send(...args); };
  await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.equal(w.state().cursor.offset, fs.statSync(w.file).size, "the prompt moved the cursor back");
  const held = w.values(); await w.reporter.finish(); assert.deepEqual(w.values(), held);
});

test("a prompt that finds no Env leaves the pick for the next one; a refusal is an answer and takes it", async (t) => {
  const w = await launched(t), send = w.reporter.fetchImpl, prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit"));
  append(w.file, "B"); w.reporter.fetchImpl = async () => { throw new TypeError("fetch failed"); }; await prompt(); await prompt();
  assert.equal(w.state().cursor.offset, 0, "an unanswered report consumed the pick"); assert.equal(w.logs.length, 2); assert.match(w.logs[0], /the next prompt sends it again/);
  w.reporter.fetchImpl = send; await prompt(); assert.deepEqual(w.values(), ["provider/b"]);
  append(w.file, "A"); let refused = 0; w.reporter.fetchImpl = async () => { refused++; return { ok: false }; };
  assert.equal(await prompt(), notSaved("A", "aify-env refused it. Pick it again")); assert.equal(await prompt(), "");
  assert.deepEqual({ refused, offset: w.state().cursor.offset }, { refused: 1, offset: fs.statSync(w.file).size });
});

test("an unknown pick is told once even while no Env answers", async (t) => {
  const w = await launched(t), said = []; append(w.file, "Unknown"); w.reporter.fetchImpl = async () => { throw new TypeError("fetch failed"); };
  for (let i = 0; i < 4; i++) said.push(await w.reporter.prompt(w.payload("UserPromptSubmit"))); assert.deepEqual(said.map(Boolean), [false, true, false, false]);
});

// The holder died and its pid belongs to a later process: this one, which started long after the lock says it was taken.
test("a lock whose holder's pid was reused holds the hooks off, and the EXIT drain recovers it", async (t) => {
  const w = await launched(t), lock = `${w.reporter.file}.lock`; append(w.file, "B"); fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, atMs: 1000, nonce: "x" }));
  await w.reporter.hook(w.payload()); await assert.rejects(w.reporter.prompt(w.payload("UserPromptSubmit"))); assert.deepEqual(w.values(), []); assert.equal(fs.existsSync(lock), true, "control: the hooks could not tell");
  await w.reporter.finish(); assert.deepEqual(w.values(), ["provider/b"]); assert.equal(fs.existsSync(lock), false);
});

test("the first prompt to meet a pick without a model only notes it; the next tells the operator once", async (t) => {
  const w = await launched(t), prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit")); append(w.file, "Unknown");
  assert.equal(await prompt(), ""); assert.deepEqual({ values: w.values(), offset: w.state().cursor.offset }, { values: [], offset: 0 }, "the first prompt took the pick");
  assert.equal(await prompt(), notSaved("Unknown", ASK)); assert.equal(await prompt(), ""); assert.deepEqual(w.values(), [null]);
  append(w.file, "Unknown"); assert.equal(await prompt(), "", "a second pick of the same name is its own pick"); assert.equal(await prompt(), notSaved("Unknown", ASK));
});

test("a switch hook that starts late still saves the pick a prompt has noted, and a newer pick replaces it", async (t) => {
  const w = await launched(t), prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit")), prompt_id = randomUUID();
  append(w.file, "C", { promptId: prompt_id, typed: "" }); assert.equal(await prompt(), ""); await w.reporter.hook(w.payload("PostModelSwitch", { prompt_id, requested_model: "provider/c" }));
  assert.equal(await prompt(), ""); assert.deepEqual({ values: w.values(), told: w.told }, { values: ["provider/c"], told: [] });
  append(w.file, "Unknown"); await prompt(); append(w.file, "B"); assert.equal(await prompt(), ""); assert.deepEqual(w.values(), ["provider/c", "provider/b"]);
});

test("no claimed identity means no state creation or POST", async (t) => {
  const w = await world(t); const init = await w.reporter.initialize({ claimedAgent: "another-agent", argv: [] });
  assert.equal(init.ready, false); assert.equal(w.posted.length, 0); assert.equal(fs.existsSync(path.join(w.home, ".aify", "sessions")), false);
});

// Claude Code writes a switch's record while the PostModelSwitch hook runs. The hook must be running first here too.
const own = "99999999-8888-7777-6666-555555555555", ownEvent = { prompt_id: own, requested_model: "provider/b" };
const picked = { promptId: own, typed: "" };
const later = (ms, work) => new Promise((resolve) => setTimeout(() => { work(); resolve(); }, ms));
async function waited(t, records, { ms = 250, ...options } = {}) {
  const w = await launched(t, { recordWaitMs: undefined, ...options });
  const from = performance.now(), hook = w.reporter.hook(w.payload("PostModelSwitch", ownEvent));
  await later(ms, () => records(w)); await hook;
  return { ...w, took: Math.round(performance.now() - from) };
}
const EARLY = MODEL_RECORD_WAIT_MS - 400;

test("a switch saves its own pick when Claude writes the record after the hook has looked", async (t) => {
  const w = await waited(t, ({ file }) => append(file, "B", picked));
  assert.deepEqual(w.values(), ["provider/b"]); assert.ok(w.took < EARLY, `it waited ${w.took} ms past its record`);
});

test("a session-only switch ends the wait as soon as it is recorded, and saves nothing", async (t) => {
  const w = await waited(t, ({ file }) => append(file, "B", { ...picked, saved: ONLY }));
  assert.deepEqual(w.values(), []); assert.ok(w.took < EARLY, `it waited ${w.took} ms past its record`);
});

test("an earlier pick does not end the wait, and is reported unless the switch's own pick replaces it", async (t) => {
  for (const [saved, expected] of [[undefined, ["provider/b"]], [ONLY, ["provider/a"]]]) {
    const w = await waited(t, ({ file }) => { append(file, "A"); setTimeout(() => append(file, "B", { ...picked, saved }), 250); });
    await later(400, () => {}); assert.deepEqual(w.values(), expected, String(saved)); assert.ok(w.took >= 450 && w.took < EARLY, `${w.took} ms`);
  }
});

test("a switch waits with the cursor lock free", async (t) => {
  let held = null; const w = await waited(t, (at) => { held = fs.existsSync(`${at.reporter.file}.lock`); append(at.file, "B", picked); });
  assert.equal(held, false); assert.deepEqual(w.values(), ["provider/b"]);
});

// The prompt finishes before the watch can tell the hook of the change: nothing in it waits for more than a microtask.
test("a prompt that takes the pick while its hook still waits leaves nothing stored for it", async (t) => {
  const w = await waited(t, (at) => { append(at.file, "B", picked); at.reporter.prompt(at.payload("UserPromptSubmit")); }, { recordWaitMs: 700 });
  assert.deepEqual({ values: w.values(), switches: w.state().switches, waited: w.took >= 650 }, { values: ["provider/b"], switches: {}, waited: true });
});

test("a record later than the limit is left for the next prompt, which saves it", async (t) => {
  const w = await launched(t, { recordWaitMs: 100 }), switched = w.payload("PostModelSwitch", ownEvent);
  assert.deepEqual(await w.reporter.hook(switched), { posted: false }); append(w.file, "B", picked);
  assert.deepEqual(w.values(), []); await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.deepEqual(w.values(), ["provider/b"]);
});

test("only a switch waits: a session that starts or ends with nothing to read does not", async (t) => {
  const w = await launched(t, { recordWaitMs: undefined }), from = Date.now();
  for (const event of ["SessionStart", "SessionEnd"]) await w.reporter.hook(w.payload(event, { prompt_id: own }));
  await w.reporter.finish(); assert.ok(Date.now() - from < EARLY, `${Date.now() - from} ms`);
});

// Recorded from Claude Code 2.1.355: entering a git worktree renames the transcript into that folder's project, and the
// first event after a resume there names the folder the agent was started in, where there is no transcript.
const REPLACED = `${OFF}it is no longer the session the agent was launched with. Restart the agent`;
function worktree(w, name = "project--claude-worktrees-tree") {
  const file = path.join(path.dirname(path.dirname(w.file)), name, `${SESSION}.jsonl`); fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

test("a session that enters a worktree keeps saving its picks, under the identity Env holds, and so does one that leaves it", async (t) => {
  const w = await launched(t), moved = worktree(w), at = (event, file, more) => w.payload(event, { transcript_path: file, ...more });
  await w.switched("A"); fs.renameSync(w.file, moved);
  append(moved, "B"); assert.equal(await w.reporter.prompt(at("UserPromptSubmit", moved)), "");
  fs.renameSync(moved, w.file); append(w.file, "C", { typed: "provider/c" }); assert.equal(await w.reporter.prompt(at("UserPromptSubmit", w.file)), "");
  assert.deepEqual({ values: w.values(), told: w.told, blocked: w.state().blocked }, { values: ["provider/a", "provider/b", "provider/c"], told: [], blocked: false });
  assert.equal(new Set(w.posted.slice(1).map((p) => p.body.transcriptIdentity)).size, 1, "Env refuses a second identity in one launch");
});

test("a switch that is the first event after the move waits for its record at the new place", async (t) => {
  const w = await launched(t, { recordWaitMs: undefined }), moved = worktree(w); await w.switched("A"); fs.renameSync(w.file, moved);
  const from = Date.now(), hook = w.reporter.hook(w.payload("PostModelSwitch", { ...ownEvent, transcript_path: moved }));
  await later(250, () => append(moved, "B", picked)); await hook;
  assert.deepEqual(w.values(), ["provider/a", "provider/b"]); assert.ok(Date.now() - from < EARLY, "it did not see the record being written");
});

test("a fresh session whose first prompt enters a worktree, before anything was read, saves its first pick", async (t) => {
  const w = await world(t); fs.rmSync(w.file); await w.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const moved = worktree(w); append(moved, "B"); assert.equal(await w.reporter.prompt(w.payload("UserPromptSubmit", { transcript_path: moved })), "");
  assert.deepEqual(w.posted.slice(1).map((p) => p.body.value), ["provider/b"]); assert.deepEqual(w.told, []);
});

test("a session resumed in a worktree saves its picks, though its first event names a folder without the transcript", async (t) => {
  const w = await world(t), moved = worktree(w); append(w.file, "C"); fs.renameSync(w.file, moved);
  await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION, argv: [] });
  await w.reporter.hook(w.payload("SessionStart", { source: "resume" })); assert.deepEqual(w.told, []);
  append(moved, "B"); assert.equal(await w.reporter.prompt(w.payload("UserPromptSubmit", { transcript_path: moved })), "");
  assert.deepEqual(w.posted.slice(1).map((p) => p.body.value), ["provider/b"], "nothing saved, or the resumed history replayed");
});

test("another session, a new file in the transcript's place, and a copy beside it all stop saving and say so", async (t) => {
  const other = randomUUID();
  const cases = {
    "same file, other session": (w, moved) => { const file = path.join(path.dirname(moved), `${other}.jsonl`); fs.renameSync(w.file, file); return { session_id: other, transcript_path: file }; },
    "another session whose file is not there yet, as after /clear": (_w, moved) => ({ session_id: other, transcript_path: path.join(path.dirname(moved), `${other}.jsonl`) }),
    "new file, same session": (w, moved) => { fs.copyFileSync(w.file, moved); fs.rmSync(w.file); return { transcript_path: moved }; },
    "copy while the first is still there": (w, moved) => { fs.copyFileSync(w.file, moved); return { transcript_path: moved }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = await launched(t); await w.switched("A"); const now = change(w, worktree(w)); if (fs.existsSync(now.transcript_path)) append(now.transcript_path, "B");
    assert.equal(await w.reporter.prompt(w.payload("UserPromptSubmit", now)), REPLACED, name);
    await w.reporter.hook(w.payload("PostModelSwitch", now)); assert.deepEqual({ values: w.values(), blocked: w.state().blocked }, { values: ["provider/a"], blocked: true }, name);
  }
  const unread = await world(t); fs.rmSync(unread.file); await unread.reporter.initialize({ claimedAgent: "test-agent", argv: [] }); await unread.reporter.hook(unread.payload("SessionStart"));
  const beside = worktree(unread); append(unread.file, "A"); append(beside, "B");
  assert.equal(await unread.reporter.prompt(unread.payload("UserPromptSubmit", { transcript_path: beside })), REPLACED, "not read yet, but its own file is there");
});
