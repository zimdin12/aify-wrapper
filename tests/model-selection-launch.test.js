// This catches missing hook registration / EXIT wiring: the sealed runtime fires the generated effective settings,
// not a test-invented reporter call. Existing module tests do not prove the launcher reaches that producer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { HOOK, hookLayout } from "./hook-layout.mjs";
import { KNOWN, launch } from "./launch-to-a-stub-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASH = process.platform === "win32" ? execFileSync("bash", ["-lc", 'cygpath -w "$(command -v bash)"'], { encoding: "utf8" }).trim() : execFileSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
const sourceFiles = {};
for (const dir of ["bin", "lib"]) for (const name of fs.readdirSync(path.join(ROOT, dir))) {
  if (!/\.(?:mjs|sh)$/.test(name)) continue;
  sourceFiles[`wrapper/${dir}/${name}`] = fs.readFileSync(path.join(ROOT, dir, name), "utf8");
}
const PRELOAD = `import fs from 'node:fs'; import path from 'node:path';
globalThis.fetch = async (url, options) => {
  // The launch step held up past the 4 s its hooks are allowed, in one block, as a busy PC does. Its next turn is where a limit would end it.
  if (process.env.STUB_SLOW_LAUNCH === "1" && process.argv[2] === "init") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4500);
  await new Promise((resolve) => setTimeout(resolve, 20)); // An answer never comes in the same tick.
  if (!String(url).endsWith('/agents/test-agent/model-selection')) throw new Error('fixture forbids external requests');
  const dir = path.join(process.env.USERPROFILE || process.env.HOME, '.aify/sessions/test-agent');
  fs.appendFileSync(path.join(dir, 'posts.jsonl'), options.body + '\\n');
  return {ok:true};
};\n`;
function runCase(forwarded = false, extraEnv = {}, fresh = false) {
  return launch("claude", ["--aify-agent", "test-agent", "--managed", ...(fresh ? [] : ["--resume", KNOWN]), "--model", "provider/a", ...(forwarded ? ["--settings", "{\"hooks\":{}}"] : [])], {
    env: {
      AIFY_AGENT_ID: "test-agent", AIFY_SESSION_MODE: "managed", AIFY_ENV_INSTANCE: "test-instance", AIFY_ENV_URL: "http://127.0.0.1:45678", AIFY_LIFETIME: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      STUB_FRESH_MODEL: fresh ? "1" : "0", STUB_BASH: BASH, ProgramFiles: ({ dir }) => path.join(dir, "program-files"),
      NODE_OPTIONS: ({ dir }) => `--import=${pathToFileURL(path.join(dir, "preload.mjs")).href}`,
      ...(process.env.USERNAME ? { USERNAME: process.env.USERNAME } : {}), ...(process.env.USERDOMAIN ? { USERDOMAIN: process.env.USERDOMAIN } : {}), ...extraEnv,
    },
    files: {
      ...sourceFiles,
      "preload.mjs": PRELOAD,
      "bridge/claude-channel.js": "// Channel presence fixture; the sealed runtime does not start MCP servers.\n",
      "stubs/reg.cmd": "@echo off\r\necho ERROR: The system was unable to find the specified registry key. 1>&2\r\nexit /b 1\r\n",
      "<home>/.claude.json": ({ bridge }) => JSON.stringify({ mcpServers: { "aify-comms-channel": { command: "node", args: [path.join(bridge, "claude-channel.js")] } } }),
      "stubs/model-runtime.mjs": fs.readFileSync(path.join(ROOT, "tests/model-selection-runtime-stub.mjs"), "utf8"),
      "stubs/claude": `#!/bin/bash\nexec node "$(dirname "$0")/model-runtime.mjs" "$@"\n`,
      "<home>/.aify/env/test-instance.json": JSON.stringify({ instance: "test-instance", pid: process.pid, startedAt: new Date().toISOString(), url: "http://127.0.0.1:45678" }),
    },
  });
}
function posts(result) { return (result.sessionFiles["test-agent/posts.jsonl"] || "").trim().split("\n").filter(Boolean).map(JSON.parse); }

// Independently exercise Stop's two producers: a duplicate JSON key could erase either model or Herdr hooks.
for (const [herdr, fresh] of [[false, false], [true, false], [false, true]]) test(`rendered ${herdr ? "Herdr/activity" : fresh ? "fresh" : "plain"} launcher scans at start, switch, prompt and end, adds no model hook to a prompt or stop, and drains an unprompted last pick before releasing ownership`, () => {
  const result = runCase(false, herdr ? { AIFY_HERDR_PANE_FILE: ({ dir }) => path.join(dir, "fixture-pane.json"), AIFY_FILE_ACTIVITY: "1" } : {}, fresh);
  assert.equal(result.run.status, 17, result.run.stderr);
  const proof = JSON.parse(result.sessionFiles["test-agent/runtime-proof.json"]);
  assert.deepEqual(proof.fired, ["SessionStart", "PostModelSwitch", "UserPromptSubmit", "SessionEnd"], "native effective settings lost a scan trigger");
  assert.equal(Object.hasOwn(proof.own, "modelPicker"), false);
  // #40: every registration, so a prompt or stop that starts model work, or a neighbour lost with it, changes this.
  assert.deepEqual(hookLayout(proof.own.hooks), {
    SessionStart: [["", HOOK.capture, HOOK.resident, HOOK.model, HOOK.turn]],
    UserPromptSubmit: [["", HOOK.capture, ...(herdr ? [HOOK.herdr("working")] : []), HOOK.turn]],
    PostToolUse: [["", HOOK.tool("success")]], PostToolUseFailure: [["", HOOK.tool("failure")]],
    ...(herdr ? {
      Notification: [["permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input", HOOK.herdr("blocked")]],
      PermissionRequest: [["", HOOK.herdr("blocked")]], Stop: [["", HOOK.herdr("idle")]], StopFailure: [["", HOOK.herdr("idle")]],
    } : {}),
    PostModelSwitch: [["", HOOK.model]], SessionEnd: [["", HOOK.model]],
  });
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const commands = proof.own.hooks[event].flatMap((group) => group.hooks).map((hook) => hook.command);
    assert.ok(commands.some((cmd) => cmd.includes("claude-session-hook.js")), "session capture displaced");
    assert.ok(commands.some((cmd) => cmd.includes("aify-turn-start.mjs")), "turn-start displaced");
  }
  const sent = posts(result); assert.equal(sent.length, 5, "launch + four completions, including the prompt's B and EXIT-only B");
  assert.equal(sent[0].source, "launch"); assert.equal(sent[0].value, "provider/a");
  assert.deepEqual(sent.slice(1).map((body) => body.value), ["provider/a", "provider/b", "provider/a", "provider/b"]);
  for (let i = 1; i < sent.length; i++) { assert.equal(sent[i].session, KNOWN); assert.equal(sent[i].source, "model-command"); if (i > 1) assert.ok(sent[i].endOffset > sent[i - 1].endOffset); }
});

// The registered hook must hand Claude a systemMessage, the only hook output it shows, for a pick it cannot save.
test("a model in no picker list is saved by the registered hook; a pick without a usable name is told once, at EXIT on the launcher's stderr", () => {
  const result = runCase(false, { STUB_UNLISTED: "1" });
  assert.equal(result.run.status, 17, result.run.stderr);
  const proof = JSON.parse(result.sessionFiles["test-agent/runtime-proof.json"]);
  assert.deepEqual(posts(result).map((body) => body.value), ["provider/a", "provider/c", null, null], result.run.stderr);
  const [d, e] = [["D", "its name is not one"], ["E", "Claude did not say which model"]].map(([label, why]) => new RegExp(`^\\[claude-aify\\] the model pick "${label}" was not saved for test-agent: ${why}`));
  assert.deepEqual(proof.said.map(([event, out]) => [event, Boolean(out)]), [["SessionStart", false], ["PostModelSwitch", false], ["PostModelSwitch", true], ["SessionEnd", false]]);
  assert.match(JSON.parse(proof.said[2][1]).systemMessage, d);
  const lines = result.run.stderr.split(/\r?\n/).filter((line) => line.includes("was not saved")); assert.equal(lines.length, 1, result.run.stderr); assert.match(lines[0], e);
});

// Two running agents were found with saving off since launch: the launch step had passed its own limit.
test("a launch step slower than a hook's limit still reports its model, and every pick of the session is saved", () => {
  const result = runCase(false, { STUB_SLOW_LAUNCH: "1" });
  assert.equal(result.run.status, 17, result.run.stderr); assert.doesNotMatch(result.run.stderr, /deadline/);
  assert.deepEqual(posts(result).map((body) => body.value), ["provider/a", "provider/a", "provider/b", "provider/a", "provider/b"]);
});

test("forwarded native settings stay effective; one general warning and explicit launch report survive", () => {
  const result = runCase(true); assert.equal(result.run.status, 17, result.run.stderr);
  const proof = JSON.parse(result.sessionFiles["test-agent/runtime-proof.json"]);
  assert.deepEqual(proof.fired, [], "operator's effective empty hooks were overridden");
  const sent = posts(result); assert.equal(sent.length, 1); assert.equal(sent[0].source, "launch"); assert.equal(sent[0].value, "provider/a");
  assert.equal((result.run.stderr.match(/forwarded --settings may replace the wrapper's hooks/g) || []).length, 1, result.run.stderr);
  assert.doesNotMatch(result.run.stderr, /model-command reporting disabled|model-command values unresolved/, 'duplicate reporting-only warning');
});
