// Real parser/catalog/cursor -> exact POST capture. Env's own suite owns definition CAS/native-offset admission.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readModelCatalog } from "../lib/model-catalog.mjs";
import { MODEL_RECORD_WAIT_MS, ModelSelectionReporter, explicitLaunchModel } from "../lib/model-selection-reporter.mjs";
import { filler } from "./transcript-filler.mjs";

const SESSION = "11111111-2222-3333-4444-555555555555";
function append(file, display = "A", { promptId = randomUUID(), saved = "and saved as your default for new sessions" } = {}) {
  const command = { type: "user", version: "2.1.319", sessionId: SESSION, uuid: randomUUID(), promptId, timestamp: "2026-11-06T18:00:00.000Z",
    message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>" } };
  const done = { ...command, uuid: randomUUID(), parentUuid: command.uuid,
    message: { role: "user", content: `<local-command-stdout>Set model to \`${display}\` ${saved}</local-command-stdout>` } };
  fs.appendFileSync(file, JSON.stringify(command) + "\n" + JSON.stringify(done) + "\n");
}
async function world(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aify-model-report-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".claude"), project = path.join(root, "projects", "project"); fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ modelPicker: { replaceBuiltInOptions: true, options: [{ model: "provider/a", label: "A" }, { model: "provider/b", label: "B" }] } }));
  const own = path.join(home, "hooks.json"); fs.writeFileSync(own, JSON.stringify({ hooks: {} }));
  const file = path.join(project, `${SESSION}.jsonl`); fs.writeFileSync(file, "");
  const lifetime = randomUUID(); const env = { HOME: home, USERPROFILE: home, AIFY_AGENT_ID: "test-agent", AIFY_LIFETIME: lifetime, AIFY_ENV_INSTANCE: "test-instance", AIFY_AGENT_LEASE: String(process.pid) };
  const descriptors = path.join(home, ".aify", "env"); fs.mkdirSync(descriptors, { recursive: true });
  fs.writeFileSync(path.join(descriptors, "test-instance.json"), JSON.stringify({ instance: "test-instance", pid: process.pid, startedAt: new Date().toISOString(), url: "http://127.0.0.1:45678" }));
  const posted = [], logs = []; let owned = true;
  const fetchImpl = async (url, options) => { posted.push({ url: String(url), options, body: JSON.parse(options.body) }); return { ok: true }; };
  const reporter = new ModelSelectionReporter({ env, home, owns: () => owned, managed: null, fetchImpl, recordWaitMs: 50, log: (line) => logs.push(line),
    folder: async () => { const dir = path.join(home, ".aify", "sessions", "test-agent"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return { ok: true, dir }; }, ...extra });
  return { home, env, file, own, reporter, posted, logs, lose: () => { owned = false; }, payload: (event = "PostModelSwitch", more = {}) => ({ hook_event_name: event, session_id: SESSION, transcript_path: file, source: "startup", ...more }) };
}

// The launch report sees only the original argv, and must not turn a missing option value into a model.
test("original explicit model argument extraction keeps the last supplied value and rejects missing option values", async (t) => {
  for (const [name, argv, expected] of [
    ["none", [], null], ["spaced", ["--model", "provider/a"], "provider/a"], ["equals", ["--model=provider/b"], "provider/b"],
    ["last", ["--model", "a", "--model=b"], "b"], ["missing", ["--model"], null],
    ["long flag", ["--model", "--safe"], null], ["short flag", ["--model", "-h"], null],
  ]) await t.test(name, () => assert.equal(explicitLaunchModel(argv), expected));
});

test("init captures launch and resumed fence; repeated completion sends exact agreed body", async (t) => {
  const w = await world(t); append(w.file, "B");
  const init = await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION, ownSettings: w.own, argv: ["--model", "provider/a"] });
  assert.equal(init.ready, true); assert.equal(w.posted.length, 1);
  assert.equal(fs.existsSync(path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json")), true, "writeSessionFileSync completes the claimed cursor write before ready");
  assert.deepEqual(w.posted[0].body, { instance: "test-instance", lifetime: w.env.AIFY_LIFETIME, harness: "claude", source: "launch", session: "", transcriptIdentity: null, endOffset: null, recordUuid: null, value: "provider/a" });
  await w.reporter.hook(w.payload("SessionStart")); assert.equal(w.posted.length, 1, "resumed history replayed");
  append(w.file); await w.reporter.hook(w.payload()); append(w.file); await w.reporter.hook(w.payload());
  assert.equal(w.posted.length, 3, "repeat A must not value-deduplicate");
  const bodies = w.posted.slice(1).map((r) => r.body);
  assert.equal(bodies[0].value, "provider/a"); assert.equal(bodies[1].value, "provider/a");
  assert.ok(bodies[1].endOffset > bodies[0].endOffset); assert.notEqual(bodies[1].recordUuid, bodies[0].recordUuid);
  assert.match(bodies[0].transcriptIdentity, /^[0-9a-f]{64}$/); assert.equal(bodies[0].session, SESSION);
  for (const p of w.posted) { assert.equal(p.options.redirect, "manual"); assert.equal(p.options.credentials, "omit"); assert.equal(p.url, "http://127.0.0.1:45678/agents/test-agent/model-selection"); assert.equal(Object.hasOwn(p.body, "firedAtUs"), false); }
});

test("a pathless SessionStart for the fenced resume skips only that trigger, never replays or rebinds", async t => {
  const w = await world(t); append(w.file, "B");
  await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION, ownSettings: w.own });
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
    await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: SESSION, ownSettings: w.own });
    const before = JSON.parse(fs.readFileSync(w.reporter.file, "utf8"));
    const transcript_path = change.transcript_path && path.join(path.dirname(w.file), change.transcript_path);
    await w.reporter.hook(w.payload("SessionStart", { source: "resume", ...change, transcript_path }));
    append(w.file); await w.reporter.hook(w.payload()); await w.reporter.finish();
    assert.deepEqual(JSON.parse(fs.readFileSync(w.reporter.file, "utf8")), { ...before, blocked: true }, "conflicting session or path did not block the original cursor");
    assert.equal(w.posted.length, 1, "a later valid trigger or EXIT undid a switch refusal");
  }
});

// The native file can be created after fresh SessionStart; its absence is the zero-history witness.
test("fresh SessionStart binds an absent transcript at zero, then A and B are reported without a late EOF fence", async (t) => {
  const w = await world(t); fs.rmSync(path.dirname(path.dirname(w.file)), { recursive: true });
  await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] });
  await w.reporter.hook(w.payload("SessionStart"));
  fs.mkdirSync(path.dirname(w.file), { recursive: true }); append(w.file);
  await w.reporter.hook(w.payload()); append(w.file, "B"); await w.reporter.finish();
  assert.deepEqual(w.posted.slice(1).map((p) => p.body.value), ["provider/a", "provider/b"]);
  assert.ok(w.posted[2].body.endOffset > w.posted[1].body.endOffset);
});

test("fresh SessionStart with an existing file fences its history at the current length", async (t) => {
  const w = await world(t); append(w.file, "B");
  await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  await w.reporter.hook(w.payload()); assert.equal(w.posted.length, 1, "fresh existing history was replayed");
  append(w.file); await w.reporter.finish();
  assert.deepEqual(w.posted.map((p) => p.body.value), [null, "provider/a"]);
});

for (const argv of [["--resume", SESSION], ["-r", SESSION], ["--continue"], ["-c"], ["--session-id", SESSION]]) {
  test(`${argv[0]} with an absent transcript cannot acquire a zero fence`, async (t) => {
    const w = await world(t); fs.unlinkSync(w.file);
    await w.reporter.initialize({ claimedAgent: "test-agent", resumeId: argv[0] === "--resume" ? SESSION : "", ownSettings: w.own, argv });
    await w.reporter.hook(w.payload("SessionStart", { source: "resume" })); append(w.file); await w.reporter.finish();
    assert.equal(w.posted.length, 1, "resumed/seeded history was reported as a fresh choice");
  });
}

test("SessionEnd and normal-exit drain find choices with no further prompt; they never replay the same position", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] });
  await w.reporter.hook(w.payload("SessionStart")); append(w.file);
  await w.reporter.hook(w.payload("SessionEnd")); assert.equal(w.posted.at(-1).body.value, "provider/a");
  const before = w.posted.length; await w.reporter.finish(); assert.equal(w.posted.length, before);
  append(w.file, "B"); await w.reporter.finish(); assert.equal(w.posted.at(-1).body.value, "provider/b");
});

test("unresolved advances a later no-write position; explicit Default is not launch null", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] });
  assert.equal(w.posted[0].body.value, null); await w.reporter.hook(w.payload("SessionStart"));
  append(w.file, "unknown"); await w.reporter.hook(w.payload()); const unresolved = w.posted.at(-1).body;
  assert.equal(unresolved.value, null); assert.ok(unresolved.endOffset > 0);
  append(w.file, "A (default)"); await w.reporter.hook(w.payload());
  assert.equal(w.posted.at(-1).body.value, ""); assert.ok(w.posted.at(-1).body.endOffset > unresolved.endOffset);
});

for (const argv of [["--settings", "operator.json"], ["--settings={}"], ["--fork-session"]]) {
  test(`${argv[0]} retains explicit launch reporting; settings warning belongs to the shell helper`, async (t) => {
    const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [...argv, "--model=provider/a"] });
    await w.reporter.hook(w.payload("SessionStart")); append(w.file); await w.reporter.hook(w.payload("SessionEnd")); await w.reporter.finish();
    assert.equal(w.posted.length, 1); assert.equal(w.posted[0].body.value, "provider/a");
    if (argv[0] === "--fork-session") { assert.equal(w.logs.length, 1); assert.match(w.logs[0], /disabled/); }
    else assert.deepEqual(w.logs, [], 'the general settings warning must not be duplicated by the reporter');
  });
}

test("lost ownership cannot overwrite current cursor or publish a report", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  append(w.file); const file = path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json"), before = fs.readFileSync(file);
  w.lose(); await w.reporter.hook(w.payload()); assert.deepEqual(fs.readFileSync(file), before); assert.equal(w.posted.length, 1);
});

// State from the new lifetime is independently supplied; keeping the old lease PID must not let old hooks write it.
test("a foreign lifetime's persisted cursor is not overwritten by an old hook or EXIT drain", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const file = path.join(w.home, ".aify", "sessions", "test-agent", "model-selection.json");
  const state = JSON.parse(fs.readFileSync(file)); state.lifetime = randomUUID(); fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file); append(w.file);
  await w.reporter.hook(w.payload()); await w.reporter.finish();
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(w.posted.length, 1, "old lifetime sent a current completion");
});

test("a failed POST consumes its position, logs once and never queues or replays it", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  let attempts = 0; w.reporter.fetchImpl = async () => { attempts++; throw new Error("fixture transport failure"); };
  append(w.file); await w.reporter.hook(w.payload()); await w.reporter.finish();
  assert.equal(attempts, 1); assert.equal(w.logs.length, 1); assert.match(w.logs[0], /failed; not queued or replayed/);
});

test("a later native-session switch is blocked rather than rebound or scanned as a new lifetime", async (t) => {
  const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
  const nextSession = randomUUID(), nextFile = path.join(path.dirname(w.file), `${nextSession}.jsonl`); fs.writeFileSync(nextFile, "{}\n");
  await w.reporter.hook(w.payload("SessionStart", { session_id: nextSession, transcript_path: nextFile, source: "resume" })); append(w.file);
  await w.reporter.hook(w.payload()); assert.equal(w.posted.length, 1);
});

// #40: hours of turns with no scan, then a switch. The same pick under the real 64 MiB bound is the positive control.
// Each switch must post its own pick at its absolute end; each EXIT drain after it must post nothing.
test("a pick behind more than 64 MiB of populated growth posts at its switch, nothing at EXIT, then the next pick once", async (t) => {
  for (const before of [1024 * 1024, 65 * 1024 * 1024]) {
    const w = await world(t); await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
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

// A pick the launch's picker does not know. `reads` wraps the real reader, so a count is a count of real picker reads.
const ROWS = [{ model: "provider/a", label: "A" }, { model: "provider/b", label: "B" }];
async function launched(t, { argv = [], during = () => {}, ...extra } = {}) {
  const told = [], reads = [];
  const w = await world(t, { tell: (line) => told.push(line), readCatalog: (options) => { reads.push(options); if (reads.length > 1) during(w); return readModelCatalog(options); }, ...extra });
  await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv }); await w.reporter.hook(w.payload("SessionStart"));
  const settings = path.join(w.home, ".claude", "settings.json");
  return { ...w, told, reads, state: () => JSON.parse(fs.readFileSync(w.reporter.file, "utf8")), values: () => w.posted.slice(1).map((p) => p.body.value),
    picker: (options) => fs.writeFileSync(settings, typeof options === "string" ? options : JSON.stringify({ modelPicker: { replaceBuiltInOptions: true, options } })) };
}

test("a picker row added after launch is saved, and stored so that its next pick reads nothing", async (t) => {
  const w = await launched(t); w.picker([...ROWS, { model: "provider/c", label: "C" }]);
  append(w.file, "C"); await w.reporter.hook(w.payload("PostModelSwitch"));
  assert.deepEqual(w.values(), ["provider/c"], "the pick of a row added after launch was lost");
  assert.equal(w.reads.length, 2, "launch and one re-read"); assert.equal(w.state().catalog.rows.at(-1).model, "provider/c");
  append(w.file, "C"); await w.reporter.hook(w.payload()); assert.deepEqual(w.values(), ["provider/c", "provider/c"]);
  assert.deepEqual({ reads: w.reads.length, told: w.told, logs: w.logs }, { reads: 2, told: [], logs: [] });
});

test("a pick the stored picker resolves, and a trigger with no pick, never read the picker again", async (t) => {
  const w = await launched(t); w.picker([{ model: "provider/changed", label: "A" }]);
  for (const display of ["A", "B", "A (default)"]) { append(w.file, display); await w.reporter.hook(w.payload("PostModelSwitch")); await w.reporter.prompt(w.payload("UserPromptSubmit")); }
  await w.reporter.hook(w.payload("SessionEnd")); await w.reporter.finish();
  assert.deepEqual(w.values(), ["provider/a", "provider/b", ""]); assert.equal(w.reads.length, 1, "only the launch may read the picker");
});

test("a pick that is still unknown saves nothing and is told once per pick, not on every prompt", async (t) => {
  const w = await launched(t); append(w.file, "Unknown"); await w.reporter.hook(w.payload("PostModelSwitch"));
  for (let i = 0; i < 3; i++) assert.equal(await w.reporter.prompt(w.payload("UserPromptSubmit")), "");
  const line = 'the model pick "Unknown" was not saved for test-agent: the model picker has no such entry';
  assert.deepEqual({ values: w.values(), told: w.told, reads: w.reads.length }, { values: [null], told: [line], reads: 2 });
  append(w.file, "Unknown"); await w.reporter.hook(w.payload()); assert.deepEqual(w.told, [line, line], "a second pick is its own loss");
});

for (const [name, now, problem] of [["half-written", '{"modelPicker":', /unreadable/], ["ambiguous", [{ model: "x", label: "C" }, { model: "y", label: "C" }], /ambiguous/]]) {
  test(`a re-read that finds a ${name} picker saves nothing, says why, and keeps the launch's rows`, async (t) => {
    const w = await launched(t); w.picker(now); append(w.file, "C"); await w.reporter.hook(w.payload());
    assert.deepEqual(w.values(), [null]); assert.equal(w.told.length, 1); assert.match(w.told[0], problem);
    append(w.file, "A"); await w.reporter.hook(w.payload());
    assert.deepEqual({ values: w.values(), reads: w.reads.length }, { values: [null, "provider/a"], reads: 2 }, "a failed re-read replaced the good rows");
  });
}

test("the picker is read again with the cursor lock free, and a newer pick made meanwhile is the one reported", async (t) => {
  let locked;
  const w = await launched(t, { during: (at) => { locked = fs.existsSync(`${at.reporter.file}.lock`); append(at.file, "B"); } });
  append(w.file, "Unknown"); await w.reporter.hook(w.payload());
  assert.equal(locked, false, "other hooks wait 300 ms for this lock; a registry read can take 2 s");
  assert.deepEqual({ values: w.values(), told: w.told }, { values: ["provider/b"], told: [] });
});

test("a picker fixed at launch is not read again: a forwarded managed one tells its line, forwarded --settings stays disabled", async (t) => {
  const managed = await launched(t, { argv: ["--managed-settings", JSON.stringify({ modelPicker: { replaceBuiltInOptions: true, options: ROWS } })] });
  managed.picker([...ROWS, { model: "provider/c", label: "C" }]); append(managed.file, "C"); await managed.reporter.hook(managed.payload());
  assert.deepEqual({ values: managed.values(), reads: managed.reads.length, told: managed.told.length }, { values: [null], reads: 1, told: 1 });
  assert.match(managed.told[0], /command line/);
  const own = await launched(t, { argv: ["--settings", "operator.json"] });
  own.picker([...ROWS, { model: "provider/c", label: "C" }]); append(own.file, "C"); await own.reporter.hook(own.payload()); await own.reporter.finish();
  assert.deepEqual({ values: own.values(), reads: own.reads.length, told: own.told, logs: own.logs }, { values: [], reads: 0, told: [], logs: [] });
});

test("an unknown pick found at SessionEnd, whose output Claude discards, is told by the EXIT drain instead", async (t) => {
  const w = await launched(t); append(w.file, "Unknown"); await w.reporter.hook(w.payload("SessionEnd"));
  assert.deepEqual({ told: w.told, logs: w.logs, reads: w.reads.length }, { told: [], logs: [], reads: 1 });
  await w.reporter.finish(); await w.reporter.finish();
  assert.deepEqual({ told: w.told, logs: w.logs.length, values: w.values() }, { told: [], logs: 1, values: [null] }); assert.match(w.logs[0], /"Unknown" was not saved/);
});

test("a session whose launch did not record how to read its picker says so instead of guessing", async (t) => {
  const w = await launched(t); const { picker, ...old } = w.state(); assert.ok(picker); fs.writeFileSync(w.reporter.file, JSON.stringify(old));
  w.picker([...ROWS, { model: "provider/c", label: "C" }]); append(w.file, "C"); await w.reporter.hook(w.payload());
  assert.deepEqual({ values: w.values(), reads: w.reads.length, told: w.told.length }, { values: [null], reads: 1, told: 1 }); assert.match(w.told[0], /restart the agent/);
});

// #40. Sessions launched before the change keep their prompt and stop registrations, and run this code after an update.
test("a prompt or stop reaching the switch hook does nothing; the folder's custody is judged at launch only", async (t) => {
  let folders = 0;
  const w = await world(t, { folder: async () => { folders++; const dir = path.join(w.home, ".aify", "sessions", "test-agent"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return { ok: true, dir }; } });
  await w.reporter.initialize({ claimedAgent: "test-agent", ownSettings: w.own, argv: [] }); await w.reporter.hook(w.payload("SessionStart"));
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
  append(w.file, "A"); await w.reporter.hook(w.payload()); await prompt(); assert.deepEqual(w.values(), ["provider/b", "provider/a"]);
  for (const event of ["Stop", "SessionStart", "PostModelSwitch"]) { append(w.file, "B"); assert.equal(await w.reporter.prompt(w.payload(event)), ""); }
  assert.equal(w.values().length, 2, "control: only a prompt is looked at"); assert.equal(w.reads.length, 1);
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
  w.reporter.fetchImpl = async (...args) => { if (once) { once = false; append(w.file, "A"); await w.reporter.hook(w.payload()); } return send(...args); };
  await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.equal(w.state().cursor.offset, fs.statSync(w.file).size, "the prompt moved the cursor back");
  const held = w.values(); await w.reporter.finish(); assert.deepEqual(w.values(), held);
});

test("a prompt that finds no Env leaves the pick for the next one; a refusal is an answer and takes it", async (t) => {
  const w = await launched(t), send = w.reporter.fetchImpl, prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit"));
  append(w.file, "B"); w.reporter.fetchImpl = async () => { throw new TypeError("fetch failed"); }; await prompt(); await prompt();
  assert.equal(w.state().cursor.offset, 0, "an unanswered report consumed the pick"); assert.equal(w.logs.length, 2); assert.match(w.logs[0], /the next prompt sends it again/);
  w.reporter.fetchImpl = send; await prompt(); assert.deepEqual(w.values(), ["provider/b"]);
  append(w.file, "A"); let refused = 0; w.reporter.fetchImpl = async () => { refused++; return { ok: false }; }; await prompt(); await prompt();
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

test("the first prompt to meet an unknown pick only notes it; the next tells the operator once, and neither reads the picker", async (t) => {
  const w = await launched(t), prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit")); append(w.file, "Unknown");
  assert.equal(await prompt(), ""); assert.deepEqual({ values: w.values(), offset: w.state().cursor.offset }, { values: [], offset: 0 }, "the first prompt took the pick");
  assert.match(await prompt(), /^the model pick "Unknown" was not saved for test-agent: it is not in the model picker this session knows\. Switch to another model and pick it again/);
  assert.equal(await prompt(), ""); assert.deepEqual({ values: w.values(), reads: w.reads.length }, { values: [null], reads: 1 });
  append(w.file, "Unknown"); assert.equal(await prompt(), "", "a second pick of the same name is its own pick"); assert.match(await prompt(), /not saved/);
});

test("the switch hook still saves a pick a prompt has noted, and a newer pick replaces it", async (t) => {
  const w = await launched(t), prompt = () => w.reporter.prompt(w.payload("UserPromptSubmit"));
  append(w.file, "C"); await prompt(); w.picker([...ROWS, { model: "provider/c", label: "C" }]); await w.reporter.hook(w.payload("PostModelSwitch"));
  assert.equal(await prompt(), ""); assert.deepEqual({ values: w.values(), told: w.told }, { values: ["provider/c"], told: [] });
  append(w.file, "Unknown"); await prompt(); append(w.file, "B"); assert.equal(await prompt(), ""); assert.deepEqual(w.values(), ["provider/c", "provider/b"]);
});

test("no claimed identity means no state creation or POST", async (t) => {
  const w = await world(t); const init = await w.reporter.initialize({ claimedAgent: "another-agent", ownSettings: w.own, argv: [] });
  assert.equal(init.ready, false); assert.equal(w.posted.length, 0); assert.equal(fs.existsSync(path.join(w.home, ".aify", "sessions")), false);
});

// Claude Code writes a switch's record while the PostModelSwitch hook runs. The hook must be running first here too.
const own = "99999999-8888-7777-6666-555555555555", ONLY = "for this session only";
const later = (ms, work) => new Promise((resolve) => setTimeout(() => { work(); resolve(); }, ms));
async function waited(t, records, { ms = 250, ...options } = {}) {
  const w = await launched(t, { recordWaitMs: undefined, ...options });
  const from = Date.now(), hook = w.reporter.hook(w.payload("PostModelSwitch", { prompt_id: own }));
  await later(ms, () => records(w)); await hook;
  return { ...w, took: Date.now() - from };
}
const EARLY = MODEL_RECORD_WAIT_MS - 400;

test("a switch saves its own pick when Claude writes the record after the hook has looked", async (t) => {
  const w = await waited(t, ({ file }) => append(file, "B", { promptId: own }));
  assert.deepEqual(w.values(), ["provider/b"]); assert.ok(w.took < EARLY, `it waited ${w.took} ms past its record`);
});

test("a session-only switch ends the wait as soon as it is recorded, and saves nothing", async (t) => {
  const w = await waited(t, ({ file }) => append(file, "B", { promptId: own, saved: ONLY }));
  assert.deepEqual(w.values(), []); assert.ok(w.took < EARLY, `it waited ${w.took} ms past its record`);
});

test("an earlier pick does not end the wait, and is reported unless the switch's own pick replaces it", async (t) => {
  for (const [saved, expected] of [[undefined, ["provider/b"]], [ONLY, ["provider/a"]]]) {
    const w = await waited(t, ({ file }) => { append(file, "A"); setTimeout(() => append(file, "B", { promptId: own, saved }), 250); });
    await later(400, () => {}); assert.deepEqual(w.values(), expected, String(saved)); assert.ok(w.took >= 450 && w.took < EARLY, `${w.took} ms`);
  }
});

test("a switch waits with the cursor lock free", async (t) => {
  let held = null; const w = await waited(t, (at) => { held = fs.existsSync(`${at.reporter.file}.lock`); append(at.file, "B", { promptId: own }); });
  assert.equal(held, false); assert.deepEqual(w.values(), ["provider/b"]);
});

test("a record later than the limit is left for the next prompt, which saves it", async (t) => {
  const w = await launched(t, { recordWaitMs: 100 }), switched = w.payload("PostModelSwitch", { prompt_id: own });
  assert.deepEqual(await w.reporter.hook(switched), { posted: false }); append(w.file, "B", { promptId: own });
  assert.deepEqual(w.values(), []); await w.reporter.prompt(w.payload("UserPromptSubmit")); assert.deepEqual(w.values(), ["provider/b"]);
});

test("only a switch waits: a session that starts or ends with nothing to read does not", async (t) => {
  const w = await launched(t, { recordWaitMs: undefined }), from = Date.now();
  for (const event of ["SessionStart", "SessionEnd"]) await w.reporter.hook(w.payload(event, { prompt_id: own }));
  await w.reporter.finish(); assert.ok(Date.now() - from < EARLY, `${Date.now() - from} ms`);
});
