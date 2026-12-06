import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRegistry } from "../lib/registry.mjs";
import { launch } from "./launch-to-a-stub-runtime.mjs";

const endpoint = "http://127.0.0.2:1";
const DECLARED = { version: 1, services: { "aify-comms": { endpoint,
  endpointOverrideEnv: { default: ["TEST_LEGACY_URL"], hermes: ["TEST_HERMES_URL", "TEST_LEGACY_URL"] },
} } };
const ALIASES = {
  TEST_LEGACY_URL: "http://127.0.0.2:2",
  TEST_HERMES_URL: "http://127.0.0.2:3",
  AIFY_COMMS_URL: "http://127.0.0.2:4",
  AIFY_SERVER_URL: "http://127.0.0.2:5",
};

for (const client of ["claude", "hermes"]) {
  test(`${client} --check uses the declared alias order, behind an explicit endpoint`, () => {
    const check = (env) => launch(client, ["--safe", "--check"], { registry: DECLARED, env });
    const chosen = check(ALIASES);
    assert.equal(chosen.run.status, 0, chosen.run.stderr);
    assert.equal(chosen.run.stdout.match(/^\s*endpoint\s*:\s*(.+)$/m)?.[1].trim(),
      client === "hermes" ? ALIASES.TEST_HERMES_URL : ALIASES.TEST_LEGACY_URL);
    assert.deepEqual(chosen.args, []);
    const explicit = check({ ...ALIASES, HARNESS_ENDPOINT: endpoint });
    assert.equal(explicit.run.status, 0, explicit.run.stderr);
    assert.equal(explicit.run.stdout.match(/^\s*endpoint\s*:\s*(.+)$/m)?.[1].trim(), endpoint);
    const empty = check({ ...ALIASES, HARNESS_ENDPOINT: "" });
    assert.equal(empty.run.status, 78, "a set empty override must not fall through to an alias");
    assert.deepEqual(empty.args, []);
  });
}

test("an invalid selected alias refuses without exposing its value", () => {
  const secret = "fixture-not-an-endpoint";
  const bad = launch("claude", ["--safe", "--check"], { registry: DECLARED, env: { ...ALIASES, TEST_LEGACY_URL: secret } });
  assert.equal(bad.run.status, 78);
  assert.match(bad.run.stderr, /endpoint override.*refused/);
  assert.ok(!(bad.run.stderr + bad.run.stdout).includes(secret));
  assert.deepEqual(bad.args, []);
});
const parse = (entry, others = {}) => parseRegistry(JSON.stringify({ version: 1, services: { notice: { endpoint, ...entry }, ...others } }));

test("ordered endpoint override names are separate from stdio bindings", () => {
  const defaultOrder = ["LEGACY_URL"], hermesOrder = ["HERMES_URL", "LEGACY_URL"];
  const input = { endpointEnv: ["BRIDGE_URL"], endpointOverrideEnv: { default: defaultOrder, hermes: hermesOrder } };
  const parsed = parse(input);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.deepEqual(parsed.registry.services.notice.endpointOverrideEnv, input.endpointOverrideEnv);
  assert.deepEqual(parsed.registry.services.notice.endpointEnv, input.endpointEnv);
  assert.equal(Object.hasOwn(parse({}).registry.services.notice, "endpointOverrideEnv"), false, "absence stays legacy");
  assert.deepEqual(parse({ endpointOverrideEnv: { default: [] } }).registry.services.notice.endpointOverrideEnv,
    { default: [] }, "an explicit empty list tells the launcher to try no aliases");
});

test("override names are shell identifiers, not values or arbitrary per-harness switches", () => {
  for (const endpointOverrideEnv of [null, [], { hermes: "HERMES_URL" }, { default: ["X=Y"] }, { codex: ["LEGACY_URL"] }]) {
    const result = parse({ endpointOverrideEnv });
    assert.equal(result.registry, undefined);
    assert.match(result.errors.join("\n"), /services\.notice\.endpointOverrideEnv/);
  }
});

test("an endpoint override cannot read a key name owned by any registry service", () => {
  const result = parse({ endpointOverrideEnv: { hermes: ["Secret_Alias"] } }, { another: { endpoint, keyEnv: ["SECRET_ALIAS"] } });
  assert.equal(result.registry, undefined);
  assert.match(result.errors.join("\n"), /endpointOverrideEnv.*keyEnv/);
});
