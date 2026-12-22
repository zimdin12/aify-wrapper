#!/usr/bin/env node
// After an update of the stack, its launchers are rendered from the new package folder (lib/launcher-move.mjs): an old
// one is left behind for what still runs, and a launcher that named it would keep starting the old aify-wrapper.
//
// REAL INSTALLS, STAND-IN STACK: each package folder is a copy of this checkout's files, its own install.sh writes the
// launchers, and they are started. The stack's record is written here, in a throwaway profile.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { LauncherMove } from "../lib/launcher-move.mjs";
import { recordDirFor, rerenderLaunchers } from "../lib/launcher-rerender.mjs";
import { readRecords } from "../lib/render-record.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";
const slashes = (file) => file.split(path.sep).join("/");
const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

class Profile {
  constructor() {
    this.home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "aify-moves-")));
    made.push(this.home);
    const data = path.join(this.home, "data");
    this.stack = path.join(data, "aify");
    this.dest = path.join(this.home, ".local", "bin");
    this.registry = path.join(this.home, ".aify", "services.json");
    const client = path.join(this.home, "client");
    for (const dir of [this.dest, path.dirname(this.registry), client, this.stack]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.registry, `${JSON.stringify({ version: 1, services: {} })}\n`);
    for (const name of ["claude", "pi"]) fs.writeFileSync(path.join(client, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AIFY_|HERDR_|CLAUDE|PATH$)/i.test(name)));
    this.env = { ...base, HOME: this.home, USERPROFILE: this.home, LOCALAPPDATA: data, XDG_DATA_HOME: data, PATH: [client, process.env.PATH].join(path.delimiter) };
  }

  /** An aify-wrapper of its own version, under the stack's packages unless `at` says where. */
  wrapper(version, { template = (text) => text, at = path.join(this.stack, "packages", `2026122${version[0]}T000000Z`, "node_modules", "aify-wrapper") } = {}) {
    for (const part of ["render.sh", "install.sh", "package.json", "wrappers", "bin", "lib"]) fs.cpSync(path.join(ROOT, part), path.join(at, part), { recursive: true });
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(at, "node_modules"), WINDOWS ? "junction" : "dir");
    fs.writeFileSync(path.join(at, "VERSION"), `${version}\n`);
    for (const name of ["claude-aify.sh.in", "pi-aify.sh.in"]) {
      const file = path.join(at, "wrappers", name);
      fs.writeFileSync(file, template(fs.readFileSync(file, "utf8")));
    }
    return at;
  }

  /** The stack's record, naming `wrapper` as the installed one. */
  names(wrapper) {
    const hash = "0".repeat(64), files = Object.fromEntries(["", ...(WINDOWS ? [".cmd"] : [])].map((end) => [`aify-wrapper-connect${end}`, hash]));
    fs.writeFileSync(path.join(this.stack, "stack.json"), JSON.stringify({ version: 1, node: { version: "22.20.0", path: process.execPath, sha256: hash }, npmPrefix: null,
      commandsDir: this.dest, paths: { sha256: hash }, commands: { "aify-wrapper-connect": { package: "aify-wrapper", type: "node", script: path.join(wrapper, "bin", "aify-wrapper-connect.mjs"), files } } }));
  }

  #bash(file, args) { return spawnSync("bash", [slashes(file), ...args], { encoding: "utf8", env: this.env, cwd: this.home, timeout: 120_000 }); }

  /** `wrapper`'s own installer writes a launcher. Returns its file. */
  install(wrapper, client = "claude") {
    const own = client === "claude" ? ["--no-own-service"] : ["--service", "aify-comms", "--endpoint", "http://127.0.0.2:1"];
    const run = this.#bash(path.join(wrapper, "install.sh"), ["--client", client, ...own, "--dest", slashes(this.dest), "--registry", slashes(this.registry)]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return path.join(this.dest, `${client}-aify`);
  }

  rerender(wrapper) { return rerenderLaunchers({ dest: this.dest, registryPath: this.registry, wrapperRoot: wrapper, env: this.env }); }

  /** What the launcher says of itself when it is started. */
  version(launcher) {
    const run = this.#bash(launcher, ["--check"]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return /^claude-aify (\S+)$/m.exec(run.stdout)?.[1];
  }

  record() { return readRecords(recordDirFor(this.registry))[0]; }
}

/** A profile whose launcher was installed by 1.0.0, and whose stack now names 2.0.0. */
function updated({ template, client } = {}) {
  const profile = new Profile(), older = profile.wrapper("1.0.0"), newer = profile.wrapper("2.0.0", { template });
  profile.names(older);
  const launcher = profile.install(older, client);
  profile.names(newer);
  return { profile, older, newer, launcher };
}

const CHANGED = (text) => `${text}\n# a line of the newer template\n`;

test("an update with a changed template moves the launcher, and it starts the new aify-wrapper", () => {
  const { profile, older, newer, launcher } = updated({ template: CHANGED });
  assert.equal(profile.version(launcher), "1.0.0", "CONTROL: it starts the old one first");
  assert.deepEqual(profile.rerender(newer), [{ name: "claude-aify", state: "re-rendered", detail: `moved from ${slashes(older)}` }]);
  const text = fs.readFileSync(launcher, "utf8");
  assert.ok(text.includes(slashes(newer)) && text.includes("# a line of the newer template"));
  assert.doesNotMatch(text, /20261221T000000Z/, "nothing in it names the old folder");
  assert.equal(profile.version(launcher), "2.0.0");
  assert.deepEqual(profile.rerender(newer), [{ name: "claude-aify", state: "re-rendered", detail: "" }], "the next time it is an ordinary launcher");
});

test("when the new template cannot be rendered, the old launcher still works and its record is as it was", () => {
  const { profile, newer, launcher } = updated({ template: (text) => `${text}\n# @@A_VALUE_NOBODY_RECORDED@@\n` });
  const before = fs.readFileSync(launcher), record = profile.record();
  const [row, ...more] = profile.rerender(newer);
  assert.deepEqual([row.name, row.state, more], ["claude-aify", "failed", []]);
  assert.match(row.detail, /A_VALUE_NOBODY_RECORDED/);
  assert.deepEqual([fs.readFileSync(launcher), profile.record()], [before, record]);
  assert.equal(profile.version(launcher), "1.0.0");
});

test("a launcher that was changed by hand is left alone and named, and so is an alias", () => {
  const { profile, newer, launcher } = updated({ client: "pi" });
  const alias = path.join(profile.dest, "omp-aify");
  fs.appendFileSync(alias, "# mine\n");
  const [first, second] = profile.rerender(newer);
  assert.deepEqual([first.state, second.name, second.state], ["re-rendered", "omp-aify", "stale"]);
  assert.match(second.detail, /changed by hand/);
  assert.match(fs.readFileSync(alias, "utf8"), /# mine\n$/);

  const other = updated();
  fs.appendFileSync(other.launcher, "# mine\n");
  const before = fs.readFileSync(other.launcher, "utf8"), [row] = other.profile.rerender(other.newer);
  assert.equal(row.state, "stale");
  assert.match(row.detail, /changed by hand/);
  assert.equal(fs.readFileSync(other.launcher, "utf8"), before);
  assert.ok(fs.existsSync(launcher));
});

test("an older copy started by hand does not take the launchers back", () => {
  const profile = new Profile(), older = profile.wrapper("1.0.0", { template: CHANGED }), newer = profile.wrapper("2.0.0");
  profile.names(newer);
  const launcher = profile.install(newer);
  assert.deepEqual(profile.rerender(older).map((row) => row.state), ["stale"]);
  assert.equal(profile.version(launcher), "2.0.0");
});

test("a launcher that does not run one of the stack's packages is treated as before", () => {
  const profile = new Profile(), checkout = profile.wrapper("1.0.0", { at: path.join(profile.home, "checkout") }), newer = profile.wrapper("2.0.0", { template: CHANGED });
  profile.names(newer);
  const launcher = profile.install(checkout), [row] = profile.rerender(newer);
  assert.deepEqual([row.state, /rendered from another/.test(row.detail)], ["stale", true]);
  assert.equal(profile.version(launcher), "1.0.0");
});

test("every recorded value inside the old folder moves, in either spelling, and no other", () => {
  const profile = new Profile(), older = profile.wrapper("1.0.0"), newer = profile.wrapper("2.0.0");
  profile.names(newer);
  const move = new LauncherMove({ wrapperRoot: newer, env: profile.env }), to = slashes(newer);
  const record = { ownerRoot: slashes(older), pairs: ["WRAPPER_VERSION=1.0.0", "WRAPPER_DIR=/c/old", "A=/c/old/bin/x", `B=${slashes(older)}/lib`, "C=/c/older", "D="] };
  assert.equal(move.applies(record), true);
  assert.deepEqual(move.pairs(record), ["WRAPPER_VERSION=2.0.0", `WRAPPER_DIR=${to}`, `A=${to}/bin/x`, `B=${to}/lib`, "C=/c/older", "D="]);
});
