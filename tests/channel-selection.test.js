import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { parseRegistry } from "../lib/registry.mjs";
import { selectDeclaredChannel } from "../lib/channel-selection.mjs";
import { decideRoute, PLUGIN_ENTRY, routeHere } from "../lib/channel-route.mjs";

const bridge = path.resolve("/owned-channel-specimen");
const endpoint = "http://127.0.0.2:1";
const channel = (name) => ({ server: `${name}-notify`, plugin: `${name}-plugin@owned-local` });
const spec = (name) => ({ endpoint, channel: channel(name), endpointEnv: ["NOTICE_ENDPOINT"],
  mcp: [{ name: channel(name).server, command: "node", args: [path.join(bridge, "claude-channel.js")] }] });
const registry = (services) => {
  const parsed = parseRegistry(JSON.stringify({ version: 1, services }));
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  return parsed.registry;
};

test("explicit selection never borrows a neighbour's channel; legacy absence is distinct from registry-only absence", () => {
  const input = registry({ owner: { endpoint }, notice: spec("notice") });
  assert.deepEqual(selectDeclaredChannel(input, "owner"), { state: "legacy" });
  assert.deepEqual(selectDeclaredChannel(registry({ owner: { endpoint } }), ""), { state: "none" });
  const selected = selectDeclaredChannel(input, "");
  assert.equal(selected.state, "declared", selected.problem);
  assert.deepEqual(selected.channel, channel("notice"));
  assert.equal(selected.service, "notice");
  assert.equal(selected.bridgeDir, bridge);
  assert.equal(selected.endpoint, endpoint);
  assert.deepEqual(selected.endpointEnv, ["NOTICE_ENDPOINT"]);
});

test("registry-only selection refuses two declarations while named selection is exact", () => {
  const input = registry({ a: spec("a"), b: spec("b") });
  const refused = selectDeclaredChannel(input, "");
  assert.equal(refused.state, "refused");
  assert.match(refused.problem, /more than one.*channel/);
  assert.equal(selectDeclaredChannel(input, "b").service, "b");
});

test("a nonlegacy declaration uses its own installed plugin and validates the underlying provider", () => {
  const selected = selectDeclaredChannel(registry({ notice: spec("notice") }), "notice");
  const { channel, bridgeDir, devScript } = selected;
  const pluginScript = path.join(bridgeDir, PLUGIN_ENTRY);
  const dev = { command: "node", args: [devScript] };
  const scripts = new Map([[devScript, "export const CHANNEL_PRODUCER_GATE = 1;\n"], [pluginScript, "// entry\n"]]);
  const user = (mcpServers) => [{ scope: "user", text: JSON.stringify({ mcpServers }), servers: config => config.mcpServers }];
  const facts = {
    bridgeDir, channel, devScript, platform: process.platform,
    policyText: JSON.stringify({ allowedChannelPlugins: [{ plugin: "notice-plugin", marketplace: "owned-local" }] }),
    installedText: JSON.stringify({ plugins: { [channel.plugin]: [{ scope: "user" }] } }),
    manifestText: JSON.stringify({ name: "notice-plugin", mcpServers: { [channel.server]: { command: "node", args: [pluginScript] } } }),
    configs: user({ [channel.server]: dev }), readScript: script => scripts.get(script) ?? null,
  };
  assert.equal(decideRoute(facts).route, "plugin");
  scripts.set(devScript, "// old producer, no gate\n");
  assert.equal(decideRoute(facts).route, "dev", "the old producer must take the development fallback");
  const foreign = { command: "node", args: [path.join(bridge, "another", "claude-channel.js")] };
  scripts.set(foreign.args[0], "// another dev producer\n");
  const wrong = decideRoute({ ...facts, configs: user({ [channel.server]: foreign }) });
  assert.equal(wrong.route, "none", "a same-named foreign command is not the selected row");
  const duplicate = decideRoute({ ...facts, configs: user({ [channel.server]: dev, "another-notify": foreign }) });
  assert.equal(duplicate.route, "none", "a second producer on the same route must not be admitted");
});

test("the declared command is retained and a second installed declared plugin refuses", () => {
  const notice = spec("notice");
  notice.mcp[0].command = process.execPath;
  const selected = selectDeclaredChannel(registry({ notice, other: spec("other") }), "notice");
  assert.equal(selected.devCommand, process.execPath);
  assert.deepEqual(selected.otherPlugins, [channel("other").plugin]);
  const result = routeHere({ ...selected, home: bridge, cwd: bridge, env: {}, read: () => null,
    readFile(file) {
      if (path.basename(file) === "installed_plugins.json") return JSON.stringify({ plugins: { [channel("other").plugin]: [{}] } });
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    },
  });
  assert.equal(result.route, "none");
  assert.match(result.reason, /another declared channel plugin/);
});

test("a declaration that does not name one absolute Node development script refuses", () => {
  for (const [command, args] of [["other", [path.join(bridge, "claude-channel.js")]], ["node", ["claude-channel.js"]],
    ["node", [path.join(bridge, "server.js"), path.join(bridge, "claude-channel.js")]]]) {
    const entry = spec("notice");
    Object.assign(entry.mcp[0], { command, args });
    const selected = selectDeclaredChannel(registry({ notice: entry }), "notice");
    assert.equal(selected.state, "refused");
    assert.match(selected.problem, /development script/);
  }
});
