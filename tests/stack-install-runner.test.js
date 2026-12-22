#!/usr/bin/env node
// The full test of the stack's own Node and commands (scripts/stack-install/run.mjs), tried on a stand-in installer:
// it passes a correct one, it catches each known mistake by name, and it refuses to start near anything real.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { sha256Bytes } from "../lib/template-source.mjs";
import { fetchNode } from "../scripts/stack-install/fetch-node.mjs";
import { StackInstallTest } from "../scripts/stack-install/run.mjs";
import { protectedFolders, realState, refusals } from "../scripts/stack-install/sealed-profile.mjs";

const WINDOWS = process.platform === "win32";
const at = (file) => fileURLToPath(new URL(file, import.meta.url));
const INSTALLER = at("./fixtures/stack-installer/install.sh");
/** This Node with an npm of one file: copying the real one, 2,000 files a time, is most of what a full run costs. */
const NODE = fs.mkdtempSync(path.join(os.tmpdir(), "aify-small-node-"));
after(() => fs.rmSync(NODE, { recursive: true, force: true }));
for (const file of WINDOWS ? ["npm", "npm.cmd", "npx", "npx.cmd", "node_modules/npm/bin/npm-cli.js"] : ["bin/npm", "bin/npx", "lib/node_modules/npm/bin/npm-cli.js"]) {
  fs.mkdirSync(path.dirname(path.join(NODE, file)), { recursive: true });
  fs.writeFileSync(path.join(NODE, file), "");
}
fs.copyFileSync(process.execPath, path.join(NODE, WINDOWS ? "node.exe" : "bin/node"));

/** The checks that failed when the stand-in installer makes `fault`, in the parts it can show in. */
async function failures(fault, parts, names = ["aify-env"]) {
  const run = new StackInstallTest({ installer: INSTALLER, installerEnv: fault ? { STAND_IN_FAULT: fault } : {}, nodes: { a: NODE, b: NODE },
    names, say: () => {} });
  const ok = await run.run(parts);
  const failed = run.results.filter((row) => !row.ok);
  assert.equal(ok, failed.length === 0);
  return { failed: failed.map((row) => `${row.name}: ${row.detail}`), ran: run.results.length };
}

// Without aify-wrapper-install, and so without rendering a launcher, which is minutes on a busy computer: the full run has it.
test("a correct installer passes every check of every part", async () => {
  const { failed, ran } = await failures(null, undefined, ["aify-env", "aify-wrapper-check"]);
  assert.deepEqual(failed, []);
  assert.ok(ran > 40, `only ${ran} checks ran`);
});

// In the part that does not also render a launcher.
test("a correct installer's bash command starts from every shell", async () => {
  assert.deepEqual((await failures(null, ["update while a command runs"], ["aify-wrapper-install"])).failed, []);
});

const MISTAKES = {
  "node-from-path": [["switching"], /^installed: aify-env from .*not on the stack's own copy/],
  "keeps-node": [["update while a command runs"], /^the update moved the stack to the Node that is active now/],
  "overwrites": [["files that are not ours"], /^the install stops at files that are not ours/],
  "silent-off-path": [["command folder not on PATH"], /^the install says that only the PATH step is missing/],
  "plain-error-off-path": [["command folder not on PATH"], /^the install says that only the PATH step is missing: exit 78/],
  ...(!WINDOWS && { "link-from-here": [["switching"], /^a command starts through a relative link in another folder: exit/] }),
  ...(WINDOWS && { "rewrites-cmd": [["update while a command runs"], /^the command that ran across the update ended normally/],
    "bash-from-path": [["update while a command runs"], /^after the update: aify-wrapper-install from cmd: .*command not found/, ["aify-wrapper-install"]] }),
};
for (const [fault, [parts, expected, names]] of Object.entries(MISTAKES)) {
  test(`an installer that makes the mistake ${fault} is caught`, async () => {
    const { failed } = await failures(fault, parts, names);
    assert.ok(failed.some((row) => expected.test(row)), failed.join("\n") || "every check passed");
  });
}

test("a run that could reach anything real is refused, and a sealed one is not", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "aify-seal-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [root, system, home] = ["profile", "system", "home"].map((name) => path.join(dir, name));
  const protect = [path.join(home, ".local", "bin")];
  for (const folder of [root, system, ...protect]) fs.mkdirSync(folder, { recursive: true });
  const ask = (change = {}) => refusals({ root, system: [system], names: ["aify-env"], protect, ...change, env: { PATH: [path.join(root, "bin"), system].join(path.delimiter), HOME: root, ...change.env } });

  assert.deepEqual(ask(), []);
  assert.match(ask({ env: { PATH: [root, protect[0]].join(path.delimiter) } })[0], /PATH names .*bin, outside the profile/);
  assert.match(ask({ env: { HOME: home } })[0], /HOME names .*home, outside the profile/);
  assert.match(ask({ root: path.join(protect[0], "profile") }).join(), /overlaps/);
  assert.match(ask({ root: home }).join(), /overlaps/);
  fs.writeFileSync(path.join(system, WINDOWS ? "node.exe" : "node"), "");
  assert.match(ask()[0], /the system folder .* holds node/);
});

test("the real folders are protected and compared: the command folder, the stack and the version manager", () => {
  const home = path.join(os.tmpdir(), "someone");
  const env = { LOCALAPPDATA: path.join(home, "Local"), XDG_DATA_HOME: path.join(home, "data"), NVM_HOME: path.join(home, "nvm-home") };
  const folders = protectedFolders(env, home);
  for (const folder of [path.join(home, ".local", "bin"), path.join(WINDOWS ? env.LOCALAPPDATA : env.XDG_DATA_HOME, "aify"), env.NVM_HOME, path.join(home, ".claude")]) assert.ok(folders.includes(folder), folder);
  const compared = Object.keys(realState(env, home));
  assert.ok(compared.includes(env.NVM_HOME) && !compared.includes(path.join(home, ".claude")), compared.join(", "));
});

test("a run whose guard has been weakened does not start", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-weak-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const guard = path.join(dir, "guard.mjs");
  const real = fs.readFileSync(at("../scripts/stack-install/guard.mjs"), "utf8");
  for (const [what, text] of [["empty", ""], ["only warns", real.replace("process.exit(99);", "")]]) {
    assert.notEqual(text, real);
    fs.writeFileSync(guard, text);
    const said = [];
    const run = new StackInstallTest({ installer: INSTALLER, nodes: { a: NODE, b: NODE }, guard, say: (line) => said.push(line) });
    await assert.rejects(run.run(["switching"]), /refused to start:\n  the guard did not stop a bare aify-env/, what);
    assert.deepEqual([run.results, said], [[], ["# switching"]], `${what}: nothing was installed or checked`);
  }
});

test("a variable for the installer cannot reach outside the profile, or replace one of the profile's own", async () => {
  const run = (installerEnv) => new StackInstallTest({ installer: INSTALLER, installerEnv, nodes: { a: NODE, b: NODE }, names: ["aify-env"], say: () => {} }).run(["command folder not on PATH"]);
  await assert.rejects(run({ AIFY_INSTALL_WRAPPER_SOURCE: os.homedir() }), /refused to start:\n  AIFY_INSTALL_WRAPPER_SOURCE names .*outside the profile/);
  assert.equal(await run({ HOME: "nowhere", PATH: "nowhere", AIFY_INSTALL_WRAPPER_SOURCE: "github:someone/aify-wrapper#0123abc" }), true);
});

test("a downloaded Node is used only with its published checksum, and never left half unpacked", async (t) => {
  const into = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aify-fetch-")), "nodes");
  t.after(() => fs.rmSync(path.dirname(into), { recursive: true, force: true }));
  const name = `node-v24.1.0-${WINDOWS ? "win" : process.platform}-${process.arch}`, bytes = Buffer.from("an archive");
  const published = (hash) => async (url) => ({ ok: true, status: 200, arrayBuffer: async () => (url.endsWith("SHASUMS256.txt") ? Buffer.from(`${hash}  ${name}.${WINDOWS ? "zip" : "tar.gz"}\n`) : bytes) });
  const unpack = (archive, to) => { assert.deepEqual(fs.readFileSync(archive), bytes); fs.mkdirSync(path.join(to, name)); };
  await assert.rejects(fetchNode("24.1.0", into, { fetchImpl: published("0".repeat(64)), unpack }), /does not have its published SHA-256/);
  await assert.rejects(fetchNode("24.1.0", into, { fetchImpl: published(sha256Bytes(bytes)), unpack: () => { throw new Error("stopped"); } }), /stopped/);
  assert.deepEqual(fs.readdirSync(into), []);
  const folder = await fetchNode("24.1.0", into, { fetchImpl: published(sha256Bytes(bytes)), unpack });
  assert.deepEqual([folder, fs.readdirSync(into)], [path.join(into, name), [name]]);
  assert.equal(await fetchNode("24.1.0", into, { fetchImpl: () => assert.fail("asked again") }), folder);
});

test("the guard ends a bare aify-env before any of its code runs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, "aify-env.mjs");
  fs.writeFileSync(program, "process.stdout.write('STARTED')");
  const run = (...args) => spawnSync(process.execPath, ["--import", new URL("../scripts/stack-install/guard.mjs", import.meta.url).href, program, ...args], { encoding: "utf8" });
  for (const args of [[], ["--port", "1"], ["--force"], ["run"]]) assert.deepEqual([run(...args).status, run(...args).stdout], [99, ""], String(args));
  assert.equal(run("--version").stdout, "STARTED");
});
