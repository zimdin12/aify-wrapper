import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { launch, NOWHERE } from "./launch-to-a-stub-runtime.mjs";
import { missingChannelProblem } from "../lib/channel-selection.mjs";
import { declaredChannelPair } from "./sealed-registry.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const INSTALL = path.join(ROOT, "install.sh");
const endpoint = "http://127.0.0.2:1";
const stale = "Service 'fixture-service' has no declared Claude channel. Re-register it with the updated service installer, then re-render the launcher.";
const noService = "install.sh: --service is required for an owned launcher; use --no-own-service for registry-only Claude.";

function executableLiterals(file, source) {
  const comment = /\.[cm]?js$/.test(file) ? /^\s*(?:\/\/|\/\*|\*)/ : /^\s*#/;
  return source.split(/\r?\n/).flatMap((line, i) =>
    !comment.test(line) && /aify-comms|AIFY_COMMS/i.test(line) ? [`${file}:${i + 1}`] : []);
}

test("no executable Wrapper line contains a service-specific name", () => {
  assert.deepEqual(executableLiterals("bin/probe.sh", '# AIFY_COMMS_URL\nexport AIFY_COMMS_URL="old"'), ["bin/probe.sh:2"]);
  assert.deepEqual(executableLiterals("lib/probe.mjs", '// aify-comms\nconst service = "aify-comms";'), ["lib/probe.mjs:2"]);
  const files = ["install.sh", "render.sh", ...["bin", "lib", "wrappers"].flatMap(dir =>
    fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter(file => /\.(?:[cm]?js|py|sh|in)$/.test(file))
      .map(file => path.join(dir, file)))];
  assert.ok(files.includes(path.join("wrappers", "claude-aify.sh.in")) && files.length > 50);
  assert.deepEqual(files.flatMap(file => executableLiterals(file, fs.readFileSync(path.join(ROOT, file), "utf8"))), []);
});

function install(t, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-owned-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, "services.json"), out = path.join(dir, "out");
  fs.mkdirSync(out);
  const text = JSON.stringify({ version: 1, services: { "fixture-service": { endpoint } } });
  fs.writeFileSync(registry, text);
  const result = spawnSync("bash", [INSTALL, "--client", "claude", "--registry", registry, "--render-only", out, ...args],
    { encoding: "utf8", timeout: 90000 });
  assert.equal(fs.readFileSync(registry, "utf8"), text);
  return { result, written: fs.readdirSync(out) };
}

test("owned installs name their service and an undeclared Claude entry cannot publish", t => {
  assert.equal(missingChannelProblem("fixture-service"), stale);
  for (const [args, diagnostic] of [[["--endpoint", endpoint], noService],
    [["--endpoint", endpoint, "--service", "fixture-service"], stale]]) {
    const { result, written } = install(t, args);
    assert.equal(result.status, 78, result.stderr);
    assert.ok(result.stderr.includes(diagnostic), result.stderr);
    assert.deepEqual(written, []);
  }
  const { result, written } = install(t, ["--no-own-service"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(written, ["claude-aify"]);
});

test("the copy-alone renderer refuses a missing owned channel plan without replacing the launcher", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-copy-render-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const template = "claude-aify.sh.in", target = path.join(dir, "claude-aify");
  fs.mkdirSync(path.join(dir, "wrappers"));
  fs.copyFileSync(path.join(ROOT, "render.sh"), path.join(dir, "render.sh"));
  fs.copyFileSync(path.join(ROOT, "wrappers", template), path.join(dir, "wrappers", template));
  const pairs = [`ENDPOINT=${endpoint}`, "SERVICE_NAME=fixture-service", "MCP_TRANSPORT=stdio", "REGISTRY_FINGERPRINT=fp",
    "NATIVE_BASE=/base", "SCRIPT_DIR=/base", "BRIDGE_DIR=/base/bridge", "WRAPPER_DIR=/wrapper", "WRAPPER_VERSION=test",
    "STRICT_EXTRA_MCP_B64=", "SESSION_MCP_B64=", "SESSION_HTTP_B64="];
  const run = extra => spawnSync("bash", [path.join(dir, "render.sh"), template, target, ...pairs, ...extra], { encoding: "utf8", timeout: 60000 });
  const healthy = run([declaredChannelPair(dir, "fixture-service")]);
  assert.equal(healthy.status, 0, healthy.stderr);
  const before = fs.readFileSync(target);
  const refused = run([`ENDPOINT=http://127.0.0.2:2`]);
  assert.equal(refused.status, 78, refused.stderr);
  assert.equal(refused.stderr.trim(), stale);
  assert.deepEqual(fs.readFileSync(target), before);
});

test("a previously rendered owned launcher cannot start without its declaration", () => {
  const files = { "<home>/.claude.json": ({ bridge }) => JSON.stringify({ mcpServers: {
    "aify-comms-channel": { command: "node", args: [path.join(bridge, "claude-channel.js")] },
  } }) };
  const healthy = launch("claude", ["--safe"], { files });
  assert.equal(healthy.run.status, 0, healthy.run.stderr);
  assert.equal(healthy.started.AIFY_LAUNCH_SERVICE, "aify-comms");
  const result = launch("claude", ["--safe"], { files, edit(text) {
    const candidates = [...new Set(text.match(/[A-Za-z0-9+/=]{40,}/g))].filter(value => {
      try { return JSON.parse(Buffer.from(value, "base64").toString()).state === "declared"; } catch { return false; }
    });
    assert.equal(candidates.length, 1);
    return text.replaceAll(candidates[0], "");
  } });
  assert.equal(result.run.status, 78, result.run.stderr);
  assert.ok(result.run.stderr.includes(stale.replace("fixture-service", "aify-comms")), result.run.stderr);
  assert.deepEqual(result.started, {});
});

for (const client of ["claude", "codex", "hermes", "pi"]) test(`${client} exports the resolved owned tuple`, () => {
  const selected = "http://127.0.0.2:3";
  const registry = { version: 1, services: { "aify-comms": { endpoint: NOWHERE, mcpTransport: "http",
    endpointOverrideEnv: { default: ["FIXTURE_ALIAS"] } } } };
  const result = launch(client, ["--safe"], { registry, env: { FIXTURE_ALIAS: selected, AIFY_LAUNCH_SERVICE: "wrong", AIFY_LAUNCH_ENDPOINT: NOWHERE, ...(client === "pi" ? { AIFY_PI_COMMAND: "pi" } : {}) } });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.deepEqual([result.started.AIFY_LAUNCH_SERVICE, result.started.AIFY_LAUNCH_ENDPOINT, result.started.AIFY_LAUNCH_MCP_TRANSPORT],
    ["aify-comms", selected, ["claude", "hermes"].includes(client) ? "http" : "stdio"]);
  assert.equal(result.started.AIFY_COMMS_URL, undefined);
  assert.equal(result.started.HARNESS_BAKED_ENDPOINT, undefined);
});
