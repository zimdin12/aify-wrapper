// An owned render names the requested service; it never invents that service's channel.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CLIENTS_ALL_RENDERS, sealedPath, withPath } from "./sealed-path.mjs";
import { ownedArgs } from "./sealed-registry.mjs";

const INSTALL = fileURLToPath(new URL("../install.sh", import.meta.url));
const SEALED = sealedPath(CLIENTS_ALL_RENDERS);
const endpoint = "http://127.0.0.2:1";
const kept = new Map();
const code = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(line => !/^\s*#/.test(line)).join("\n");

function render(service, extra = []) {
  const key = JSON.stringify([service, extra]);
  if (kept.has(key)) return kept.get(key);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-service-"));
  const args = ownedArgs({ service });
  if (service === "my-service") {
    const registry = JSON.parse(fs.readFileSync(args[3], "utf8"));
    const owner = registry.services[service];
    owner.channel.server = owner.mcp[0].name = "chosen-inbox";
    fs.writeFileSync(args[3], JSON.stringify(registry));
  }
  const result = spawnSync("bash", [INSTALL, "--all", "--endpoint", endpoint, ...args, ...extra, "--render-only", dir],
    { encoding: "utf8", timeout: 180000, env: withPath(process.env, SEALED.PATH) });
  const answer = { dir, result };
  kept.set(key, answer);
  return answer;
}

function plan(text) {
  const candidates = [...new Set(text.match(/[A-Za-z0-9+/=]{40,}/g))].flatMap(value => {
    try { const data = JSON.parse(Buffer.from(value, "base64").toString()); return data.state === "declared" ? [data] : []; }
    catch { return []; }
  });
  assert.equal(candidates.length, 1, "the rendered launcher must carry exactly one channel plan");
  return candidates[0];
}

test("explicit service, registry channel name, and derived directories reach all rendered launchers", () => {
  const { dir, result } = render("my-service");
  assert.equal(result.status, 0, result.stderr);
  const claude = code(dir, "claude-aify");
  assert.ok(claude.includes('AIFY_OWN_SERVICE="my-service"'));
  assert.equal(plan(claude).channel.server, "chosen-inbox");
  assert.match(claude, /\.my-service\/mcp\/stdio/);
  assert.match(code(dir, "codex-aify"), /^LOG_ROOT=.*\/my-service"$/m);
  const launchers = fs.readdirSync(dir).filter(name => name.endsWith("-aify"));
  assert.ok(launchers.length >= 3, launchers.join(", "));
  for (const name of launchers) assert.doesNotMatch(code(dir, name), /aify-comms|AIFY_COMMS/);
});

test("an explicit native base still wins over service-derived paths", () => {
  const { dir, result } = render("svc-seven", ["--native-base", "/tmp/elsewhere"]);
  assert.equal(result.status, 0, result.stderr);
  const claude = code(dir, "claude-aify");
  assert.match(claude, /\/tmp\/elsewhere\/mcp\/stdio/);
  assert.doesNotMatch(claude, /\.svc-seven\/mcp\/stdio/);
});

test("unsafe or empty service names never reach a render", () => {
  for (const service of ["bad name!", 'quote"inside', "semi;colon", ""]) {
    const { result, dir } = render(service);
    assert.equal(result.status, 78, result.stderr);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
