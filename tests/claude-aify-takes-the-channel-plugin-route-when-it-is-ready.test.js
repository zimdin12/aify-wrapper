#!/usr/bin/env node
// claude-aify starts the aify channel as a plugin, with no development-channels prompt, when every channel server the
// session runs is ready for it (lib/channel-route.mjs); as today's development channel when its server is configured;
// and refuses to start deaf when neither is. It exports AIFY_CHANNEL_ROUTE on every route, because each configured
// channel server reads it to decide whether it claims messages.
//
// A REAL rendered launcher run to a stub claude. The run's wrapper directory gets this package's route modules, its
// bridge gets channel scripts that declare the producer gate (or not), and its HOME gets Claude's files. The plugin
// route needs the managed policy, which on Windows is the per-user registry value: a `reg.cmd` stub on the run's PATH
// answers for it (the run's PATH holds no System32, so the real reg.exe is out of reach). Elsewhere the policy is an
// admin file outside HOME, so the plugin route's launcher runs are Windows-only; the decision itself is covered on
// every platform by the-channel-route-reads-every-channel-the-session-runs.test.js.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { withOurChannel } from "../lib/channel-policy.mjs";
import { PLUGIN_ID } from "../lib/channel-route.mjs";
import { launch } from "./launch-to-a-stub-runtime.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const ONLY_WINDOWS = !WIN && "the managed policy is an admin file outside HOME here";
const posix = (p) => p.split(String.fromCharCode(92)).join("/");

/** This package's route modules, placed in the run's wrapper directory. */
const ROUTE_MODULES = Object.fromEntries(["channel-route-cli.mjs", "channel-route.mjs", "channel-policy.mjs", "main-module.mjs"]
  .map((name) => [`wrapper/lib/${name}`, fs.readFileSync(path.join(ROOT, "lib", name), "utf8")]));

/**
 * A reg.cmd that answers `reg export` of the per-user policy key with `policy` (a .reg file, ASCII, as the reader
 * accepts it without a BOM) and finds nothing else. `policy` must hold no cmd metacharacter.
 */
const regStub = (policy) => [
  "@echo off",
  `if /I "%1"=="export" if /I %2=="HKCU\\SOFTWARE\\Policies\\ClaudeCode" (`,
  "  > %3 echo Windows Registry Editor Version 5.00",
  "  >> %3 echo.",
  "  >> %3 echo [HKEY_CURRENT_USER\\SOFTWARE\\Policies\\ClaudeCode]",
  `  >> %3 echo "Settings"="${policy.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`,
  "  exit /b 0",
  ")",
  "echo ERROR: The system was unable to find the specified registry key or value. 1>&2",
  "exit /b 1",
  "",
].join("\r\n");

const GATED = "export const CHANNEL_PRODUCER_GATE = 1;\n";
const GATED_BRIDGE = { "bridge/claude-channel.js": GATED, "bridge/claude-channel-plugin.mjs": 'import { runChannel } from "./claude-channel.js";\n' };
/** ~/.claude.json with the user-scope channel server the development route loads, running `script` in the bridge. */
const userScopeServer = (script = "claude-channel.js") => ({
  "<home>/.claude.json": ({ bridge }) => JSON.stringify({ mcpServers: { "aify-comms-channel": { command: "node", args: [path.join(bridge, script)] } } }),
});
const PLUGIN_INSTALLED = {
  "stubs/reg.cmd": regStub(withOurChannel("").text),
  "<home>/.claude/plugins/installed_plugins.json": ({ home }) =>
    JSON.stringify({ version: 2, plugins: { [PLUGIN_ID]: [{ scope: "user", installPath: path.join(home, "cache", "aify-channel") }] } }),
  "<home>/cache/aify-channel/.claude-plugin/plugin.json": ({ bridge }) =>
    JSON.stringify({ name: "aify-channel", mcpServers: { "aify-comms-channel": { command: "node", args: [path.join(bridge, "claude-channel-plugin.mjs")] } } }),
};
const READY = { ...ROUTE_MODULES, ...GATED_BRIDGE, ...userScopeServer(), ...PLUGIN_INSTALLED };

/** Launch, keeping a copy of the strict MCP config when there is one. */
function run(files, { args = ["--safe", "do x"], env = {}, missingHelper = false, registry, configExit } = {}) {
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), "aify-channel-route-"));
  const copy = path.join(keep, "mcp.json");
  const result = launch("claude", args, {
    files, registry,
    // A known Program Files holding no ClaudeCode admin policy: an unknown one would decline the plugin route (CR5).
    env: { ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}), ProgramFiles: path.join(keep, "no-program-files"), ...env },
    edit: (text) => {
      if (missingHelper) text = text.replace("/bin/aify-claude-channel.sh", "/missing/bin/aify-claude-channel.sh");
      if (configExit !== undefined) {
        // The launcher's config refusal is one named value; a renamed or moved definition must fail here, not pass by default.
        assert.equal(text.split("\nHARNESS_EXIT_CONFIG=78\n").length, 2, "the launcher no longer defines HARNESS_EXIT_CONFIG once");
        text = text.replace("\nHARNESS_EXIT_CONFIG=78\n", `\nHARNESS_EXIT_CONFIG=${configExit}\n`);
      }
      return text.replace("  # Strict mode (AIFY_CLAUDE_STRICT_MCP=1): only the config above is visible",
        `  cp "$AIFY_MCP_CONFIG" "${posix(copy)}"\n  # Strict mode (AIFY_CLAUDE_STRICT_MCP=1): only the config above is visible`);
    },
  });
  const config = fs.existsSync(copy) ? JSON.parse(fs.readFileSync(copy, "utf8")) : null;
  fs.rmSync(keep, { recursive: true, force: true });
  return { ...result, config };
}

const DEV = ["--dangerously-load-development-channels", "server:aify-comms-channel"];
const PLUGIN = ["--channels", "plugin:aify-channel@aify-local"];

function declaredFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-declared-channel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "claude-channel.js");
  const pluginScript = path.join(dir, "claude-channel-plugin.mjs");
  fs.writeFileSync(script, GATED);
  fs.writeFileSync(pluginScript, "// the installed plugin entry\n");
  const channel = { server: "declared-notify", plugin: "declared-plugin@owned-market" };
  const registry = { version: 1, services: { "aify-comms": {
    endpoint: "http://127.0.0.2:1", endpointEnv: ["NOTICE_ENDPOINT"], channel,
    mcp: [{ name: channel.server, command: "node", args: [script] }],
  } } };
  return { registry, channel, script, pluginScript,
    env: { HARNESS_ENDPOINT: "http://127.0.0.2:3", NOTICE_ENDPOINT: "operator-owned" } };
}

for (const strict of [false, true]) test(`declared ${strict ? "strict" : "default"} development uses only a per-server endpoint`, (t) => {
  const { registry, channel, script, env } = declaredFixture(t);
  const result = run(ROUTE_MODULES, { registry, env: { ...env, AIFY_CLAUDE_STRICT_MCP: strict ? "1" : "0" } });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.deepEqual(result.args.slice(0, 2), [DEV[0], `server:${channel.server}`]);
  const session = Object.entries(result.sessionFiles).find(([name]) => name.endsWith("/mcp.json"));
  const config = strict ? result.config : JSON.parse(session?.[1] ?? "{}");
  assert.deepEqual(config.mcpServers?.[channel.server], { command: "node", args: [script], env: { NOTICE_ENDPOINT: env.HARNESS_ENDPOINT } });
  assert.equal(result.started.NOTICE_ENDPOINT, "operator-owned");
  assert.equal(result.started.AIFY_CHANNEL_ENDPOINT, undefined);
  assert.equal(result.started.AIFY_CHANNEL_SERVICE, undefined);
});

test("a declared plugin gets the fixed service and endpoint bindings, not a global copy of endpointEnv", { skip: ONLY_WINDOWS }, (t) => {
  const { registry, channel, pluginScript, env } = declaredFixture(t);
  const files = { ...ROUTE_MODULES,
    "stubs/reg.cmd": regStub(JSON.stringify({ allowedChannelPlugins: [{ plugin: "declared-plugin", marketplace: "owned-market" }] })),
    "<home>/.claude/plugins/installed_plugins.json": ({ home }) =>
      JSON.stringify({ plugins: { [channel.plugin]: [{ scope: "user", installPath: path.join(home, "cache", "declared") }] } }),
    "<home>/cache/declared/.claude-plugin/plugin.json": JSON.stringify({ name: "declared-plugin",
      mcpServers: { [channel.server]: { command: "node", args: [pluginScript] } } }),
  };
  const result = run(files, { registry, env });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.deepEqual(result.args.slice(0, 2), ["--channels", `plugin:${channel.plugin}`]);
  assert.equal(result.started.AIFY_CHANNEL_SERVICE, "aify-comms");
  assert.equal(result.started.AIFY_CHANNEL_ENDPOINT, env.HARNESS_ENDPOINT);
  assert.equal(result.started.NOTICE_ENDPOINT, "operator-owned");
  assert.deepEqual(Object.keys(result.sessionFiles).filter(name => name.endsWith("/mcp.json")), []);
});

test("missing channel setup still permits --check but refuses to start Claude", () => {
  const files = { ...ROUTE_MODULES, ...GATED_BRIDGE, ...userScopeServer() };
  const checked = run(files, { args: ["--safe", "--check"], missingHelper: true });
  assert.equal(checked.run.status, 0, checked.run.stderr);
  assert.match(checked.run.stdout, /nothing was started/i);
  assert.deepEqual(checked.args, []);
  const refused = run(files, { missingHelper: true });
  assert.deepEqual({ status: refused.run.status, named: /channel helper .*aify-claude-channel\.sh/.test(refused.run.stderr), args: refused.args },
    { status: 78, named: true, args: [] }, "a missing helper must not silently launch without its channel setup");
});

test("the development server configured, no plugin: the development channel, and the route exported", () => {
  const { run: r, args, started } = run({ ...ROUTE_MODULES, ...GATED_BRIDGE, ...userScopeServer() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(args.slice(0, 2), DEV);
  assert.match(args[2], /^--/, "a flag follows the channel's one value");
  assert.equal(started.AIFY_CHANNEL_ROUTE, "dev");
});

test("no channel server configured and no plugin: refused with the repair, and Claude never starts", () => {
  const { run: r, args } = run(ROUTE_MODULES);
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /would start with no channel: no aify-comms-channel server is configured/);
  assert.match(r.stderr, /Re-run the service's installer/);
  assert.deepEqual(args, [], "claude was started");
});

test("ready: --channels with the plugin, the route and the endpoint exported for its server", { skip: ONLY_WINDOWS }, () => {
  const { run: r, args, started } = run(READY);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(args.slice(0, 2), PLUGIN, args.join(" "));
  assert.match(args[2], /^--/, "a flag follows the channel's one value");
  assert.ok(!args.includes("--dangerously-load-development-channels"), args.join(" "));
  assert.equal(started.AIFY_CHANNEL_ROUTE, "plugin");
  assert.equal(started.AIFY_SERVER_URL, "http://127.0.0.2:1");
  assert.equal(started.CLAUDE_MCP_SERVER_URL, "http://127.0.0.2:1");
});

test("strict mode on a bridge without claude-channel.js: refused with the repair, and Claude never starts", () => {
  const partial = { ...ROUTE_MODULES, "bridge/claude-channel-plugin.mjs": GATED_BRIDGE["bridge/claude-channel-plugin.mjs"], ...userScopeServer() };
  const { run: r, args } = run(partial, { env: { AIFY_CLAUDE_STRICT_MCP: "1" } });
  assert.equal(r.status, 78, r.stderr);
  assert.match(r.stderr, /strict mode runs .*claude-channel\.js, which is missing/);
  assert.deepEqual(args, [], "claude was started");
  const healthy = run({ ...ROUTE_MODULES, ...GATED_BRIDGE, ...userScopeServer() }, { env: { AIFY_CLAUDE_STRICT_MCP: "1" } });
  assert.equal(healthy.run.status, 0, healthy.run.stderr);
  assert.deepEqual(healthy.args.slice(0, 2), DEV, "the same strict launch with the script keeps the development channel");
});

test("every channel refusal exits with the launcher's HARNESS_EXIT_CONFIG, not a separate 78", (t) => {
  const { registry, env } = declaredFixture(t);
  const invalidRoute = { ...ROUTE_MODULES, "wrapper/lib/channel-route-cli.mjs": 'process.stdout.write("none\\nfixture refusal\\n");\n' };
  const cases = [
    ["no channel server", ROUTE_MODULES, {}],
    ["strict mode without its channel script", { ...ROUTE_MODULES, ...userScopeServer() }, { env: { AIFY_CLAUDE_STRICT_MCP: "1" } }],
    ["a declared route the CLI cannot read", {}, { registry, env }],
    ["a declared route the CLI refuses", invalidRoute, { registry, env }],
  ];
  for (const [name, files, opts] of cases) {
    const result = run(files, { ...opts, configExit: 79 });
    assert.deepEqual({ status: result.run.status, args: result.args }, { status: 79, args: [] }, `${name}: ${result.run.stderr}`);
  }
});

for (const [name, files, opts] of [
  ["the user-scope server runs a channel that predates the gate", { ...READY, "bridge/old-channel/claude-channel.js": "// old\n", ...userScopeServer("old-channel/claude-channel.js") }, {}],
  ["strict mode, which supplies its own channel server", READY, { env: { AIFY_CLAUDE_STRICT_MCP: "1" } }],
  ["the arguments bring their own MCP config", READY, { args: ["--safe", "--mcp-config=/x.json", "do x"] }],
]) {
  test(`ready, but ${name}: the development channel`, { skip: ONLY_WINDOWS }, () => {
    const { run: r, args, started, config } = run(files, opts);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(args.slice(0, 2), DEV, args.join(" "));
    assert.equal(started.AIFY_CHANNEL_ROUTE, "dev");
    if (opts.env?.AIFY_CLAUDE_STRICT_MCP) assert.ok(config?.mcpServers?.["aify-comms-channel"], "strict mode lost its channel server");
  });
}
