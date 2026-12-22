// A program that outlives its starter has a console without a window on Windows, so what it starts opens none.
//
// NO TEST HERE CAN OPEN A WINDOW. The option that hides it is judged with a fake spawn, and the real start runs only after
// that, with programs that start nothing themselves.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { keepInHiddenConsole, withHiddenConsole } from "../lib/hidden-console.mjs";

function fakeSpawn(event, ...values) {
  const calls = [];
  const spawn = (program, args, options) => { calls.push({ program, args, options }); const child = new EventEmitter(); setImmediate(() => child.emit(event, ...values)); return child; };
  return { calls, spawn };
}

async function keeperHidesItsProgram() {
  const { calls, spawn } = fakeSpawn("exit", 7, null);
  assert.equal(await keepInHiddenConsole("hermes", ["dashboard", "a b"], { spawn }), 7, "the program's exit code is the keeper's");
  assert.deepEqual(calls, [{ program: "hermes", args: ["dashboard", "a b"], options: { stdio: "inherit", windowsHide: true } }], "detached here would take the console away again");
}

test("the keeper starts its program hidden, not detached, and passes on how it ended", async () => {
  await keeperHidesItsProgram();
  assert.equal(await keepInHiddenConsole("hermes", [], { spawn: fakeSpawn("exit", null, "SIGKILL").spawn }), 1, "an end without a code is no success");
  const said = [], missing = fakeSpawn("error", Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" }));
  assert.equal(await keepInHiddenConsole("hermes", [], { spawn: missing.spawn, say: (line) => said.push(line) }), 127);
  assert.deepEqual(said, ["hermes could not be started: ENOENT\n"]);
});

test("only Windows needs the keeper", () => {
  for (const platform of ["linux", "darwin"]) assert.deepEqual(withHiddenConsole("hermes", ["a"], { platform }), ["hermes", ["a"]]);
  const [program, [keeper, ...rest]] = withHiddenConsole("hermes", ["a"], { platform: "win32" });
  assert.deepEqual([program, path.basename(keeper), rest], [process.execPath, "aify-hidden-console.mjs", ["hermes", "a"]]);
});

test("REAL, WINDOWS: the program has a console, outlives its starter, and writes to the log it was given", { skip: process.platform !== "win32" }, async (t) => {
  await keeperHidesItsProgram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-hidden-console-")), at = (name) => path.join(dir, name);
  t.after(async () => { fs.writeFileSync(at("stop"), ""); await sleep(400); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  // Says whether it has a console once its starter is gone, then stays until it is told to stop, or for 20 s.
  fs.writeFileSync(at("program.mjs"), `
    import fs from "node:fs"; import { setTimeout as sleep } from "node:timers/promises";
    const [starter, dir] = process.argv.slice(2), alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive(Number(starter))) await sleep(20);
    await sleep(300);
    let console_; try { fs.closeSync(fs.openSync("\\\\\\\\.\\\\CONOUT$", "r+")); console_ = "yes"; } catch { console_ = "no"; }
    process.stderr.write("console: " + console_ + "\\n"); fs.writeFileSync(dir + "/said", "");
    for (let i = 0; i < 200 && !fs.existsSync(dir + "/stop"); i++) await sleep(100);`);
  fs.writeFileSync(at("starter.mjs"), `
    import fs from "node:fs"; import { spawn } from "node:child_process"; import { withHiddenConsole } from ${JSON.stringify(pathToFileURL(path.resolve("lib/hidden-console.mjs")).href)};
    const [dir, kept] = process.argv.slice(2), log = fs.openSync(dir + "/log", "w"), words = [dir + "/program.mjs", String(process.pid), dir];
    const [program, args] = kept === "kept" ? withHiddenConsole(process.execPath, words) : [process.execPath, words];
    spawn(program, args, { detached: true, windowsHide: true, stdio: ["ignore", "ignore", log] }).unref();`);
  // The control is the old start: it must answer no, or this test could not see the difference.
  for (const [kept, expected] of [["direct", "console: no\n"], ["kept", "console: yes\n"]]) {
    for (const name of ["said", "stop"]) fs.rmSync(at(name), { force: true });
    assert.equal(spawnSync(process.execPath, [at("starter.mjs"), dir, kept], { windowsHide: true, encoding: "utf8", timeout: 20_000 }).status, 0);
    for (let i = 0; i < 100 && !fs.existsSync(at("said")); i += 1) await sleep(100);
    assert.equal(fs.readFileSync(at("log"), "utf8"), expected, kept);
    fs.writeFileSync(at("stop"), ""); await sleep(400);
  }
});
