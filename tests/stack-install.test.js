#!/usr/bin/env node
// The stack's own Node and commands (lib/stack-install.mjs), judged from real files in a throwaway folder.
// The format is aify-env's docs/STACK-INSTALL-v1.md. Nothing here reads this host's PATH, record or command folder.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readStackRecord, stackProblems, stackRoot } from "../lib/stack-install.mjs";

const CHECK = fileURLToPath(new URL("../bin/aify-wrapper-check.mjs", import.meta.url));
const WINDOWS = process.platform === "win32";
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** An installed stack with two commands, a version manager's folder beside it, and the environment that finds the stack. */
function installed(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-stack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "aify");
  const commandsDir = path.join(dir, "commands");
  const nvm = path.join(dir, "nvm");
  const prefix = path.join(root, "packages", "20261222T043000Z");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return { file, sha256: sha(text) };
  };
  fs.mkdirSync(nvm);
  const node = write(path.join(root, "node", "22.20.0", "node"), "node copy");
  const paths = write(path.join(commandsDir, "aify-commands.paths"), "node=...");
  const command = (name, pkg, type, script) => {
    const files = [name, ...(WINDOWS ? [`${name}.cmd`] : [])];
    return [name, { package: pkg, type, script: write(path.join(prefix, script), "script").file,
      files: Object.fromEntries(files.map((base) => [base, write(path.join(commandsDir, base), `runs ${base}`).sha256])) }];
  };
  const record = {
    version: 1, node: { version: "22.20.0", path: node.file, sha256: node.sha256 }, npmPrefix: prefix, commandsDir,
    paths: { sha256: paths.sha256 },
    commands: Object.fromEntries([command("aify-env", "aify-env", "node", "aify-env.mjs"), command("aify-wrapper-install", "aify-wrapper", "bash", "install.sh")]),
  };
  const save = (value) => write(path.join(root, "stack.json"), typeof value === "string" ? value : JSON.stringify(value));
  save(record);
  return { dir, root, nvm, record, save, write, env: { ...(WINDOWS && { PATHEXT: ".COM;.EXE;.BAT;.CMD" }), PATH: [nvm, commandsDir].join(path.delimiter) } };
}

test("the record's folder is the one the format names on each system", () => {
  const home = "/home/u";
  assert.equal(stackRoot({ env: { LOCALAPPDATA: "D:\\Local" }, home: "C:\\Users\\u", platform: "win32" }), "D:\\Local\\aify");
  assert.equal(stackRoot({ env: {}, home: "C:\\Users\\u", platform: "win32" }), "C:\\Users\\u\\AppData\\Local\\aify");
  assert.equal(stackRoot({ env: { XDG_DATA_HOME: "/data" }, home, platform: "linux" }), "/data/aify");
  assert.equal(stackRoot({ env: {}, home, platform: "linux" }), "/home/u/.local/share/aify");
  assert.equal(stackRoot({ env: { XDG_DATA_HOME: "data" }, home, platform: "linux" }), "/home/u/.local/share/aify");
});

test("a stack as it was installed has no problem", (t) => {
  const s = installed(t);
  const read = readStackRecord(s.root);
  assert.deepEqual(read, { state: "read", file: path.join(s.root, "stack.json"), record: s.record });
  assert.deepEqual(stackProblems(read.record, { env: s.env }), []);
});

test("no record is not a fault, and a record nobody can read is not 'no record'", (t) => {
  const s = installed(t);
  assert.deepEqual(readStackRecord(path.join(s.dir, "absent")), { state: "none" });
  fs.rmSync(path.join(s.root, "stack.json"));
  fs.mkdirSync(path.join(s.root, "stack.json"));
  assert.equal(readStackRecord(s.root).state, "refused");
});

const REFUSED = {
  "text that is not JSON": ["{", /not valid JSON/],
  "null": ["null", /version is undefined/],
  "a newer version": [(r) => ({ ...r, version: 2 }), /version is 2/],
  "an unknown key": [(r) => ({ ...r, extra: 1 }), /unknown key "extra"/],
  "a missing key": [({ npmPrefix, ...rest }) => rest, /record\.npmPrefix/],
  "a relative Node path": [(r) => ({ ...r, node: { ...r.node, path: "node" } }), /node\.path/],
  "a hash that is not one": [(r) => ({ ...r, paths: { sha256: "ABC" } }), /paths\.sha256/],
  "no commands": [(r) => ({ ...r, commands: {} }), /record\.commands/],
  "a command name with a path in it": [(r) => ({ ...r, commands: { "../x": r.commands["aify-env"] } }), /not a command name/],
  "an unknown type": [(r) => ({ ...r, commands: { "aify-env": { ...r.commands["aify-env"], type: "python" } } }), /aify-env\.type/],
  "a command with no recorded file": [(r) => ({ ...r, commands: { "aify-env": { ...r.commands["aify-env"], files: {} } } }), /aify-env\.files/],
  "a file that is not the command's": [(r) => ({ ...r, commands: { "aify-env": { ...r.commands["aify-env"],
    files: { ...r.commands["aify-env"].files, "aify-env.ps1": sha("x") } } } }), /unknown key "aify-env\.ps1"/],
};
for (const [what, [change, reason]] of Object.entries(REFUSED)) {
  test(`a record with ${what} is refused, and says why`, (t) => {
    const s = installed(t);
    s.save(typeof change === "string" ? change : change(s.record));
    const read = readStackRecord(s.root);
    assert.equal(read.state, "refused");
    assert.match(read.problem, reason);
  });
}

test("npmPrefix may be null, as it is for linked checkouts", (t) => {
  const s = installed(t);
  s.save({ ...s.record, npmPrefix: null });
  assert.equal(readStackRecord(s.root).state, "read");
});

const FAULTS = {
  "the Node copy is gone": [(s) => fs.rmSync(s.record.node.path), "node", /missing/],
  "the Node copy changed": [(s) => s.write(s.record.node.path, "other"), "node", /not the file the install wrote/],
  "the paths file changed, as between two steps of an install": [(s) => s.write(path.join(s.record.commandsDir, "aify-commands.paths"), "other"),
    "aify-commands.paths", /not the file the install wrote/, /run the install again/],
  "a command file changed": [(s) => s.write(path.join(s.record.commandsDir, "aify-env"), "other"), "aify-env", /not the file the install wrote/],
  "a script is gone": [(s) => fs.rmSync(s.record.commands["aify-env"].script), "aify-env", /its script .* is missing/],
  "a version manager's folder comes first": [(s) => s.write(path.join(s.nvm, "aify-env"), "npm's own"), "aify-env", /PATH finds .*nvm/, /first on PATH/],
};
for (const [what, [damage, name, detail, remedy = /./]] of Object.entries(FAULTS)) {
  test(`${what}: exactly that command is named`, (t) => {
    const s = installed(t);
    damage(s);
    const problems = stackProblems(s.record, { env: s.env });
    assert.deepEqual(problems.map((row) => row.name), [name], JSON.stringify(problems));
    assert.match(problems[0].detail, detail);
    assert.match(problems[0].remedy, remedy);
  });
}

test("a command folder that is not on PATH fails for every command, and names the step", (t) => {
  const s = installed(t);
  const problems = stackProblems(s.record, { env: { ...s.env, PATH: s.nvm } });
  assert.deepEqual(problems.map((row) => row.name), ["aify-env", "aify-wrapper-install"]);
  for (const row of problems) assert.ok(row.remedy.includes(s.record.commandsDir), row.remedy);
});

test("on Windows a file beside the command that would start instead is named", { skip: !WINDOWS && "extensions choose a command on Windows only" }, (t) => {
  for (const extension of [".ps1", ".exe"]) {
    const s = installed(t);
    s.write(path.join(s.record.commandsDir, `aify-env${extension}`), "left over");
    const problems = stackProblems(s.record, { env: s.env });
    assert.deepEqual(problems.map((row) => [row.name, path.extname(row.file).toLowerCase()]), [["aify-env", extension]]);
    assert.match(problems[0].remedy, /--take-over-commands/);
  }
});

/** The check itself, on the throwaway stack and an empty launcher folder. */
function check(s, ...extra) {
  const dest = path.join(s.dir, "launchers");
  fs.mkdirSync(dest, { recursive: true });
  const PATHS = Object.fromEntries(Object.keys(process.env).filter((key) => key.toLowerCase() === "path").map((key) => [key, undefined]));
  return spawnSync(process.execPath, [CHECK, "--dest", dest, "--registry", path.join(s.dir, "services.json"), "--pending", path.join(s.dir, "pending"),
    "--stack", s.root, ...extra], { encoding: "utf8", timeout: 60_000, env: { ...process.env, ...PATHS, ...s.env } });
}

test("aify-wrapper-check reports the stack's commands: none, sound, faulty and refused", (t) => {
  const s = installed(t);
  const stack = () => JSON.parse(check(s, "--json").stdout).stackCommands;
  assert.deepEqual(stack(), { ok: true, problems: [] });
  assert.match(check(s).stdout, /ok {4}the stack's own Node and commands/);

  s.write(path.join(s.nvm, "aify-env"), "npm's own");
  assert.deepEqual(stack().problems.map((row) => row.name), ["aify-env"]);
  assert.match(check(s).stdout, /FAIL {2}aify-env {2}PATH finds .*first on PATH/);

  s.save("{");
  assert.deepEqual([stack().ok, stack().problems[0].name], [false, "stack.json"]);
  fs.rmSync(path.join(s.root, "stack.json"));
  assert.equal(stack(), null);
});
