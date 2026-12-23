// The wait behind a model switch: a look follows every change, none is missed, and nothing polls or outlives its limit.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lookUntil } from "../lib/look-until.mjs";

const LIMIT = 3000;
function place(t, ...folders) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aify-look-"))); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, ...folders, "wanted.jsonl") };
}
/** Real watches, with what was opened and closed. */
function counted() {
  const seen = { opened: [], closed: 0 };
  return { seen, watch: (folder, listener) => {
    const real = fs.watch(folder, listener), close = real.close.bind(real); seen.opened.push(folder);
    real.close = () => { seen.closed++; close(); }; return real;
  } };
}
const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** By the monotonic clock: the wall clock can be set back during a wait, and the wait then reads shorter than it was. */
async function timed(work) { const from = performance.now(), found = await work; return { found, ms: Math.round(performance.now() - from) }; }

test("a file written after the first look is found by its change, well inside the limit, and the watch is closed", async (t) => {
  const { file } = place(t), { seen, watch } = counted(); let looks = 0;
  const wait = timed(lookUntil(file, () => { looks++; return fs.existsSync(file); }, { limitMs: LIMIT, watch }));
  await after(150); assert.equal(looks, 1, "it looked again with nothing changed"); fs.writeFileSync(file, "x");
  const { found, ms } = await wait; assert.equal(found, true); assert.ok(ms < LIMIT - 1000, `${ms} ms`); assert.deepEqual({ opened: seen.opened.length, closed: seen.closed }, { opened: 1, closed: 1 });
});

test("a write during the look that missed it is not lost: the watch is active before each look", async (t) => {
  const { file } = place(t); let looks = 0;
  const { found, ms } = await timed(lookUntil(file, async () => { const there = fs.existsSync(file); if (++looks === 1) { fs.writeFileSync(file, "x"); await after(100); } return there; }, { limitMs: LIMIT }));
  assert.deepEqual({ found, slow: ms > LIMIT - 1000 }, { found: true, slow: false });
});

test("a folder made later is followed down to the file", async (t) => {
  const { root, file } = place(t, "projects", "one"), { seen, watch } = counted();
  const wait = timed(lookUntil(file, () => fs.existsSync(file) && fs.readFileSync(file, "utf8") === "done", { limitMs: LIMIT, watch }));
  await after(100); fs.mkdirSync(path.dirname(file), { recursive: true }); await after(200); fs.writeFileSync(file, "part"); await after(100); fs.writeFileSync(file, "done");
  const { found, ms } = await wait; assert.equal(found, true); assert.ok(ms < LIMIT - 1000, `${ms} ms`);
  assert.deepEqual([seen.opened[0], seen.opened.at(-1)], [root, path.dirname(file)]); assert.equal(seen.closed, seen.opened.length, "a watch was left open");
});

test("with nothing to find it looks once, stops at the limit and closes the watch", async (t) => {
  const { file } = place(t), { seen, watch } = counted(); let looks = 0;
  const { found, ms } = await timed(lookUntil(file, () => { looks++; return false; }, { limitMs: 300, watch }));
  assert.deepEqual({ found, looks, closed: seen.closed }, { found: false, looks: 1, closed: 1 }); assert.ok(ms >= 290 && ms < 1500, `${ms} ms`);
});

test("another file changing in the same folder starts no look", async (t) => {
  const { root, file } = place(t); let looks = 0;
  const wait = lookUntil(file, () => { looks++; return false; }, { limitMs: 500 });
  for (let i = 0; i < 3; i++) { await after(80); fs.writeFileSync(path.join(root, `other-${i}`), "x"); }
  assert.equal(await wait, false); assert.equal(looks, 1);
});

test("looks run one at a time, and a change during one brings another", async (t) => {
  const { file } = place(t); let running = 0, most = 0, looks = 0;
  const wait = lookUntil(file, async () => { most = Math.max(most, ++running); looks++; await after(120); running--; return looks === 3; }, { limitMs: LIMIT });
  for (let i = 0; i < 10; i++) { await after(40); fs.writeFileSync(file, String(i)); }
  assert.equal(await wait, true); assert.equal(most, 1);
});

test("a look that fails ends the wait with its error and closes the watch", async (t) => {
  const { file } = place(t), { seen, watch } = counted();
  await assert.rejects(lookUntil(file, () => { throw new Error("refused"); }, { limitMs: LIMIT, watch }), /refused/); assert.equal(seen.closed, 1);
});

test("a folder that cannot be watched, at once or later, gets its looks and no wait", async (t) => {
  const { file } = place(t); let looks = 0; const look = () => { looks++; return false; };
  const refused = await timed(lookUntil(file, look, { limitMs: LIMIT, watch: () => { throw new Error("no watches left"); } }));
  const broken = await timed(lookUntil(file, look, { limitMs: LIMIT, watch: (folder, listener) => { const real = fs.watch(folder, listener); setTimeout(() => real.emit("error", new Error("folder gone")), 50); return real; } }));
  assert.deepEqual([refused.found, broken.found, looks], [false, false, 2]); assert.ok(refused.ms < 1000 && broken.ms < 1000, `${refused.ms} ${broken.ms}`);
});
