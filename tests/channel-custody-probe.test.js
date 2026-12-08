// Launch checks the installed command, presence and producer gate, not artifact digest drift.
// Same-marker installed byte verification belongs to the Comms doctor gap (aify-comms#69).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import { withOurChannel } from "../lib/channel-policy.mjs";
import { PLUGIN_ENTRY, PLUGIN_ID, USER_SCOPE_ENTRY, decideRoute as decideRouteDeclared } from "../lib/channel-route.mjs";

const CHANNEL_SERVER = "aify-comms-channel";
const fixtureChannel = { server: CHANNEL_SERVER, plugin: "aify-channel@aify-local" };
const decideRoute = facts => decideRouteDeclared({ channel: fixtureChannel, ...facts });

const digest = text => createHash("sha256").update(text).digest("hex");
test("installed byte drift alone is not a launch refusal; a missing plugin file is", () => {
  const bridgeDir = path.resolve("/owned-channel-fixture");
  const plugin = path.join(bridgeDir, PLUGIN_ENTRY), dev = path.join(bridgeDir, USER_SCOPE_ENTRY);
  const entry = 'import { runChannel } from "./claude-channel.js";\n';
  const scripts = new Map([[plugin, entry], [dev, "export const CHANNEL_PRODUCER_GATE = 1;\n"]]);
  const facts = {
    bridgeDir, platform: process.platform, policyText: withOurChannel("").text,
    installedText: JSON.stringify({ plugins: { [PLUGIN_ID]: [{ scope: "user" }] } }),
    manifestText: JSON.stringify({ name: "aify-channel", mcpServers: { [CHANNEL_SERVER]: { command: "node", args: [plugin] } } }),
    readScript: name => scripts.get(name) ?? null,
    configs: [{ scope: "user", text: JSON.stringify({ mcpServers: { [CHANNEL_SERVER]: { command: "node", args: [dev] } } }), servers: config => config.mcpServers }],
  };
  const unchanged = decideRoute(facts);
  assert.equal(unchanged.route, "plugin", unchanged.reason);
  scripts.set(plugin, entry + "// harmless local byte change\n");
  assert.notEqual(digest(scripts.get(plugin)), digest(entry), "positive control: artifact bytes changed");
  const changed = decideRoute(facts);
  assert.equal(changed.route, "plugin", changed.reason);
  scripts.delete(plugin);
  assert.equal(decideRoute(facts).route, "dev", "negative control: the read detects a missing file");
});
