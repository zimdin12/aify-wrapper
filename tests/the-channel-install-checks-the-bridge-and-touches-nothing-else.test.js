#!/usr/bin/env node
// Installing the channel plugin checks the bridge declares the producer gate, merges the policy and reads it back,
// renders the plugin for that bridge, installs it, and reads the route back. It removes no MCP server: the user-scope
// aify-comms-channel server is the development route, and each server decides for itself whether it claims. A step
// that fails stops the install.
//
// Every collaborator is a recording fake: no test writes the registry, Claude's files or runs the real claude.

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { bridgeDirArg, installChannel as installChannelDeclared, removeChannel } from "../lib/channel-install.mjs";
import { OUR_ENTRY, withOurChannel } from "../lib/channel-policy.mjs";
import { marketplaceDir, renderMarketplace as renderMarketplaceDeclared } from "../lib/channel-plugin.mjs";
import { PLUGIN_ENTRY, USER_SCOPE_ENTRY } from "../lib/channel-route.mjs";

const CHANNEL_SERVER = "aify-comms-channel";
const fixtureChannel = { server: CHANNEL_SERVER, plugin: "aify-channel@aify-local" };
const installChannel = options => installChannelDeclared({ channel: fixtureChannel, devScript: options?.bridgeDir && path.join(options.bridgeDir, 'claude-channel.js'), ...options });
const renderMarketplace = (bridge, channel = fixtureChannel) => renderMarketplaceDeclared(bridge, channel);

const HKCU = "HKCU\\SOFTWARE\\Policies\\ClaudeCode";
const BRIDGE = path.join("/b", "mcp", "stdio");
const GATED = "export const CHANNEL_PRODUCER_GATE = 1;";
const ENTRY = 'import { runChannel } from "./claude-channel.js";';

/** A fake machine. */
function machine({ policy = null, admin = null, writes = true, failing = [], route = "plugin", scripts } = {}) {
  const state = { policy, calls: [], rendered: null };
  const gated = scripts ?? { [path.join(BRIDGE, PLUGIN_ENTRY)]: ENTRY, [path.join(BRIDGE, USER_SCOPE_ENTRY)]: GATED };
  return {
    state,
    bridgeDir: BRIDGE,
    platform: "win32",
    // Its own environment, not the host running the test: on Linux the host has no ProgramFiles.
    env: { ProgramFiles: "C:\\Program Files" },
    home: "/h",
    read: (source) => (source.admin ? admin : state.policy),
    write: (key, text) => { state.calls.push(`write ${key}`); if (writes) state.policy = text; return { ok: true }; },
    remove: (key) => { state.calls.push(`delete ${key}`); state.policy = null; return { ok: true }; },
    readScript: (file) => gated[file] ?? null,
    writeFiles: (dir, files) => { state.calls.push(`render ${dir}`); state.rendered = { dir, files }; },
    claude: (args) => { state.calls.push(`claude ${args.join(" ")}`); return { ok: !failing.some((f) => args.join(" ").startsWith(f)), out: "x" }; },
    route: () => ({ route, reason: route === "plugin" ? "" : "a reason" }),
  };
}

test("the rendered plugin runs the bridge's gated entry on the launcher's Node, else PATH's, under the channel's server key", () => {
  const files = renderMarketplace(BRIDGE);
  const plugin = JSON.parse(files[path.join("plugins", OUR_ENTRY.plugin, ".claude-plugin", "plugin.json")]);
  assert.deepEqual(plugin.mcpServers, { [CHANNEL_SERVER]: { command: "${AIFY_NODE:-node}", args: [path.join(BRIDGE, PLUGIN_ENTRY)] } });
  const market = JSON.parse(files[path.join(".claude-plugin", "marketplace.json")]);
  assert.equal(market.name, OUR_ENTRY.marketplace);
  assert.deepEqual(market.plugins.map((p) => p.name), [OUR_ENTRY.plugin]);
  assert.equal(marketplaceDir("/h"), path.join("/h", ".aify", "claude-plugins", "aify-local"));
});

test("install: bridge, policy, render, a fresh install, the route read back; no MCP server removed", () => {
  const m = machine({ policy: JSON.stringify({ model: "opus" }) });
  const result = installChannel(m);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(m.state.calls, [
    `write ${HKCU}`,
    `render ${marketplaceDir("/h")}`,
    "claude plugin uninstall aify-channel@aify-local",
    "claude plugin marketplace remove aify-local",
    `claude plugin marketplace add ${marketplaceDir("/h")}`,
    "claude plugin install aify-channel@aify-local",
  ]);
  assert.equal(JSON.parse(m.state.policy).model, "opus", "the operator's policy is kept");
  assert.ok(!m.state.calls.some((c) => c.includes("mcp")), "an MCP server was touched");
});

for (const [name, setup, said] of [
  ["no bridge named", { bridgeDir: undefined }, /--bridge-dir must contain the declared development provider/],
  ["a bridge without the plugin entry", { scripts: { [path.join(BRIDGE, USER_SCOPE_ENTRY)]: GATED } }, /claude-channel-plugin\.mjs is missing/],
  ["a bridge whose channel predates the gate", { scripts: { [path.join(BRIDGE, PLUGIN_ENTRY)]: ENTRY } }, /claude-channel\.js does not declare/],
  ["an admin policy that does not admit", { admin: JSON.stringify({ model: "x" }) }, /admin policy/],
  ["a write that does not read back", { writes: false }, /read back/],
  ["the marketplace add failing", { failing: ["plugin marketplace add"] }, /marketplace add/],
  ["the plugin install failing", { failing: ["plugin install"] }, /plugin install/],
  ["installed but the route reads otherwise", { route: "dev" }, /route here is dev/],
]) {
  test(`${name}: stops, saying why`, () => {
    const m = machine(setup);
    const result = installChannel({ ...m, ...("bridgeDir" in setup ? { bridgeDir: setup.bridgeDir } : {}) });
    assert.equal(result.ok, false);
    assert.match(result.reason, said);
  });
}

test("nothing is written before the bridge is known to be gated", () => {
  const m = machine({ scripts: {} });
  installChannel(m);
  assert.deepEqual(m.state.calls, []);
});

test("a policy that already admits is not rewritten", () => {
  const m = machine({ policy: withOurChannel("").text });
  assert.equal(installChannel(m).ok, true);
  assert.ok(!m.state.calls.some((c) => c.startsWith("write")), m.state.calls.join("\n"));
});

test("remove: plugin, marketplace, and only our policy entry", () => {
  const shared = machine({ policy: JSON.stringify({ model: "opus", allowedChannelPlugins: [OUR_ENTRY] }) });
  assert.equal(removeChannel(shared).ok, true);
  assert.deepEqual(JSON.parse(shared.state.policy), { model: "opus" });
  assert.deepEqual(shared.state.calls.slice(0, 2), ["claude plugin uninstall aify-channel@aify-local", "claude plugin marketplace remove aify-local"]);
  const ours = machine({ policy: withOurChannel("").text });
  assert.equal(removeChannel(ours).ok, true);
  assert.ok(ours.state.calls.includes(`delete ${HKCU}`), ours.state.calls.join("\n"));
  const malformed = machine({ policy: "{" });
  assert.equal(removeChannel(malformed).ok, false);
  assert.equal(malformed.state.policy, "{");
});

test("--bridge-dir is read in both spellings", () => {
  assert.equal(bridgeDirArg(["--bridge-dir", "/x"]), "/x");
  assert.equal(bridgeDirArg(["--bridge-dir=/y"]), "/y");
  assert.equal(bridgeDirArg([]), undefined);
});

for (const platform of ["linux", "darwin"]) test(`${platform}: missing policy prints one policy-only sudo command before plugin work`, () => {
  const m = machine();
  const out = installChannel({ ...m, platform, uid: 1000 });
  assert.equal(out.ok, false);
  const commands = out.reason.split("\n").filter(line => line.startsWith("sudo "));
  assert.equal(commands.length, 1, out.reason);
  assert.match(commands[0], /'prepare-policy' '--path'/);
  assert.ok(commands[0].includes(platform === "linux" ? "'/etc/claude-code/managed-settings.json'" : "'/Library/Application Support/ClaudeCode/managed-settings.json'"));
  assert.deepEqual(m.state.calls, [], "no policy mutation, plugin render or Claude operation before policy preparation");
});

for (const uid of [null, -1, 1.5]) test(`POSIX plugin install refuses unknown uid ${uid}`, () => {
  const m = machine();
  const read = source => source.kind === "file" ? withOurChannel("").text : null;
  const out = installChannel({ ...m, platform: "linux", uid, read });
  assert.equal(out.ok, false, "an unknown-identity process must never install the user's plugin");
  assert.match(out.reason, /known/);
  assert.deepEqual(m.state.calls, [], "the identity guard ran after a plugin side effect");
});

for (const platform of ["linux", "darwin"]) {
  for (const ready of [false, true]) test(`${platform}: root installs into its own HOME in one call, policy ready ${ready}`, () => {
    const m = machine({ policy: ready ? withOurChannel("").text : null });
    const home = "/root-fixture-home";
    const read = source => source.kind === "file" ? m.state.policy : null;
    const out = installChannel({ ...m, platform, uid: 0, home, read, preparePolicy: options => {
      m.state.calls.push(`prepare ${options.path}`); m.state.policy = withOurChannel("").text;
      return { ok: true, steps: ["policy prepared"] };
    } });
    assert.equal(out.ok, true, out.reason);
    assert.equal(m.state.calls.filter(call => call.startsWith("prepare ")).length, ready ? 0 : 1);
    assert.ok(m.state.calls.includes(`render ${marketplaceDir(home)}`), "plugin did not retain root's selected HOME");
    assert.ok(m.state.calls.includes("claude plugin install aify-channel@aify-local"));
    assert.equal(out.steps.filter(step => step.startsWith("warning:")).length, 1, "root warning must appear once");
  });
  for (const policy of ["{", "{}", "", { unreadable: "denied" }]) test(`${platform}: root cannot replace existing policy ${JSON.stringify(policy)}`, () => {
    const m = machine();
    const out = installChannel({ ...m, platform, uid: 0, read: source => source.kind === "file" ? policy : null,
      preparePolicy: () => assert.fail("existing policy was passed to preparation") });
    assert.equal(out.ok, false); assert.match(out.reason, /policy/); assert.deepEqual(m.state.calls, []);
  });
  test(`${platform}: a raced root preparation refuses before plugin work`, () => {
    const m = machine(); let prepared = 0;
    const out = installChannel({ ...m, platform, uid: 0, preparePolicy: () => { prepared++; return { ok: false, steps: [], reason: "raced creation refused" }; } });
    assert.equal(prepared, 1); assert.equal(out.ok, false); assert.match(out.reason, /raced creation/); assert.deepEqual(m.state.calls, []);
  });
  test(`${platform}: root preparation success without admission readback refuses`, () => {
    const m = machine(); let prepared = 0;
    const out = installChannel({ ...m, platform, uid: 0, preparePolicy: () => { prepared++; return { ok: true, steps: [] }; } });
    assert.equal(prepared, 1); assert.equal(out.ok, false); assert.match(out.reason, /admit|read back/); assert.deepEqual(m.state.calls, []);
  });
}

test("POSIX non-root install with admitted managed policy keeps the existing plugin path", () => {
  const m = machine();
  const read = source => source.kind === "file" ? withOurChannel("").text : null;
  const out = installChannel({ ...m, platform: "linux", uid: 1000, read });
  assert.equal(out.ok, true, out.reason);
  assert.ok(m.state.calls.includes("claude plugin install aify-channel@aify-local"));
});
