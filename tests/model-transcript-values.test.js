// The completion, not the next request or a switch hook, is the explicit-choice witness.
// Covers the picker/system shapes and where a pick's model comes from; the retained model-selection.test.js covers old typed pairing.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { confirmedModelCommands, resolvePicks, switchEvent } from "../lib/model-selection.mjs";

const SESSION = "11111111-2222-3333-4444-555555555555";
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function pair({ typed = "", display = "Model A", type = "user", version = "2.1.319", suffix = "", command = "model" } = {}) {
  const promptId = randomUUID();
  const first = { type, ...(type === "system" ? { subtype: "local_command" } : {}), uuid: randomUUID(), promptId,
    sessionId: SESSION, version, timestamp: "2026-11-06T18:00:00.000Z" };
  const second = { ...first, uuid: randomUUID(), parentUuid: first.uuid };
  const commandText = `<command-name>/${command}</command-name>\n <command-message>${command}</command-message>\n <command-args>${typed}</command-args>`;
  const stdout = `<local-command-stdout>Set model to \`${display}\` and saved as your default for new sessions${suffix}</local-command-stdout>`;
  if (type === "user") { first.message = { role: "user", content: commandText }; second.message = { role: "user", content: stdout }; }
  else { first.content = commandText; second.content = stdout; }
  return [first, second];
}
const saved = (rows) => confirmedModelCommands(jsonl(rows), { session: SESSION });
const values = (rows) => saved(rows).map((s) => s.display);
/** The last pick's model, given what switch events named and what the last switch left active. */
const model = (rows, switches = {}, active = null) => resolvePicks(saved(rows), switches, active).last.model;

for (const type of ["user", "system"]) {
  test(`${type}: an empty-argument picker completion is a witness, without a following request`, () => {
    assert.deepEqual(values(pair({ type })), ["Model A"]);
  });
}

test("same-model re-picks remain distinct completions, including a reassertion after an external edit", () => {
  const rows = [...pair(), ...pair()];
  assert.deepEqual(values(rows), ["Model A", "Model A"]);
  assert.deepEqual(saved(rows).map((s) => s.recordUuid), [rows[1].uuid, rows[3].uuid]);
});

test("A to B to A is native record order, not value deduplication or timestamp order", () => {
  const rows = [...pair(), ...pair({ display: "Model B" }), ...pair()];
  rows[5].timestamp = "2026-11-06T17:00:00.000Z";
  assert.deepEqual(values(rows), ["Model A", "Model B", "Model A"]);
});

test("switchEvent: the model by its prompt id, null as Default, and nothing without an id", () => {
  const prompt_id = randomUUID(), named = (requested_model) => switchEvent({ prompt_id, requested_model }).named;
  assert.deepEqual(switchEvent({ prompt_id, requested_model: "provider-a/model-a" }), { promptId: prompt_id, named: { model: "provider-a/model-a" } });
  assert.deepEqual(named(null), { model: "" });
  for (const unusable of [undefined, "", 7, {}, "a\nb"]) assert.deepEqual(Object.keys(named(unusable)), ["problem"], String(unusable));
  for (const payload of [undefined, {}, { prompt_id: "x", requested_model: "a" }]) assert.equal(switchEvent(payload), null);
});

test("resolvePicks: the event names the model, whatever the label or the typed words say", () => {
  const rows = pair({ typed: "opus" }), event = (value) => ({ [rows[0].promptId]: { model: value } });
  assert.equal(model(rows, event("provider-z/model-z"), { label: "Model A", model: "provider-a/model-a" }), "provider-z/model-z");
  assert.equal(model(rows, { [randomUUID()]: { model: "other" } }), "opus", "another prompt's event");
  assert.equal(resolvePicks([], event("provider-z/model-z"), null).last, null, "an event with no record saved something");
});

for (const typed of ["provider-a/model-a", "opus", "default"]) {
  test(`typed ${typed} with no event is saved as typed`, () => assert.equal(model(pair({ typed, type: "system" })), typed));
}
for (const typed of ["Model A", ""]) {
  test(`typed ${JSON.stringify(typed)} with no event is no model, and is not guessed from the label`, () => {
    const { last } = resolvePicks(saved(pair({ typed })), {}, null); assert.equal(last.model, undefined); assert.match(last.problem, /Type \/model/);
  });
}

test("Default is the empty string, picked or typed, unless the label is a custom model's", () => {
  const picked = pair({ display: "Model A (default)" });
  assert.equal(model(picked), ""); assert.equal(model(pair({ display: "Model A (default)", typed: "default" })), "");
  assert.equal(model(picked, { [picked[0].promptId]: { model: "a" } }), "a"); assert.equal(model(picked, {}, { label: "Model A (default)", model: "a" }), "a");
  assert.equal(model(pair({ display: "Model A (default)", typed: "sonnet" })), "sonnet", "only the word default is Default");
});

test("later main-thread request identity cannot change the selected value", () => {
  assert.deepEqual(values([...pair(), { type: "assistant", sessionId: SESSION, requestedModel: "provider-b/model-b", message: { model: "model-b" } }]), ["Model A"]);
});

for (const [name, change] of [
  ["cancel", (r) => { r.message.content = r.message.content.replace("Set model to", "Kept model as"); }],
  ["unquoted old era", (r) => { r.version = "2.1.220"; r.message.content = r.message.content.replaceAll("`", ""); }],
  ["meta", (r) => { r.isMeta = true; }],
  ["sidechain", (r) => { r.isSidechain = true; }],
  ["quoted prose", (r) => { r.message.content = "quoted: " + r.message.content; }],
  ["different native session", (r) => { r.sessionId = "other-session"; }],
  ["malformed native UUID", (r) => { r.uuid = "not-a-native-uuid"; }],
]) {
  test(`${name} is not a completion witness`, () => {
    const rows = pair({ typed: "provider-a/model-a" });
    change(rows[1]);
    assert.deepEqual(values(rows), []);
  });
}
for (const command of ["config", "fast"]) {
  test(`/${command} is not an approved /model witness`, () => {
    assert.deepEqual(values(pair({ command, typed: "provider-a/model-a" })), []);
  });
}

test("only the documented optional second line and SGR escapes are accepted", () => {
  const rows = pair({ suffix: '\u001b[2m\n  ANTHROPIC_MODEL is set to `another-model` — new sessions use that while it is set\u001b[22m' });
  assert.deepEqual(values(rows), ["Model A"]);
  assert.deepEqual(values(pair({ suffix: "\nnot a recognized confirmation tail" })), []);
});
