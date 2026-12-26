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
import { registryPairs } from "../lib/launcher-rerender.mjs";
import { KEY, approvals, commsSpec, makeHost, manifestFor, runConnect, startService } from "./connect-fixture.mjs";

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
  assert.equal(stackRoot({ env: { LOCALAPPDATA: "Local" }, home: "C:\\Users\\u", platform: "win32" }), "C:\\Users\\u\\AppData\\Local\\aify");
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

// Env's own file, copied: every repository that reads the record tests its reader against it.
const EXAMPLES = fs.readFileSync(new URL("./fixtures/stack-install-v1-examples.json", import.meta.url), "utf8");
for (const { name, platform, text, verdict } of JSON.parse(EXAMPLES)) {
  test(`Env's example record, ${name} (${platform}): ${verdict}`, () => {
    const read = readStackRecord("/root", { platform: platform === "win32" ? "win32" : "linux", io: { readFileSync: () => text } });
    assert.equal(read.state, verdict, read.problem);
    if (verdict === "refused") assert.ok(read.problem, "a refusal says why");
    else assert.deepEqual(read.record, JSON.parse(text));
  });
}

const SHARED = process.env.AIFY_ENV_REPO && path.join(process.env.AIFY_ENV_REPO, "docs", "stack-install-v1-examples.json");
test("the copied examples are Env's own", { skip: !SHARED ? "AIFY_ENV_REPO is not set" : !fs.existsSync(SHARED) && "that Env checkout has no examples yet" }, () => {
  assert.deepEqual(JSON.parse(EXAMPLES), JSON.parse(fs.readFileSync(SHARED, "utf8")));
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

test("a copy that npm left in its global folder is named with npm's own way to remove it", (t) => {
  for (const modules of [["nvm", "node_modules"], ["lib", "node_modules"]]) { // Windows, and elsewhere for nvm/bin
    const s = installed(t);
    s.write(path.join(s.nvm, "aify-env"), "npm's own");
    fs.mkdirSync(path.join(s.dir, ...modules, "aify-env"), { recursive: true });
    const [problem, ...more] = stackProblems(s.record, { env: s.env });
    assert.deepEqual([problem.remedy, more], ["npm uninstall -g aify-env aify-wrapper", []]);
  }
});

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

test("aify-wrapper-connect uses the aify-env the record names, and never guesses past a refused record", (t) => {
  const s = installed(t);
  const CONNECT = fileURLToPath(new URL("../bin/aify-wrapper-connect.mjs", import.meta.url));
  // An empty PATH: asking npm for its global root would find nothing.
  const connect = () => spawnSync(process.execPath, [CONNECT, "aify-comms", "http://127.0.0.2:1", "--registry", path.join(s.dir, "services.json"), "--dest", s.dir],
    { encoding: "utf8", timeout: 60_000, env: { HOME: s.dir, USERPROFILE: s.dir, LOCALAPPDATA: s.dir, XDG_DATA_HOME: s.dir, TEMP: s.dir, TMP: s.dir, TMPDIR: s.dir, PATH: s.nvm, SystemRoot: process.env.SystemRoot ?? "" } }).stderr;
  assert.doesNotMatch(connect(), /is not installed/);

  const script = s.record.commands["aify-env"].script;
  fs.rmSync(script);
  assert.ok(connect().includes(`aify-env is not installed (${script})`), "the recorded script is the one it looks for");

  s.save("{");
  assert.match(connect(), /stack\.json is refused: it is not valid JSON/);
});

test("connect records the stack's Node for both servers and the development channel starts it", async (t) => {
  const s = installed(t), host = makeHost();
  const node = path.join(s.root, "stack copy", path.basename(process.execPath));
  fs.mkdirSync(path.dirname(node));
  fs.copyFileSync(process.execPath, node);
  s.record.node = { version: process.versions.node, path: node, sha256: sha(fs.readFileSync(node)) };
  s.save(s.record);
  const env = { LOCALAPPDATA: s.dir, XDG_DATA_HOME: s.dir, PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
  const plugin = "claude-channel-plugin.mjs";
  fs.writeFileSync(path.join(host.root, plugin), "// fixture plugin\n");
  fs.writeFileSync(path.join(host.root, "claude-channel.js"), "process.stdout.write(process.execPath);\n");
  const spec = commsSpec(host, {}, manifestFor(host, ["server.js", "claude-channel.js", plugin]));
  spec.fixed.channel = { server: "aify-comms-channel", plugin: "aify-channel@aify-local" };
  spec.artifacts[0].entries.push(plugin);
  const service = await startService({ spec });
  t.after(() => service.close());
  const run = await runConnect(host, [spec.name, service.url, "--key-file", host.keyFile(KEY), ...approvals(spec)], { env });
  assert.equal(run.status, 0, run.stderr);
  const registry = host.registryBytes().toString();
  const rows = JSON.parse(registry).services[spec.name].mcp;
  assert.deepEqual(rows.map(row => row.command), Array(2).fill(node.split(path.sep).join("/")));
  const { pairs } = registryPairs(registry, "claude-aify.sh.in", {}, spec.name);
  const plan = pairs.find(p => p.startsWith("CLAUDE_CHANNEL_PLAN_B64=")).slice("CLAUDE_CHANNEL_PLAN_B64=".length);
  const options = { cwd: host.home, encoding: "utf8", windowsHide: true, timeout: 15000,
    env: { ...process.env, ...env, HOME: host.home, USERPROFILE: host.home, AIFY_CHANNEL_DECLARED_PLAN: plan, AIFY_CHANNEL_SERVICE: "" } };
  const route = spawnSync(process.execPath, [fileURLToPath(new URL("../lib/channel-route-cli.mjs", import.meta.url))], options);
  assert.equal(route.status, 0, route.stderr);
  const lines = route.stdout.split(/\r?\n/);
  assert.equal(lines[0], "dev", lines[1]);
  const server = JSON.parse(Buffer.from(lines[5], "base64")).mcpServers[spec.fixed.channel.server];
  const started = spawnSync(server.command, server.args, options);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(fs.realpathSync(started.stdout), fs.realpathSync(node));
});

for (const fault of ["unreadable record", "missing Node"]) {
  test(`connect refuses a stack with ${fault} before staging even with an explicit Env program`, async (t) => {
    const s = installed(t), host = makeHost(), spec = commsSpec(host);
    if (fault === "missing Node") fs.unlinkSync(s.record.node.path);
    else s.save("{");
    const service = await startService({ spec });
    t.after(() => service.close());
    const run = await runConnect(host, [spec.name, service.url, "--key-file", host.keyFile(KEY), ...approvals(spec)],
      { env: { LOCALAPPDATA: s.dir, XDG_DATA_HOME: s.dir } });
    assert.equal(run.status, 78, run.stderr);
    assert.match(run.stderr, fault === "missing Node" ? /recorded Node.*missing/ : /stack\.json is refused/);
    assert.deepEqual(host.calls(), []);
    assert.equal(fs.existsSync(host.registry), false);
  });
}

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
