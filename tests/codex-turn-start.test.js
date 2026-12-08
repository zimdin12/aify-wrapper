import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CODEX_STATE_EVENTS, codexHookHash, codexHookTrustKey, codexProfileHookTrusted, codexStateCommand } from "../lib/codex-herdr-hooks.mjs";
import { codexProfileTurnStartGroup, codexProfileTurnStartMatches } from "../lib/codex-profile-turn-start.mjs";
import { sealedPath, withPath } from "./sealed-path.mjs";
import { KEY, answer, host, service } from "./turn-start-host.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
const posix = (s) => s.split(path.sep).join("/");
const runner = posix(path.join(root, "bin", "aify-turn-start.mjs"));
const state = posix(path.join(root, "bin", "aify-herdr-state.sh"));
const stateCommand = `sh "${state}" working`;
const rule = "fixture turn-start context";
const trustRow = (key, hash) => `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"\n`;

async function launch(t, endpoint, { target = true, herdr = false, subagent = false, resume = false,
  managed = resume, viaWrapper = resume, trustContext = false, trustState = resume, profile = null, trustProfile = false,
  approvalServices = {}, codexVersion = "codex-cli 0.171.0", outsideServer = false, inheritedManagedMode = false } = {}) {
  const env = host(t, { endpoint, more: approvalServices });
  const home = env.HOME;
  const registry = env.AIFY_SERVICE_REGISTRY;
  if (!target) fs.writeFileSync(registry, JSON.stringify({ version: 1, services: approvalServices }));
  env.AIFY_TEST_CODEX_VERSION = codexVersion;
  const { PATH, stubs } = sealedPath(["codex", "herdr"]);
  const stub = posix(fileURLToPath(new URL("./codex-turn-start-stub.mjs", import.meta.url)));
  fs.writeFileSync(path.join(stubs, "codex"), `#!/bin/bash\nexec node "${stub}" "$@"\n`, { mode: 0o755 });
  const out = path.join(home, "bin");
  const codex = path.join(home, "codex");
  const capture = path.join(home, "capture");
  Object.assign(env, { CODEX_HOME: codex, APPDATA: home, LOCALAPPDATA: home, AIFY_TEST_CODEX_CAPTURE: capture,
    AIFY_TEST_CODEX_SUBAGENT: subagent ? "1" : "0", HARNESS_IDENTITY: "probe-agent" });
  if (herdr) {
    env.AIFY_HERDR_PANE_FILE = path.join(home, "pane");
    env.HERDR_BIN_PATH = path.join(stubs, "herdr");
  }
  if (viaWrapper) env.AIFY_MANAGED_VIA_WRAPPER = "1";
  if (inheritedManagedMode) env.AIFY_SESSION_MODE = "managed";
  const trust = path.join(codex, "config.toml");
  fs.mkdirSync(path.join(codex, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(codex, "sessions", "thread-1.jsonl"), "");
  let config = herdr && trustState ? CODEX_STATE_EVENTS.map(([, event, value]) =>
    trustRow(codexHookTrustKey(event, { root: path.parse(home).root }), codexHookHash(event, codexStateCommand(state, value)))).join("\n") : "";
  if (trustContext) {
    const event = "user_prompt_submit";
    const key = codexHookTrustKey(event, { root: path.parse(home).root, handlerIndex: herdr ? 1 : 0 });
    config += `\n${trustRow(key, codexHookHash(event, `node "${runner}"`, false))}`;
  }
  const bridge = path.join(home, "comms bridge", "mcp", "stdio");
  const hooksFile = path.join(codex, "hooks.json");
  let hooksJson;
  if (profile) {
    const installed = path.join(bridge, "node_modules", "aify-wrapper");
    if (profile === "installed") {
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.symlinkSync(root, installed, process.platform === "win32" ? "junction" : "dir");
    }
    const gitBashRunner = posix(path.join(installed, "bin", "aify-turn-start.mjs")).replace(/^([A-Za-z]):\//, (_, drive) => `/${drive.toLowerCase()}/`);
    const cmd = 'if [ -n "${AIFY_AGENT_ID:-}" ]; then node "' + gitBashRunner + '"; fi';
    const group = { hooks: [{ type: "command", command: cmd, timeout: 5 }] };
    const unrelated = { hooks: [{ type: "command", command: "true", timeout: 2 }] };
    hooksJson = JSON.stringify({ hooks: { UserPromptSubmit: profile === "unrelated" ? [unrelated] : [unrelated, group] } });
    fs.writeFileSync(hooksFile, hooksJson);
    // Keyed as Codex keys a hooks.json hook (file, event, group, hook), in the quoting the Comms installer writes.
    if (trustProfile) config += `\n[hooks.state.'${hooksFile}:user_prompt_submit:1:0']\ntrusted_hash = "${codexHookHash("user_prompt_submit", cmd, false, 5)}"\n`;
    // Codex's agent loop skips a profile hook config.toml does not trust; only a managed launch has nobody to trust it.
    env.AIFY_TEST_CODEX_PROFILE_UNTRUSTED = managed && !trustProfile ? "1" : "0";
  }
  if (outsideServer) config += '\n[mcp_servers.fixture-comms]\ncommand = "never-run-comms"\n[mcp_servers.fixture_outside]\ncommand = "never-run-other"\n';
  fs.writeFileSync(trust, config);
  const sealed = withPath(env, PATH);
  const rendered = spawnSync("bash", [path.join(root, "install.sh"), "--client", "codex", "--service", "aify-comms", "--endpoint", "http://127.0.0.2:1",
    "--render-only", out, "--registry", registry, ...(profile ? ["--bridge-dir", bridge] : [])], { cwd: home, env: sealed, encoding: "utf8" });
  assert.equal(rendered.status, 0, rendered.stderr || rendered.error?.message);
  const flags = ["--safe", ...(inheritedManagedMode ? [] : [managed ? "--managed" : "--resident"]), ...(resume ? ["--resume", "thread-1"] : [])];
  const result = await run("bash", [path.join(out, "codex-aify"), ...flags], { cwd: home, env: sealed, encoding: "utf8", timeout: 60_000 }).catch((error) => {
    const log = path.join(home, ".aify", "sessions", "probe-agent", "codex-app-server.log");
    throw new Error(`${error.message}\nApp-server log: ${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "not written"}`);
  });
  assert.equal(fs.readFileSync(trust, "utf8"), config, "launch must not write user trust configuration");
  if (hooksJson !== undefined) assert.equal(fs.readFileSync(hooksFile, "utf8"), hooksJson, "launch must not rewrite profile hooks");
  const appArgs = JSON.parse(fs.readFileSync(`${capture}.argv`, "utf8"));
  assert.equal(appArgs.includes("--dangerously-bypass-hook-trust"), false, "the app-server's existing trust policy must not be widened");
  return { ...result, ...JSON.parse(fs.readFileSync(`${capture}.turn`, "utf8")), appArgs,
    tuiArgs: JSON.parse(fs.readFileSync(`${capture}.tui`, "utf8")), readVersion: fs.existsSync(`${capture}.version`) };
}

const approvalArgs = args => args.filter((arg, index) => args[index - 1] === "-c" && arg.includes(".default_tools_approval_mode="));
const approvalWarning = /Codex 0\.122\.0 or newer is required/g;
const approvalServices = {
  comms: { endpoint: "http://127.0.0.1:1", keyEnv: ["FIXTURE_KEY"], mcp: [
    { name: "fixture-comms", command: "node", args: ["owned.mjs"] },
    { name: "fixture-claude-channel", command: "node", args: ["channel.mjs"] },
  ] },
  dashboard: { endpoint: "http://127.0.0.1:2", sessionInject: { mcp: true }, mcp: [{ name: "fixture-dashboard", command: "node", args: ["dashboard.mjs"] }] },
};

test("managed approval intersects declared names with native inventory, excluding the registry-only channel", async (t) => {
  const options = { target: false, approvalServices, outsideServer: true, codexVersion: "codex-cli 0.122.0" };
  const managed = await launch(t, "http://127.0.0.1:1", { ...options, managed: true, viaWrapper: true, inheritedManagedMode: true });
  assert.equal(managed.readVersion, true);
  assert.deepEqual(approvalArgs(managed.appArgs), [
    'mcp_servers.fixture-comms.default_tools_approval_mode="approve"',
    'mcp_servers.fixture-dashboard.default_tools_approval_mode="approve"',
  ]);
  assert.deepEqual(approvalArgs(managed.tuiArgs), []);
  assert.doesNotMatch(managed.stderr, approvalWarning);
  const resident = await launch(t, "http://127.0.0.1:1", options);
  assert.equal(resident.readVersion, false);
  assert.deepEqual(approvalArgs(resident.appArgs), []);
  assert.doesNotMatch(resident.stderr, approvalWarning);
});

test("older or unrecognized Codex warns once only when a managed launch has registry MCPs", async (t) => {
  for (const codexVersion of ["codex-cli 0.121.9", "unknown CLI"]) {
    const result = await launch(t, "http://127.0.0.1:1", { target: false, managed: true, approvalServices, codexVersion });
    assert.deepEqual(approvalArgs(result.appArgs), []);
    assert.equal((result.stderr.match(approvalWarning) ?? []).length, 1);
  }
  const absent = await launch(t, "http://127.0.0.1:1", { target: false, managed: true, codexVersion: "unknown CLI" });
  assert.deepEqual(approvalArgs(absent.appArgs), []);
  assert.doesNotMatch(absent.stderr, approvalWarning);
});

const hook = { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: rule } };
const stateHandler = { command: stateCommand, async: true, timeout: 3 };

test("the rendered app-server gets turn-start context beside the existing Herdr handler", async (t) => {
  const receiver = await service(t, answer(rule));
  const result = await launch(t, receiver.endpoint, { herdr: true });
  assert.deepEqual(result.handlers, [stateHandler, { command: `node "${runner}"`, async: false, timeout: 3 }], "one effective prompt list contains both handlers");
  assert.deepEqual(result.added, hook, "the stub app-server must receive exact additionalContext from the runner");
  assert.deepEqual(result.input, ["fixture prompt", rule]);
  assert.equal(receiver.seen.length, 1);
  assert.equal(receiver.seen[0].headers["x-api-key"], KEY);
  assert.equal(receiver.seen[0].body.sessionKey, "thread-1");
});

const windows = process.platform === "win32";
const launchHandler = { command: `node "${runner}"`, async: false, timeout: 3 };

test(windows
  ? "Windows keeps the launch hook: Codex uses the thread shell and PowerShell rejects the sh profile hook"
  : "an upgraded Comms profile supplies context once, without shifting the Herdr hook", async (t) => {
  const receiver = await service(t, answer(rule));
  const result = await launch(t, receiver.endpoint, { herdr: true, profile: "installed" });
  assert.deepEqual(result.handlers, windows ? [stateHandler, launchHandler] : [stateHandler], "Herdr stays first and Windows retains the Node hook");
  assert.equal(receiver.seen.length, 1, "one turn-start request per prompt");
  assert.ok(windows ? result.profileFailures > 0 : result.profileFailures === 0, "fixture must observe the profile shell disagreement on Windows only");
  assert.deepEqual(result.input, ["fixture prompt", rule]);
});

test("an unrelated profile hook or a missing Comms runner does not displace turn-start", async (t) => {
  const receiver = await service(t, answer(rule));
  for (const profile of ["unrelated", "missing-runner"]) {
    const result = await launch(t, receiver.endpoint, { profile });
    assert.deepEqual(result.handlers, [{ command: `node "${runner}"`, async: false, timeout: 3 }]);
    assert.deepEqual(result.input, ["fixture prompt", rule]);
  }
  assert.equal(receiver.seen.length, 2);
});

test("a managed resume leaves context to the profile hook only once Codex trusts it", async (t) => {
  const receiver = await service(t, answer(rule));
  const resume = { resume: true, herdr: true, profile: "installed" };
  const neither = await launch(t, receiver.endpoint, resume);
  assert.deepEqual(neither.handlers, [stateHandler]);
  assert.match(neither.stderr, /turn-start context withheld: the hook is not trusted for this managed launch\./, "no hook can carry the context, and the launch must say so");
  assert.deepEqual(receiver.seen, []);
  const ours = await launch(t, receiver.endpoint, { ...resume, trustContext: true });
  assert.deepEqual(ours.handlers, [stateHandler, { command: `node "${runner}"`, async: false, timeout: 3 }],
    "Codex skips the untrusted profile hook, so the trusted launch hook must still carry the context");
  assert.equal(receiver.seen.length, 1);
  const theirs = await launch(t, receiver.endpoint, { ...resume, trustContext: true, trustProfile: true });
  assert.deepEqual(theirs.handlers, windows ? [stateHandler, launchHandler] : [stateHandler], "trust does not make a sh profile portable to Windows");
  assert.doesNotMatch(theirs.stderr, /turn-start context withheld/);
  assert.deepEqual(theirs.input, ["fixture prompt", rule]);
  assert.equal(receiver.seen.length, 2);
  if (windows) {
    const profileOnly = await launch(t, receiver.endpoint, { ...resume, trustProfile: true });
    assert.deepEqual(profileOnly.handlers, [stateHandler]);
    assert.match(profileOnly.stderr, /turn-start context withheld/);
    assert.equal(receiver.seen.length, 2, "do not grant trust to the launch hook as a side effect");
  }
});

test("the profile contract recognizes only its exact installed groups and retains their text and index", () => {
  const gitBash = '/d/Aify bridge/node_modules/aify-wrapper/bin/aify-turn-start.mjs';
  const mixed = 'D:/Aify bridge/node_modules/aify-wrapper/bin/aify-turn-start.mjs';
  const posixRunner = '/opt/Aify bridge/node_modules/aify-wrapper/bin/aify-turn-start.mjs';
  const group = (runner) => ({ hooks: [{ type: "command", command: 'if [ -n "${AIFY_AGENT_ID:-}" ]; then node "' + runner + '"; fi', timeout: 5 }] });
  const profile = (...groups) => ({ hooks: { UserPromptSubmit: groups } });
  for (const [bridge, windows, shellRunner, nativeRunner] of [
    ["D:/Aify bridge", true, gitBash, mixed],
    ["/d/Aify bridge", true, gitBash, 'd' + mixed.slice(1)],
    ["/opt/Aify bridge", false, posixRunner, posixRunner],
  ]) {
    const options = { windows };
    const expected = group(shellRunner);
    assert.deepEqual(codexProfileTurnStartGroup(bridge, options), expected);
    const wrong = [group(shellRunner.replace("Aify bridge", "Elsewhere")),
      { hooks: [{ ...expected.hooks[0], timeout: 3 }] },
      { hooks: [{ ...expected.hooks[0], async: false }] },
      { hooks: [...expected.hooks, ...expected.hooks] },
      { ...expected, matcher: "*" }];
    assert.equal(codexProfileTurnStartMatches(profile(...wrong), bridge, options), null);
    const match = codexProfileTurnStartMatches(profile(...wrong, expected), bridge, options);
    assert.deepEqual(match, { runner: nativeRunner, matches: [{ index: wrong.length, hook: expected.hooks[0] }] });
    assert.equal(codexProfileTurnStartGroup(`${bridge}/..`, options), null);
  }
});

test("the profile hook's trust is read at the key and hash codex-cli 0.169.0 reported for it", () => {
  const hook = { command: 'if [ -n "${AIFY_AGENT_ID:-}" ]; then node "/opt/fake-bridge/node_modules/aify-wrapper/bin/aify-turn-start.mjs"; fi', timeout: 5 };
  const file = "/home/someone/.codex/hooks.json";
  const row = `[hooks.state.'${file}:user_prompt_submit:0:0']\ntrusted_hash = "sha256:28759988dcbbc4f705616ebdbae87587337da16194eaed3d15a9bbf6654b3fce"\n`;
  assert.equal(codexProfileHookTrusted(row, file, 0, hook), true);
  assert.equal(codexProfileHookTrusted(row, file, 1, hook), false, "trust recorded for one group is not another group's");
  assert.equal(codexProfileHookTrusted(row, file, 0, { ...hook, timeout: 3 }), false, "a changed hook is a hook Codex has not trusted");
});

test("no target adds no command; a subagent with a configured hook makes no request", async (t) => {
  const receiver = await service(t, answer(rule));
  const absent = await launch(t, receiver.endpoint, { target: false, profile: "installed" });
  assert.deepEqual(absent.handlers, [], "no registry target means no turn-start command");
  assert.deepEqual(absent.input, ["fixture prompt"]);
  const child = await launch(t, receiver.endpoint, { subagent: true });
  assert.equal(child.handlers.length, 1, "the subagent ran through the registered hook path");
  assert.equal(child.added, null);
  assert.deepEqual(child.input, ["fixture prompt"]);
  assert.deepEqual(receiver.seen, [], "no calls from a no-target or subagent turn");
});

test("managed resume withholds only the untrusted context handler and says so", async (t) => {
  const receiver = await service(t, answer(rule));
  const before = await launch(t, receiver.endpoint, { resume: true, herdr: true });
  assert.deepEqual(before.handlers, [stateHandler], "an untrusted context handler must not be sent to the managed app-server");
  assert.match(before.stderr, /turn-start context withheld: the hook is not trusted for this managed launch\./);
  assert.equal(before.added, null);
  assert.deepEqual(receiver.seen, []);
  const admitted = await launch(t, receiver.endpoint, { resume: true, herdr: true, trustContext: true });
  assert.deepEqual(admitted.handlers[0], stateHandler, "the async handler remains first and keeps its trust key");
  assert.deepEqual(admitted.added, hook, "the new handler is admitted only by its exact trust record");
  assert.doesNotMatch(admitted.stderr, /turn-start context withheld/);
  assert.equal(receiver.seen.length, 1);
});

test("a managed fresh start without the existing bypass requires trust for context", async (t) => {
  const receiver = await service(t, answer(rule));
  const local = await launch(t, receiver.endpoint, { managed: true });
  assert.equal(local.tuiArgs.includes("--dangerously-bypass-hook-trust"), false);
  assert.deepEqual(local.handlers, [], "a managed fresh launch without the bypass must withhold an untrusted hook");
  assert.match(local.stderr, /turn-start context withheld/);
  assert.deepEqual(receiver.seen, []);

  const trusted = await launch(t, receiver.endpoint, { managed: true, trustContext: true });
  assert.deepEqual(trusted.added, hook, "a trusted local managed fresh start gets context");
  const wrapped = await launch(t, receiver.endpoint, { managed: true, viaWrapper: true });
  assert.equal(wrapped.tuiArgs.includes("--dangerously-bypass-hook-trust"), true, "wrapped fresh start keeps its existing TUI bypass");
  assert.deepEqual(wrapped.added, hook);
  assert.equal(receiver.seen.length, 2);
});

test("local managed fresh starts withhold untrusted Herdr hooks and say so", async (t) => {
  const receiver = await service(t, answer(rule));
  const fresh = { target: false, managed: true, herdr: true };
  const local = await launch(t, receiver.endpoint, fresh);
  assert.ok(!local.appArgs.some((arg) => arg.startsWith("hooks.")), "local managed fresh must withhold all untrusted Herdr hooks");
  assert.match(local.stderr, /Herdr state hooks withheld: Codex does not trust them for this managed launch\./);
  assert.ok(!local.tuiArgs.includes("--dangerously-bypass-hook-trust"));

  const trusted = await launch(t, receiver.endpoint, { ...fresh, trustState: true });
  assert.deepEqual(trusted.handlers, [stateHandler], "admitted Herdr hooks still reach a local fresh start");
  assert.doesNotMatch(trusted.stderr, /Herdr state hooks withheld/);
  const wrapped = await launch(t, receiver.endpoint, { ...fresh, viaWrapper: true });
  assert.ok(wrapped.tuiArgs.includes("--dangerously-bypass-hook-trust"));
  assert.deepEqual(wrapped.handlers, [stateHandler], "the existing wrapped fresh bypass keeps the state hook");
  assert.doesNotMatch(wrapped.stderr, /Herdr state hooks withheld/);
  assert.deepEqual(receiver.seen, []);
});
