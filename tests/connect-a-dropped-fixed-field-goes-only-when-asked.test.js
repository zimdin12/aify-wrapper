// A field an earlier spec's `fixed` published, which a newer spec no longer sets: reported, and removed only by
// `--drop`. Connect cannot tell its own earlier write from the service's own installer's (lib/connect-entry.mjs
// leftoverFixed), so removing it is the operator's call, made where they see it.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { KEY, approvals, commsSpec, makeHost, runConnect, startService } from "./connect-fixture.mjs";
import { dropProblem, leftoverFixed, planDropReceipt } from "../lib/connect-entry.mjs";
import { FIXED_FIELDS } from "../lib/service-spec.mjs";
import { parseRegistry } from "../lib/registry.mjs";

/** Connect an old spec, then run `args` against a spec that omits one field. */
async function reconnectWithout(args, { omit = "agentState", onRequest = () => {}, env = {} } = {}) {
  const host = makeHost();
  const v1 = commsSpec(host);
  const first = await startService({ spec: v1 });
  try {
    const run = await runConnect(host, ["aify-comms", first.url, "--key-file", host.keyFile(KEY), ...approvals(v1)]);
    assert.equal(run.status, 0, `CONTROL: the first connect publishes: ${run.stderr}`);
  } finally {
    await first.close();
  }
  const { [omit]: omitted, ...fixed } = v1.fixed;
  const v2 = commsSpec(host, { fixed });
  const published = host.registryBytes();
  const refs = host.refs();
  const receipt = path.join(host.home, "connect-report.json");
  const second = await startService({ spec: v2, answer: (req) => { onRequest(req.url, host); return null; } });
  try {
    const run = await runConnect(host, ["aify-comms", second.url, "--key-file", host.keyFile(KEY),
      "--report-file", receipt, ...approvals(v2), ...args], { env });
    const entry = JSON.parse(host.registryBytes()).services["aify-comms"];
    const record = fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, "utf8")) : null;
    return { run, entry, published, refs, host, omitted, record };
  } finally {
    await second.close();
  }
}

test("a newer spec without agentState: it is reported and stays published", async () => {
  const { run, entry, omitted, record } = await reconnectWithout([]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(entry.agentState, omitted, "removed without being asked");
  assert.equal(record.result, "committed");
  assert.equal(Object.hasOwn(record, "drop"), false, "ordinary connects carry no drop receipt");
  assert.match(run.stdout, /agentState: published, not in this spec; not removed \(--drop agentState removes it\)/);
});

test("--drop agentState removes it, keeps the spec's other fields, and publishes an entry that parses", async () => {
  const { run, entry, host } = await reconnectWithout(["--drop", "agentState"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(Object.hasOwn(entry, "agentState"), false, "--drop did not remove it");
  assert.deepEqual(entry.keyEnv, ["CLAUDE_MCP_API_KEY", "AIFY_API_KEY"]);
  assert.match(run.stdout, /agentState: removed \(--drop\)/);
  assert.doesNotMatch(run.stdout, /agentState: published, not in this spec/);
  assert.equal(parseRegistry(host.registryBytes().toString("utf8")).ok, true);
});

for (const [drop, refusal] of [["endpoint", /--drop endpoint: not a field a spec's fixed sets/], ["keyEnv", /--drop keyEnv: this spec sets it/]]) {
  test(`--drop ${drop} is refused before anything is staged or written`, async () => {
    const { run, published, refs, host, record } = await reconnectWithout(["--drop", drop]);
    assert.equal(run.status, 78, run.stdout);
    assert.equal(record, null, "a refused drop did not commit a receipt");
    assert.match(run.stderr, refusal);
    assert.deepEqual(host.registryBytes(), published, "the registry changed");
    assert.deepEqual(host.refs(), refs, "a key was staged");
  });
}

const DROP_KEY_ENV = ["--drop", "keyEnv"];
const SPEC = "/.well-known/aify-service";
const SECRET = "fixture-value-do-not-report";

function changePublishedKeys(host, keyEnv) {
  const registry = JSON.parse(host.registryBytes());
  const entry = registry.services["aify-comms"];
  if (keyEnv === undefined) delete entry.keyEnv;
  else entry.keyEnv = keyEnv;
  fs.writeFileSync(host.registry, JSON.stringify(registry));
}

test("explicit keyEnv drop receipts its committed snapshot instead of the earlier env view", async () => {
  let earlier;
  const { run, record, entry } = await reconnectWithout(DROP_KEY_ENV, {
    omit: "keyEnv",
    env: { New_Legacy_Key: SECRET },
    onRequest(url, host) {
      if (url !== SPEC) return;
      earlier = JSON.parse(host.registryBytes()).services["aify-comms"].keyEnv;
      changePublishedKeys(host, ["  New_Legacy_Key  ", "_SECOND_KEY"]);
    },
  });
  assert.deepEqual(earlier, ["CLAUDE_MCP_API_KEY", "AIFY_API_KEY"], "control: the prior view held different names");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(Object.hasOwn(entry, "keyEnv"), false);
  assert.equal(record.service, "aify-comms");
  assert.equal(record.result, "committed");
  assert.deepEqual(record.drop, { requested: ["keyEnv"], removed: ["keyEnv"], retiredKeyEnv: ["New_Legacy_Key", "_SECOND_KEY"] });
  assert.ok(![JSON.stringify(record), run.stdout, run.stderr].some(text => text.includes(SECRET)), "receipts and prose carry names, not values");
});

test("an explicit drop of an already absent keyEnv receipts the request but no removal", async () => {
  const { run, record } = await reconnectWithout(DROP_KEY_ENV, {
    omit: "keyEnv",
    onRequest(url, host) { if (url === SPEC) changePublishedKeys(host, undefined); },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(record.drop, { requested: ["keyEnv"], removed: [], retiredKeyEnv: [] });
});

test("a malformed retired key name refuses before probes or mutation, without echoing it", async () => {
  const invalid = `not a name: ${SECRET}`;
  const requests = [];
  const { run, record, entry, refs, host } = await reconnectWithout(DROP_KEY_ENV, {
    omit: "keyEnv",
    onRequest(url, host) {
      requests.push(url);
      if (url === SPEC) changePublishedKeys(host, [invalid]);
    },
  });
  assert.deepEqual({ status: run.status, record, keyEnv: entry.keyEnv, refs: host.refs(), requests },
    { status: 78, record: null, keyEnv: [invalid], refs, requests: [SPEC] });
  assert.match(run.stderr, /keyEnv.*environment variable names/);
  assert.equal(run.stderr.includes(SECRET), false);
});

test("a write after the CAS snapshot wins and the failed drop leaves no receipt", async () => {
  const { run, record, entry, refs, host } = await reconnectWithout(DROP_KEY_ENV, {
    omit: "keyEnv",
    onRequest(url, host) { if (url === "/health") changePublishedKeys(host, ["POST_SNAPSHOT_KEY"]); },
  });
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /registry changed/);
  assert.deepEqual(entry.keyEnv, ["POST_SNAPSHOT_KEY"]);
  assert.deepEqual(host.refs(), refs);
  assert.equal(record, null);
});

test("planDropReceipt reports an owned field once and excludes an inherited name", () => {
  const existing = Object.assign(Object.create({ keyEnv: ["INHERITED_KEY"] }), { agentState: { path: "/owned" } });
  const requested = ["agentState", "keyEnv", "agentState"];
  assert.deepEqual(planDropReceipt(existing, requested), {
    receipt: { requested, removed: ["agentState"], retiredKeyEnv: [] },
  });
});

test("leftoverFixed names fields a spec could set, never a credential reference; dropProblem takes only those", () => {
  // A published credentialRef the spec's fixed cannot set: offering `--drop credentialRef` would invite dropping the key.
  const existing = { endpoint: "e", credentialRef: "k.key", agentState: { path: "/a" }, advertise: false, mcp: [] };
  assert.deepEqual(new Set(leftoverFixed(existing, {})), new Set(["agentState", "advertise"]));
  assert.equal(FIXED_FIELDS.includes("credentialRef"), false);
  assert.deepEqual(leftoverFixed(existing, { agentState: { path: "/b" } }), ["advertise"]);
  assert.deepEqual(leftoverFixed(undefined, {}), []);
  assert.equal(dropProblem(["agentState"], {}), "");
  assert.match(dropProblem(["credentialRef"], {}), /--drop credentialRef: not a field/);
  assert.match(dropProblem(["mcp"], {}), /--drop mcp: not a field/);
});
