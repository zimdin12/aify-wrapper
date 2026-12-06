import assert from "node:assert/strict";
import { test } from "node:test";
import { channelDeclaration, stdioToolsFor } from "../lib/channel-declaration.mjs";
import { parseRegistry } from "../lib/registry.mjs";
import { sessionCodexWords } from "../lib/session-codex.mjs";
import { sessionHermesEntries } from "../lib/session-hermes.mjs";

const channel = { server: "notice-channel", plugin: "notice-plugin@local-market" };
const mcp = [
  { name: "tools", command: "node", args: ["/owned/server.js"] },
  { name: channel.server, command: "node", args: ["/owned/claude-channel.js"] },
];
const service = { endpoint: "http://127.0.0.2:1", sessionInject: { mcp: true }, mcp };
const parse = (entry, others = {}) => parseRegistry(JSON.stringify({ version: 1, services: { notice: entry, ...others } }));

test("channelDeclaration snapshots its identifiers and stdioToolsFor leaves the source rows intact", () => {
  const original = { ...channel };
  const declaration = channelDeclaration(original, mcp, "fixture.channel").channel;
  original.server = "changed-after-validation";
  const tools = stdioToolsFor({ mcp, channel: declaration });
  assert.deepEqual(declaration, channel);
  assert.deepEqual(tools, [mcp[0]]);
  assert.equal(mcp.length, 2);
});

function projectionNames(registry) {
  const codex = sessionCodexWords(registry);
  assert.equal(codex.ok, true, JSON.stringify(codex.problems));
  const hermes = sessionHermesEntries(registry);
  assert.equal(hermes.ok, true, JSON.stringify(hermes.problems));
  return {
    codex: codex.words.map(word => /^mcp_servers\.(.+)\.command=/.exec(word)?.[1]).filter(Boolean),
    hermes: hermes.entries.map(entry => entry.name),
  };
}

test("a declared channel is not a Codex or Hermes stdio tool", () => {
  const legacy = parse(service);
  assert.equal(legacy.ok, true);
  assert.equal(Object.hasOwn(legacy.registry.services.notice, "channel"), false);
  assert.deepEqual(projectionNames(legacy.registry), { codex: ["tools", channel.server], hermes: ["tools", channel.server] }, "control: without a declaration the old projections are untouched");
  const declared = parse({ ...service, channel });
  assert.equal(declared.ok, true, JSON.stringify(declared.errors));
  assert.deepEqual(declared.registry.services.notice.channel, channel);
  assert.deepEqual(declared.registry.services.notice.mcp, mcp, "the raw channel row is still available to the Claude reader");
  assert.deepEqual(projectionNames(declared.registry), { codex: ["tools"], hermes: ["tools"] });
});

test("another service's MCP entry cannot satisfy a channel reference", () => {
  const foreign = { ...service, mcp: [mcp[1]] };
  const rejected = parse({ ...service, mcp: [mcp[0]], channel }, { foreign });
  assert.equal(rejected.registry, undefined);
  assert.match(rejected.errors.join("\n"), /services\.notice\.channel\.server.*own MCP entry/);
});

test("channel metadata is a server name and a plugin id, not a way to supply a command", () => {
  for (const bad of [null, "notice-channel", { ...channel, command: "node" }, { ...channel, plugin: "../notice@market" }, { ...channel, plugin: "notice@" }]) {
    const rejected = parse({ ...service, channel: bad });
    assert.equal(rejected.registry, undefined, "a malformed declaration is not treated as absent");
    assert.match(rejected.errors.join("\n"), /services\.notice\.channel/);
  }
});
