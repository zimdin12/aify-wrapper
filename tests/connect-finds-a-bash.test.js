#!/usr/bin/env node
// Connect re-renders the launchers with a bash that can run our scripts, from every kind of window, and refuses before it
// changes anything when there is none. Which bash that is, is aify-env's rule (its lib/interpreter.mjs, scriptBash). WSL's
// folder is a stand-in here, so no test can start this computer's WSL.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { connect, Refused } from "../lib/connect.mjs";
import { recordDirFor, registryPairs, rerenderLaunchers, rerenderProblem } from "../lib/launcher-rerender.mjs";
import { ROOT, makeHost } from "./connect-fixture.mjs";

const WINDOWS = process.platform === "win32";
const ONLY_WINDOWS = { skip: !WINDOWS && "Windows paths" };

/** A folder like Windows' own, whose bash.exe is WSL's. */
function wslFolder() {
  const folder = path.join(makeHost().home, "Windows", "System32");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "bash.exe"), "not a program");
  return folder;
}

/** A host with one recorded launcher, changed since it was rendered. */
function hostWithLauncher() {
  const host = makeHost(), slashes = (file) => file.split(path.sep).join("/");
  for (const dir of [path.dirname(host.registry), host.dest]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(host.registry, `${JSON.stringify({ version: 1, services: {} })}\n`);
  const launcher = path.join(host.dest, "claude-aify");
  const first = spawnSync("bash", [slashes(path.join(ROOT, "render.sh")), "claude-aify.sh.in", slashes(launcher), "ENDPOINT=http://127.0.0.2:1", "WRAPPER_VERSION=test",
    "MCP_TRANSPORT=stdio", "SERVICE_NAME=", `BRIDGE_DIR=${host.root}`, `WRAPPER_DIR=${slashes(ROOT)}`, "NATIVE_BASE=/n", "SCRIPT_DIR=/s",
    ...registryPairs(host.registryBytes().toString("utf8"), "claude-aify.sh.in", {}).pairs], { encoding: "utf8", env: { ...process.env, RENDER_RECORD_DIR: recordDirFor(host.registry) } });
  assert.equal(first.status, 0, first.stderr);
  const text = fs.readFileSync(launcher, "utf8");
  fs.writeFileSync(launcher, "older text");
  return { host, launcher, text };
}

test("with a bash on PATH there is nothing to refuse, on any system", () => {
  assert.equal(rerenderProblem({ registryPath: hostWithLauncher().host.registry }), "");
});

/** Connect's re-render of that launcher, with `PATH` as the only way to a bash. */
function rerenderWith(PATH) {
  const { host, launcher, text } = hostWithLauncher();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["PATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].includes(name.toUpperCase())));
  const rows = rerenderLaunchers({ dest: host.dest, registryPath: host.registry, wrapperRoot: ROOT, env: { ...env, PATH } });
  return { rows, renewed: fs.readFileSync(launcher, "utf8") === text };
}

test("connect re-renders a launcher from a window that has only Git's cmd folder on PATH", ONLY_WINDOWS, () => {
  const git = path.resolve(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "..", "..", "..", "cmd");
  const { rows, renewed } = rerenderWith([wslFolder(), git, path.dirname(process.execPath)].join(";"));
  assert.deepEqual(rows, [{ name: "claude-aify", state: "re-rendered", detail: "" }]);
  assert.ok(renewed, "the launcher has its new text");
});

test("without Git, the re-render says what is missing and leaves the launcher alone", ONLY_WINDOWS, () => {
  const { rows, renewed } = rerenderWith(wslFolder());
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "failed");
  assert.match(rows[0].detail, /no bash was found.*install Git for Windows/);
  assert.equal(renewed, false);
});

// In this process, because Windows gives every new one the real ProgramFiles, where this computer's Git is.
test("without Git, connect refuses before it asks the service, but only when a launcher is recorded", ONLY_WINDOWS, async () => {
  const { host, launcher } = hostWithLauncher(), empty = makeHost(), before = host.registryBytes();
  const ask = ({ registry, dest }) => connect({ name: "aify-comms", endpoint: "http://127.0.0.2:1", registryPath: registry, dest, wrapperRoot: ROOT, env: { PATH: wslFolder() } });
  await assert.rejects(ask(host), (error) => error instanceof Refused && /^nothing was changed: no bash was found.*install Git for Windows/.test(error.message));
  await assert.rejects(ask(empty), (error) => !/bash/.test(error.message) && /127\.0\.0\.2/.test(error.message), "CONTROL: without a launcher it goes on to the service");
  assert.deepEqual([host.registryBytes(), fs.readFileSync(launcher, "utf8")], [before, "older text"]);
});
