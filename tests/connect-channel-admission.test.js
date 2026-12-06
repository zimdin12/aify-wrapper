import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { KEY, approvals, commsSpec, makeHost, manifestFor, runConnect, startService } from "./connect-fixture.mjs";
import { channelAdmissionProblem } from "../lib/connect-entry.mjs";

const channel = { server: "aify-comms-channel", plugin: "aify-channel@aify-local" };
const plugin = "claude-channel-plugin.mjs";

function fixture() {
  const host = makeHost();
  fs.writeFileSync(path.join(host.root, plugin), "// fixture plugin entry\n");
  const manifest = manifestFor(host, ["server.js", "claude-channel.js", plugin]);
  const spec = commsSpec(host, {}, manifest);
  spec.fixed.channel = channel;
  spec.artifacts[0].entries.push(plugin);
  return { host, spec };
}

async function connectTo(host, spec, extra = []) {
  const service = await startService({ spec });
  try {
    return await runConnect(host, [spec.name, service.url, "--key-file", host.keyFile(KEY), ...approvals(spec), ...extra]);
  } finally {
    await service.close();
  }
}

test("channelAdmissionProblem permits keeping an existing channel and row together while a replacement is pending", () => {
  const spec = { fixed: {}, mcp: [{ name: channel.server, artifact: "bridge" }] };
  assert.equal(channelAdmissionProblem(spec, { channel }, [], [{ id: "bridge", pending: "not ready" }], new Map()), "");
});

test("connect publishes a channel with both entries admitted from the same file-set", async () => {
  const { host, spec } = fixture();
  const run = await connectTo(host, spec);
  assert.equal(run.status, 0, run.stderr);
  const entry = JSON.parse(host.registryBytes()).services[spec.name];
  assert.deepEqual(entry.channel, channel);
  assert.deepEqual(entry.mcp.map(row => row.name), ["aify-comms", channel.server], "no second MCP row was created for the plugin");
  assert.deepEqual(entry.mcp.find(row => row.name === channel.server).args, [`${host.root}/claude-channel.js`]);
});

test("a pending file-set cannot publish a new channel against a retained same-name row", async () => {
  const { host, spec } = fixture();
  fs.mkdirSync(path.dirname(host.registry), { recursive: true });
  const old = JSON.stringify({ version: 1, services: { [spec.name]: {
    endpoint: "http://old", mcp: [{ name: channel.server, command: "node", args: [`${host.root}/claude-channel.js`] }],
  } } });
  fs.writeFileSync(host.registry, old);
  const { id, kind, entries } = spec.artifacts[0];
  spec.artifacts = [{ id, kind, entries, source: { pending: "waiting for the copy" } }];
  const run = await connectTo(host, spec);
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /channel.*file-set.*not admitted/);
  assert.equal(host.registryBytes().toString(), old);
  assert.deepEqual(host.refs(), []);
});

test("a spec cannot replace a channel row behind a retained declaration", async () => {
  const { host, spec } = fixture();
  const first = await connectTo(host, spec);
  assert.equal(first.status, 0, first.stderr);
  const before = host.registryBytes();
  delete spec.fixed.channel;
  const refused = await connectTo(host, spec);
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /replaces a declared channel's MCP row/);
  assert.deepEqual(host.registryBytes(), before);
  const explicit = await connectTo(host, spec, ["--drop", "channel"]);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(Object.hasOwn(JSON.parse(host.registryBytes()).services[spec.name], "channel"), false);
});

test("a plugin entry in an unrelated file-set cannot admit this declaration", async () => {
  const { host, spec } = fixture();
  const artifact = spec.artifacts[0];
  artifact.entries = artifact.entries.filter(entry => entry !== plugin);
  spec.artifacts.push({ ...artifact, id: "other-bridge", entries: [plugin] });
  const run = await connectTo(host, spec);
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /channel.*plugin entry.*same file-set/);
  assert.equal(host.registryBytes().length, 0);
  assert.deepEqual(host.refs(), []);
});
