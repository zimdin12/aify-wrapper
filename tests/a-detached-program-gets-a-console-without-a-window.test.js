// A program that outlives its starter has a console without a window on Windows, so what it starts opens none.
//
// NO TEST HERE CAN OPEN A WINDOW. The option that hides it is judged with a fake spawn, and the real starts run only after
// that. The one stand-in that starts a program first asks Windows whether its own console can be seen, and stops if so.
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
import { startGateway } from "../lib/hermes-gateway-start.mjs";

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

// What the gateway's stand-in runs: Python, because it can ask Windows about its console and its windows.
const LOOK = `
import ctypes, json, os, subprocess, sys, time
from ctypes import wintypes
k, u = ctypes.windll.kernel32, ctypes.windll.user32
k.GetConsoleWindow.restype = wintypes.HWND
def console():
    pids = (wintypes.DWORD * 64)()
    count = k.GetConsoleProcessList(pids, 64)
    window = k.GetConsoleWindow()
    return {"pid": os.getpid(), "shares": sorted(pids[:count]), "seen": bool(window and u.IsWindowVisible(window))}
def windows(of=None):
    found = []
    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(window, _):
        pid = wintypes.DWORD(); u.GetWindowThreadProcessId(window, ctypes.byref(pid))
        if (of is None or pid.value in of) and u.IsWindowVisible(window): found.append(pid.value)
        return True
    u.EnumWindows(each, 0)
    return found
`;
const python = process.platform === "win32" && ["python", "python3"].find((name) => spawnSync(name, ["-c", "print(1)"], { windowsHide: true, encoding: "utf8", timeout: 20_000 }).stdout?.trim() === "1");

test("REAL, WINDOWS: the gateway start opens no window, and neither does a console program the gateway starts without hiding it", { skip: !python && "needs Windows and Python" }, async (t) => {
  await keeperHidesItsProgram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-hidden-gateway-")), at = (name) => path.join(dir, name), before = process.cwd();
  t.after(async () => { process.chdir(before); fs.writeFileSync(at("stop"), ""); await sleep(600); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  // `python dashboard --port N ...` runs the file `dashboard` beside it, so the start's own arguments work as they are.
  fs.writeFileSync(at("dashboard"), `${LOOK}
me = console()
if not me["shares"] or me["seen"]: open("said", "w").write(json.dumps({"me": me})); sys.exit(3)
child = subprocess.Popen([sys.executable, "child.py"], stdout=subprocess.PIPE, stdin=subprocess.PIPE)
there = json.loads(child.stdout.readline())
time.sleep(1)
said = json.dumps({"me": me, "child": there, "windows": windows({me["pid"], there["pid"], os.getppid()}), "anyone": len(windows())})
open("said.part", "w").write(said); os.replace("said.part", "said")
for _ in range(200):
    if os.path.exists("stop"): break
    time.sleep(0.1)
child.stdin.close(); child.wait()
`);
  fs.writeFileSync(at("child.py"), `${LOOK}\nprint(json.dumps(console()), flush=True); sys.stdin.read()\n`);
  class WebSocketImpl { // opens for the start's own token, once the stand-in has said what it saw
    constructor(url) { this.opens = fs.existsSync(at("said")) && url.endsWith("token=ours"); }
    addEventListener(name, listener) { if (name === (this.opens ? "open" : "error")) setImmediate(listener); }
    close() {}
  }
  process.chdir(dir);
  await startGateway({ port: 9341, ownerPid: process.pid, logDir: at("logs"), hermesCmd: python, token: "ours", WebSocketImpl, readyTimeoutMs: 30_000, intervalMs: 100 });
  const { me, child, windows, anyone } = JSON.parse(fs.readFileSync(at("said"), "utf8"));
  assert.ok(anyone > 0, "control: the search finds no window of any program, so it could not see one of ours");
  assert.deepEqual([me.seen, child?.seen, windows], [false, false, []], "a window can be seen");
  assert.deepEqual(child.shares, me.shares.concat(child.pid).filter((pid, i, all) => all.indexOf(pid) === i).sort((a, b) => a - b), "the program got a console of its own");
});
