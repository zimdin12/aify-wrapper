#!/usr/bin/env node
// A launcher beside aify-env's `aify-commands.paths` runs aify's programs on the Node named there, and hands it on as
// AIFY_NODE; the agent's own `node` stays PATH's (bin/aify-node.sh). The Nodes here are small scripts that say who they are.
// With real old Nodes and the real install: scripts/stack-install/run.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const slashes = (file) => file.split(path.sep).join("/");
const HELPER = slashes(path.join(ROOT, "bin", "aify-node.sh"));
const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

/** A command folder with a launcher's file in it, a stand-in for the stack's Node and one for the user's. */
function world({ paths = "node=../node/22.20.0/node\r\nbash=x\r\n" } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "aify n\u00f6de ")));
  made.push(root);
  const put = (text, ...at) => { const file = path.join(root, ...at); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); return file; };
  put("#!/bin/sh\necho stack \"$@\"\n", "node", "22.20.0", "node");
  put("#!/bin/sh\necho user \"$@\"\n", "user", "node");
  if (paths !== null) put(paths, "bin", "aify-commands.paths");
  const launcher = put("", "bin", "claude-aify");
  const run = (script, env = {}, from = launcher) => spawnSync("bash", ["-c", `set -euo pipefail; PATH="$(cd "$USER_NODE" && pwd):$PATH"; . '${HELPER}'; aify_stack_node "$LAUNCHER" || exit $?; ${script}`],
    { encoding: "utf8", env: { ...process.env, AIFY_NODE: "", USER_NODE: slashes(path.join(root, "user")), LAUNCHER: slashes(from), ...env } });
  return { root, put, launcher, run };
}

test("our programs run on the recorded Node, and the agent's own node is still the user's", () => {
  const { root, run } = world();
  const { stdout, stderr } = run(`node a "b c"; MSYS_NO_PATHCONV=1 node x; echo "$(node y)"; sh -c 'node z; "$AIFY_NODE" w'; echo "$AIFY_HOOK_NODE"`);
  const file = `${slashes(path.join(root, "bin"))}/../node/22.20.0/node`;
  assert.deepEqual(stdout.trim().split("\n"), ["stack a b c", "stack x", "stack y", "user z", "stack w", `\\"${file}\\"`], stderr);
});

test("a launcher reached through a relative link takes the Node beside its real file", { skip: process.platform === "win32" && "links need a privilege there" }, () => {
  const { root, run, launcher } = world(), link = path.join(root, "links", "deeper", "claude-aify");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), launcher), link);
  assert.equal(run("node", {}, link).stdout, "stack\n");
});

test("without the file it is PATH's node, also when AIFY_NODE was inherited", () => {
  const { run } = world({ paths: null });
  const { stdout } = run('node a; echo "${AIFY_NODE-unset} $AIFY_HOOK_NODE"', { AIFY_NODE: "/somewhere/else/node" });
  assert.deepEqual(stdout.trim().split("\n"), ["user a", "unset node"]);
});

test("a recorded Node that is gone, or not named, stops the launcher and names the remedy", () => {
  for (const paths of ["node=../node/21.0.0/node\n", "aify-env=x\n"]) {
    const { status, stdout, stderr } = world({ paths }).run("echo went-on");
    assert.deepEqual([status, stdout], [78, ""]);
    assert.match(stderr, /^\[claude-aify\] the Node that aify-env's install recorded is not there.*Run aify-env's install again\.$/m);
  }
});

test("a failed program says when Node is the reason: missing, or too old; and not when it is not", () => {
  const { root, put, run } = world({ paths: null });
  const ask = (version) => { put(version === null ? "#!/bin/sh\nexit 127\n" : `#!/bin/sh\necho ${version}\n`, "user", "node"); return run("aify_node_is_the_reason && echo yes || echo no"); };
  assert.ok(root);
  for (const [version, said, answer] of [[null, /Node is missing/, "yes"], ["18.20.8", /Node 18\.20\.8 is active, and aify needs 22\.20/, "yes"], ["22.20.0", /^$/, "no"]]) {
    const { stdout, stderr } = ask(version);
    assert.equal(stdout.trim(), answer, String(version));
    assert.match(stderr, said);
  }
});

const PYTHON = ["python3", "python"].find((name) => spawnSync(name, ["--version"], { encoding: "utf8" }).status === 0);

test("the Hermes plugins start their programs on AIFY_NODE, else on PATH's node", { skip: !PYTHON && "neither python3 nor python runs here" }, () => {
  const driver = `
import importlib.util, json, shutil, subprocess, sys
started = []
class Stop(Exception): pass
def start(argv, *a, **k): started.append(argv[0]); raise Stop()
subprocess.run = subprocess.Popen = start
shutil.which = lambda name: "PATH-" + name
for name, call in (("hermes-turn-start", lambda m: m._context(session_id="s")), ("hermes-file-activity", lambda m: m._hand_off({}, "success"))):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), sys.argv[1] + "/" + name + ".py")
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    try: call(module)
    except Stop: pass
print(json.dumps(started))`;
  for (const [AIFY_NODE, expected] of [["C:/stack/node", "C:/stack/node"], ["", "PATH-node"]]) {
    const { stdout, stderr } = spawnSync(PYTHON, ["-B", "-c", driver, path.join(ROOT, "lib")], { encoding: "utf8", env: { ...process.env, AIFY_NODE } });
    assert.deepEqual(JSON.parse(stdout || "null"), [expected, expected], stderr);
  }
});

/** The lines of `text` that start a bare `node` where the shell function is not seen, or write it into a hook. */
function bareNodes(text) {
  const past = /\b(?:exec|nohup|env|timeout|gtimeout|setsid|xargs|nice|stdbuf|sudo)\b[^|;&()`]*?\snode\s/;
  const hook = /command\\*"\s*:\s*\\*"node\s/;
  return text.split("\n").filter((line) => !/^\s*#/.test(line) && (past.test(line) || hook.test(line)));
}

test("no launcher or helper starts node past the function, or names it in a hook", () => {
  for (const caught of ["  exec node x", "nohup node x &", "$_t env -u A -u B node --input", 'timeout 5 node "$x"', '\\"command\\": \\"node \\\\\\"x', '"command": "node \\"%s']) assert.equal(bareNodes(caught).length, 1, `CONTROL: ${caught}`);
  for (const fine of ['node "$x"', 'command -v node >/dev/null', '# exec node x', 'nohup "${AIFY_NODE:-node}" x', 'env A=1 sh; node x']) assert.equal(bareNodes(fine).length, 0, `CONTROL: ${fine}`);
  const files = ["wrappers", "bin"].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir)).filter((name) => /\.sh(\.in)?$/.test(name)).map((name) => path.join(ROOT, dir, name)));
  assert.ok(files.length > 15, `only ${files.length} files`);
  assert.deepEqual(files.flatMap((file) => bareNodes(fs.readFileSync(file, "utf8")).map((line) => `${path.basename(file)}: ${line.trim()}`)), []);
});

test("the helpers that are started with sh take it from the environment", () => {
  const { root, put } = world(), told = path.join(root, "told"), bridge = path.join(root, "bridge");
  const own = put(`#!/bin/sh\necho "$@" > '${slashes(told)}'\n`, "own", "node");
  put("", "bridge", "agent-state-event.mjs");
  const script = slashes(path.join(ROOT, "bin", "aify-runtime-exited.sh"));
  const { status } = spawnSync("sh", [script, slashes(bridge)], { env: { ...process.env, AIFY_AGENT_ID: "x", AIFY_NODE: slashes(own) } });
  assert.equal(status, 0);
  assert.match(fs.readFileSync(told, "utf8"), /agent-state-event\.mjs turn-end/);
  assert.ok(fs.readFileSync(path.join(ROOT, "bin", "aify-herdr-state.sh"), "utf8").includes('[ -z "${AIFY_NODE:-}" ] || node() { "$AIFY_NODE" "$@"; }'));
});

test("each launcher takes the Node before its first helper can start one", () => {
  for (const name of fs.readdirSync(path.join(ROOT, "wrappers")).filter((file) => file.endsWith(".sh.in"))) {
    const text = fs.readFileSync(path.join(ROOT, "wrappers", name), "utf8");
    const at = text.indexOf('aify_stack_node "${BASH_SOURCE[0]}" || exit 78'), lease = text.indexOf("aify-lease.sh\"");
    assert.ok(at > 0 && at < lease, name);
  }
});
