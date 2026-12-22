// Native positions/fences, not hook timing, preserve repeat choices and prevent resume-history replay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TranscriptCursor } from "../lib/model-transcript-cursor.mjs";
import { exactFiller, filler } from "./transcript-filler.mjs";

const SESSION = "11111111-2222-3333-4444-555555555555";
function choice(display = "A") {
  const command = { type: "user", version: "2.1.319", sessionId: SESSION, uuid: randomUUID(), promptId: randomUUID(), timestamp: "2026-11-06T18:00:00.000Z",
    message: { role: "user", content: "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>" } };
  const done = { ...command, uuid: randomUUID(), parentUuid: command.uuid,
    message: { role: "user", content: `<local-command-stdout>Set model to \`${display}\` and saved as your default for new sessions</local-command-stdout>` } };
  return { command, done, text: JSON.stringify(command) + "\n" + JSON.stringify(done) + "\n" };
}
function fixture(t, old = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-model-cursor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, `${SESSION}.jsonl`); fs.writeFileSync(file, old);
  return { dir, file, captured: TranscriptCursor.capture({ file, session: SESSION }) };
}
/** One scan, with the last saved pick among its outcomes as `selection`. */
function scan(state, options = {}) {
  const result = new TranscriptCursor(state).scan(options);
  return { ...result, selection: result.outcomes.filter((outcome) => outcome.saved).at(-1) ?? null };
}

test("resumed historical choices are fenced before new runtime input", (t) => {
  const old = choice("B"); const f = fixture(t, old.text);
  const empty = scan(f.captured.state);
  assert.equal(empty.problem, ""); assert.equal(empty.selection, null);
  const fresh = choice("A"); fs.appendFileSync(f.file, fresh.text);
  const result = scan(empty.state);
  assert.equal(result.selection.display, "A");
  assert.equal(result.selection.endOffset, Buffer.byteLength(old.text + fresh.text));
  assert.equal(result.selection.recordUuid, fresh.done.uuid);
});

test("repeat A, A to B to A and unresolved each retain their later native positions", (t) => {
  const f = fixture(t); let state = f.captured.state; const positions = [];
  for (const display of ["A", "A", "B", "A", "unknown"]) {
    fs.appendFileSync(f.file, choice(display).text);
    const result = scan(state); assert.equal(result.problem, "");
    positions.push(result.selection.endOffset); assert.equal(result.selection.display, display);
    state = result.state;
  }
  assert.equal(new Set(positions).size, 5);
  assert.ok(positions.every((p, i) => i === 0 || p > positions[i - 1]));
  assert.equal(scan(state).selection, null, "unchanged transcript was replayed");
});

test("one scan returns the latest native completion, even with no request between choices", (t) => {
  const f = fixture(t); fs.appendFileSync(f.file, choice("A").text + choice("B").text + choice("A").text);
  const result = scan(f.captured.state);
  assert.equal(result.selection.display, "A"); assert.equal(result.selection.endOffset, fs.statSync(f.file).size);
});

test("command/confirmation split across scans keeps its exact pairing (modelCommandStep)", (t) => {
  const f = fixture(t); const selected = choice();
  fs.appendFileSync(f.file, JSON.stringify(selected.command) + "\n");
  const first = scan(f.captured.state); assert.equal(first.selection, null);
  fs.appendFileSync(f.file, JSON.stringify(selected.done) + "\n");
  const second = scan(first.state);
  assert.equal(second.selection.recordUuid, selected.done.uuid);
});

test("an incomplete new record waits for its newline", (t) => {
  const f = fixture(t); const selected = choice(); const complete = JSON.stringify(selected.done);
  fs.appendFileSync(f.file, JSON.stringify(selected.command) + "\n" + complete.slice(0, 50));
  const first = scan(f.captured.state); assert.equal(first.selection, null);
  fs.appendFileSync(f.file, complete.slice(50) + "\n");
  assert.equal(scan(first.state).selection.recordUuid, selected.done.uuid);
});

test("a partial record present before launch never becomes a postlaunch choice", (t) => {
  const selected = choice(); const line = JSON.stringify(selected.command); const f = fixture(t, line.slice(0, 60));
  fs.appendFileSync(f.file, line.slice(60) + "\n" + JSON.stringify(selected.done) + "\n");
  const result = scan(f.captured.state); assert.equal(result.selection, null);
  fs.appendFileSync(f.file, choice("B").text);
  assert.equal(scan(result.state).selection.display, "B", "skipping old partial history blocked new useful work");
});

for (const kind of ["truncate", "replace", "rewrite anchor"]) {
  test(`${kind}: refuse discontinuity, do not reset to zero or advance state`, (t) => {
    const f = fixture(t, choice().text); const before = JSON.stringify(f.captured.state);
    if (kind === "truncate") fs.writeFileSync(f.file, "");
    if (kind === "replace") { fs.renameSync(f.file, f.file + ".old"); fs.writeFileSync(f.file, choice("B").text); }
    if (kind === "rewrite anchor") { const data = fs.readFileSync(f.file); data[data.length - 2] = 32; fs.writeFileSync(f.file, data); }
    const result = scan(f.captured.state);
    assert.notEqual(result.problem, ""); assert.equal(result.selection, null);
    assert.equal(JSON.stringify(f.captured.state), before, "reader mutated the caller's cursor");
  });
}

// A persisted fence must be a real native position; comparison with undefined/NaN must not admit replay.
for (const fence of [undefined, Number.NaN, 0.5]) {
  test(`unsafe persisted fence ${String(fence)} refuses without advancing`, (t) => {
    const f = fixture(t, "{}\n"); const state = { ...f.captured.state, fence };
    fs.appendFileSync(f.file, choice().text);
    const result = scan(state);
    assert.match(result.problem, /invalid cursor/); assert.equal(result.selection, null); assert.deepEqual(result.state, state);
  });
}

// #40: with no scan on prompts, a switch can follow far more growth than one bounded read. W stands in for 64 MiB here;
// model-selection-reporter.test.js crosses the real bound once.
const W = 64 * 1024;
const tail = (state) => scan(state, { maxBytes: W });
const grow = (bytes, options = {}) => filler(bytes, { session: SESSION, ...options });

test("the same pair is found inside and beyond the bound, at absolute positions, and never replayed", (t) => {
  for (const before of [W / 4, 5 * W]) {
    const f = fixture(t, grow(3000, { seed: 7 })), pick = choice("B");
    fs.appendFileSync(f.file, grow(before) + pick.text);
    const size = fs.statSync(f.file).size, result = tail(f.captured.state);
    assert.deepEqual({ problem: result.problem, skipped: result.skipped > 0, value: result.selection?.display, uuid: result.selection?.recordUuid,
      end: result.selection?.endOffset, identity: result.selection?.transcriptIdentity, offset: result.state.offset },
    { problem: "", skipped: before > W, value: "B", uuid: pick.done.uuid, end: size, identity: f.captured.state.identity, offset: size }, `${before} bytes before the pick`);
    assert.equal(tail(result.state).selection, null, "an unchanged transcript was replayed");
  }
});

test("a gap of exactly the bound is read whole; one byte more starts inside a record and still finds the pair", (t) => {
  for (const extra of [0, 1]) {
    const f = fixture(t), pick = choice("B");
    fs.appendFileSync(f.file, exactFiller(W + extra - Buffer.byteLength(pick.text), { session: SESSION }) + pick.text);
    const result = tail(f.captured.state);
    assert.deepEqual({ skipped: result.skipped, value: result.selection?.display }, { skipped: extra, value: "B" });
  }
});

test("a window starting on the pair's first byte reads it; one byte later the cut command cannot pair", (t) => {
  for (const [cut, expected] of [[0, "B"], [1, null]]) {
    const f = fixture(t), pick = choice("B");
    fs.appendFileSync(f.file, grow(5 * W) + pick.text);
    const size = fs.statSync(f.file).size;
    const result = scan(f.captured.state, { maxBytes: Buffer.byteLength(pick.text) - cut });
    assert.deepEqual({ value: result.selection?.display ?? null, offset: result.state.offset }, { value: expected, offset: size }, `cut ${cut}`);
    fs.appendFileSync(f.file, choice("A").text);
    assert.equal(tail(result.state).selection?.display, "A", "the cursor after a cut window stopped working");
  }
});

// Legal leading whitespace makes the cut line's rest parseable JSON, so only the byte before the window shows it is partial.
test("a window cut just after a record's leading whitespace treats the rest as partial, not as a whole command", (t) => {
  for (const [afterSpace, expected] of [[false, "B"], [true, null]]) {
    const f = fixture(t), pick = choice("B"), rest = JSON.stringify(pick.command) + "\n" + JSON.stringify(pick.done) + "\n";
    fs.appendFileSync(f.file, grow(5 * W) + " " + rest);
    const result = scan(f.captured.state, { maxBytes: Buffer.byteLength(rest) + (afterSpace ? 0 : 1) });
    assert.deepEqual({ value: result.selection?.display ?? null, offset: result.state.offset }, { value: expected, offset: fs.statSync(f.file).size }, `cut after the space: ${afterSpace}`);
  }
});

// The window either starts inside a filler record or exactly on the completion's first byte, where no partial line clears it.
test("a command pending before the skipped bytes never pairs with a completion after them", (t) => {
  for (const [between, onCompletion] of [[W / 4, false], [5 * W, false], [5 * W, true]]) {
    const f = fixture(t), pick = choice("B"), done = JSON.stringify(pick.done) + "\n";
    fs.appendFileSync(f.file, JSON.stringify(pick.command) + "\n");
    const first = tail(f.captured.state); assert.ok(first.state.pending, "control: the command is pending");
    fs.appendFileSync(f.file, grow(between, { prompts: false }) + done);
    const result = scan(first.state, { maxBytes: onCompletion ? Buffer.byteLength(done) : W });
    assert.deepEqual({ value: result.selection?.display ?? null, pending: result.state.pending, offset: result.state.offset },
      { value: between > W ? null : "B", pending: null, offset: fs.statSync(f.file).size }, `${between} bytes between, window on completion: ${onCompletion}`);
  }
});

test("beyond the bound a final incomplete record is not passed; the next trigger completes the pair", (t) => {
  const f = fixture(t), pick = choice("B"), done = JSON.stringify(pick.done);
  fs.appendFileSync(f.file, grow(5 * W) + JSON.stringify(pick.command) + "\n" + done.slice(0, 80));
  const first = tail(f.captured.state);
  assert.deepEqual({ value: first.selection, offset: first.state.offset }, { value: null, offset: fs.statSync(f.file).size - 80 });
  fs.appendFileSync(f.file, done.slice(80) + "\n");
  assert.equal(tail(first.state).selection?.recordUuid, pick.done.uuid);
});

test("a tail window holding no complete line leaves the cursor where it was", (t) => {
  const f = fixture(t); fs.appendFileSync(f.file, grow(2 * W) + "x".repeat(2 * W));
  const result = tail(f.captured.state);
  assert.deepEqual({ problem: result.problem, selection: result.selection, state: result.state }, { problem: "", selection: null, state: f.captured.state });
});

test("beyond the bound the old position's anchor is still checked before anything is read", (t) => {
  const f = fixture(t, grow(3000, { seed: 7 })); fs.appendFileSync(f.file, grow(5 * W) + choice("B").text);
  const data = fs.readFileSync(f.file); data[f.captured.state.offset - 2] = 32; fs.writeFileSync(f.file, data);
  const result = tail(f.captured.state);
  assert.match(result.problem, /rewritten/); assert.equal(result.selection, null);
});

test("UTF-8 byte offsets, not string lengths, order later records", (t) => {
  const f = fixture(t, JSON.stringify({ text: "é🙂" }) + "\n"); fs.appendFileSync(f.file, choice().text);
  assert.equal(scan(f.captured.state).selection.endOffset, fs.statSync(f.file).size);
});

test("a scan until one prompt stops after its outcome and leaves the next pick for the next scan", (t) => {
  const f = fixture(t), [a, b, c] = ["A", "B", "A"].map(choice); fs.appendFileSync(f.file, a.text + b.text + c.text);
  const first = scan(f.captured.state, { until: b.command.promptId }); assert.deepEqual(first.outcomes.map((o) => o.recordUuid), [a.done.uuid, b.done.uuid]);
  assert.equal(first.state.offset, Buffer.byteLength(a.text + b.text)); assert.deepEqual(scan(first.state).outcomes.map((o) => o.recordUuid), [c.done.uuid]);
});

test("an outcome that saved nothing is still an outcome: for this session only, kept, or refused", (t) => {
  for (const [said, display] of [["Set model to `A` for this session only", "A"], ["Set model to `A` for this session only · couldn't confirm it was saved as your default", "A"], ["Kept model as `A`", ""], ["", ""]]) {
    const f = fixture(t), pick = choice(); pick.done.message.content = `<local-command-stdout>${said}</local-command-stdout>`;
    fs.appendFileSync(f.file, `${JSON.stringify(pick.command)}\n${JSON.stringify(pick.done)}\n`);
    assert.deepEqual(scan(f.captured.state).outcomes.map((o) => [o.promptId, o.display, o.saved]), [[pick.command.promptId, display, false]], said);
  }
});

test("moved: the same file at a new path goes on where it was, under its first identity; another file is null", (t) => {
  const f = fixture(t); fs.appendFileSync(f.file, choice("A").text); const read = scan(f.captured.state).state;
  const folder = path.join(f.dir, "tree"), to = path.join(folder, `${SESSION}.jsonl`), was = fs.realpathSync(f.file); fs.mkdirSync(folder);
  // The copy gets a folder of its own: Windows gives a file renamed to a name deleted just before that file's creation time.
  const copy = path.join(f.dir, "copy", `${SESSION}.jsonl`); fs.mkdirSync(path.dirname(copy)); fs.copyFileSync(f.file, copy);
  assert.equal(TranscriptCursor.moved(read, copy, was), null, "a copy has its own file number");
  assert.equal(TranscriptCursor.moved(read, to, was), null, "nothing is there");
  fs.renameSync(f.file, to); fs.appendFileSync(to, choice("B").text); const next = scan(TranscriptCursor.moved(read, to, was));
  assert.deepEqual([next.problem, next.selection.display, next.selection.transcriptIdentity], ["", "B", read.identity]);
});
