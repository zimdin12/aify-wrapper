import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scriptBash } from "aify-env/interpreter";
import { launcherCmd } from "../lib/launcher-cmd.mjs";
import { rerenderLaunchers } from "../lib/launcher-rerender.mjs";
import { sealedPath, withPath } from "./sealed-path.mjs";
import { ownedRegistry } from "./sealed-registry.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const helper = path.join(ROOT, "lib/launcher-cmd.mjs");
const windows = { skip: process.platform !== "win32" && "Windows command entry points" };
const forward = p => p.split(path.sep).join("/");

function profile(t) {
  const { dir, stubs, PATH } = sealedPath(["claude", "omp"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, "Järve tools"), registry = ownedRegistry(), launcher = path.join(dest, "claude-aify");
  fs.mkdirSync(dest);
  const env = withPath({ ...process.env, HOME: dir, USERPROFILE: dir, AIFY_SERVICE_REGISTRY: registry }, PATH);
  const run = (program, args, extra = {}) => spawnSync(program, args, { windowsHide: true, cwd: dir, timeout: 120000, encoding: "utf8", env, ...extra });
  const install = (...args) => run(scriptBash(env), [forward(path.join(ROOT, "install.sh")), "--registry", registry, "--dest", forward(dest), ...args]);
  const single = () => install("--client", "claude", "--no-own-service");
  const update = () => rerenderLaunchers({ registryPath: registry, dest, env, wrapperRoot: ROOT });
  return { dest, launcher, shim: launcher + ".cmd", env, stubs, run, install, single, update };
}

function ok(run) { assert.equal(run.status, 0, `${run.error ?? ""} ${run.stdout} ${run.stderr}`); }

test("cmd and PowerShell start the installed launcher by name without Git on PATH and keep its exit code", windows, t => {
  const p = profile(t);
  ok(p.single());
  assert.ok(fs.existsSync(p.shim), "a standalone install needs the .cmd");
  const bytes = fs.readFileSync(p.shim, "utf8");
  assert.match(bytes, /"%~dp0claude-aify" %\*/);
  assert.doesNotMatch(bytes, /[^\x20-\x7e\r\n]|(?<!\r)\n/);
  assert.ok(!bytes.includes(p.dest));
  const system = path.join(process.env.SystemRoot, "System32");
  const cmd = path.join(system, "cmd.exe"), powershell = path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  const call = (shell, runtime) => p.run(shell, shell === cmd ? ["/d", "/c", "claude-aify --check"] :
    ["-NoProfile", "-NonInteractive", "-Command", "claude-aify --check; exit $LASTEXITCODE"],
    { env: withPath(p.env, [p.dest, ...(runtime ? [p.stubs] : []), system].join(";")) });
  for (const shell of [cmd, powershell]) {
    const check = call(shell, true);
    ok(check);
    assert.match(check.stdout, /claude-aify /);
    const missing = call(shell, false);
    assert.equal(missing.status, 127, missing.stderr);
    assert.match(missing.stderr, /not found on PATH/);
  }
});

test("--all installs a command for each primary and alias; rerender repairs missing commands", windows, t => {
  const p = profile(t);
  ok(p.install("--all", "--service", "aify-comms", "--endpoint", "http://127.0.0.2:1"));
  const names = ["claude-aify", "omp-aify", "pi-aify"];
  const expected = names.flatMap(n => [n, `${n}.cmd`]).sort();
  assert.deepEqual(fs.readdirSync(p.dest).sort(), expected);
  for (const n of names) fs.unlinkSync(path.join(p.dest, `${n}.cmd`));
  assert.deepEqual(p.update().map(row => row.state), names.map(() => "re-rendered"));
  assert.deepEqual(fs.readdirSync(p.dest).sort(), expected);
});

// The standalone installer's existing format, including the usr/bin spelling from Git Bash.
function oldCommand(bash) {
  return ["@echo off", "setlocal", `for %%I in ("${bash}") do set "AIFY_BASH_DIR=%%~dpI"`,
    'set "PATH=%AIFY_BASH_DIR%;%AIFY_BASH_DIR%..\\usr\\bin;%AIFY_BASH_DIR%..\\..\\bin;%PATH%"',
    `"${bash}" "%~dp0claude-aify" %*`, 'set "AIFY_EXIT=%ERRORLEVEL%"', "endlocal & exit /b %AIFY_EXIT%", ""].join("\r\n");
}

test("an earlier Comms command survives install and rerender untouched, then its owner removes it", windows, t => {
  const p = profile(t), bash = path.join(p.env.PATH.split(";").at(-1), "bash.exe");
  assert.ok(fs.existsSync(bash));
  const old = oldCommand(bash);
  fs.writeFileSync(p.shim, old);
  fs.utimesSync(p.shim, 1, 1);
  const before = fs.statSync(p.shim);
  ok(p.single());
  assert.equal(p.update()[0].state, "re-rendered");
  const after = fs.statSync(p.shim);
  assert.deepEqual([after.ino, after.mtimeMs, fs.readFileSync(p.shim, "utf8")], [before.ino, before.mtimeMs, old]);
  const pending = p.run(process.execPath, [helper, "check", p.launcher]);
  ok(pending);
  assert.equal(pending.stdout, "", "a matching command needs no second Node start");
  ok(p.run(process.execPath, [helper, "remove", p.launcher]));
  assert.equal(fs.existsSync(p.shim), false);
  launcherCmd("remove", p.launcher, p.env);
  assert.ok(fs.existsSync(p.launcher), "the helper only owns the .cmd");
});

test("a running command from Comms v0.7.7 keeps its Bash line and returns the child's exit after upgrade", windows, t => {
  const p = profile(t), bash = path.join(p.env.PATH.split(";").at(-1), "bash.exe");
  const current = oldCommand(bash), prefix = current.slice(0, current.indexOf('set "AIFY_EXIT='));
  const legacy = prefix + "endlocal\r\n";
  fs.writeFileSync(p.shim, legacy);
  const pending = p.run(process.execPath, [helper, "check", p.launcher]);
  ok(pending);
  assert.equal(pending.stdout.trim(), p.launcher, "the preflight names what the install has to write");
  assert.equal(fs.readFileSync(p.shim, "utf8"), legacy, "preflight does not write");
  // The batch reader is waiting at the end of the launcher line when this child upgrades its command.
  fs.writeFileSync(p.launcher, '#!/bin/bash\nnode "$HELPER" install "$LAUNCHER" || exit 99\nexit 37\n');
  const run = p.run(path.join(process.env.SystemRoot, "System32", "cmd.exe"), ["/d", "/c", "claude-aify"],
    { env: withPath({ ...p.env, HELPER: forward(helper), LAUNCHER: forward(p.launcher) }, [p.dest, p.env.PATH].join(";")) });
  assert.equal(run.status, 37, run.stderr);
  assert.equal(fs.readFileSync(p.shim, "utf8"), current, "only the exit lines change");
});

test("the old Hermes PowerShell shim is named and left alone", windows, t => {
  const p = profile(t), file = path.join(p.dest, "hermes-aify");
  const old = '@echo off\r\nsetlocal\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0hermes-aify.ps1" %*\r\nset "AIFY_EXIT=%ERRORLEVEL%"\r\nendlocal & exit /b %AIFY_EXIT%\r\n';
  fs.writeFileSync(file + ".cmd", old);
  assert.throws(() => launcherCmd("check", file, p.env), /older Comms PowerShell/);
  assert.equal(fs.readFileSync(file + ".cmd", "utf8"), old);
});

test("installation and removal refuse a foreign .cmd without touching either file", windows, t => {
  const p = profile(t);
  fs.writeFileSync(p.shim, "@echo unrelated\r\n");
  for (const result of [p.single(), p.run(process.execPath, [helper, "remove", p.launcher])]) {
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /claude-aify\.cmd.*not ours/);
    assert.equal(fs.existsSync(p.launcher), false);
    assert.equal(fs.readFileSync(p.shim, "utf8"), "@echo unrelated\r\n");
  }
});
