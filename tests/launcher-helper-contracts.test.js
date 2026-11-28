import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { codexHookHash, codexHookTrustKey, codexTurnStartTrusted } from "../lib/codex-herdr-hooks.mjs";
import { codexHookLines } from "../lib/codex-hook-cli.mjs";
import { declaredApprovalNames, managedApprovalSettings, supportsApprovalDefault } from "../lib/codex-managed-approval.mjs";
import { icaclsPath } from "../lib/credential-custody.mjs";

test("supportsApprovalDefault admits stable releases at or above 0.122.0", () => {
  for (const [release, expected] of [["0.121.9", false], ["0.122.0", true], ["1.0.0", true], ["1.0.0-beta.1", false]]) {
    assert.equal(supportsApprovalDefault(`codex-cli ${release}`), expected, release);
  }
});

test("declaredApprovalNames sorts and deduplicates across services", () => {
  const registry = { services: {
    first: { mcp: [{ name: "zeta" }, { name: "alpha" }] },
    second: { mcp: [{ name: "zeta" }, { name: "beta" }] },
  } };
  assert.deepEqual(declaredApprovalNames(registry), ["alpha", "beta", "zeta"]);
});

test("managedApprovalSettings refuses malformed inventory and emits settings only for present plain keys", () => {
  assert.throws(() => managedApprovalSettings([], "{}"), /unexpected Codex MCP inventory/);
  assert.throws(() => managedApprovalSettings([], '[{"name":""}]'), /unexpected Codex MCP inventory/);
  const inventory = JSON.stringify([{ name: "plain" }, { name: "not.plain" }, { name: "native-only" }]);
  assert.deepEqual(managedApprovalSettings(["not.plain"], inventory).settings, []);
  const { settings, notice } = managedApprovalSettings(["missing", "plain", "not.plain"], inventory);
  assert.deepEqual(settings, ['mcp_servers.plain.default_tools_approval_mode="approve"']);
  assert.match(notice, /not plain Codex keys/);
  assert.equal(managedApprovalSettings(["plain"], inventory).notice, "");
});

test("codexTurnStartTrusted checks the prompt's actual handler slot and synchronous command hash", () => {
  const event = "user_prompt_submit";
  const command = 'node "/fixture/turn-start.mjs"';
  const row = (index, background = false) => {
    const key = codexHookTrustKey(event, { handlerIndex: index });
    return `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${codexHookHash(event, command, background)}"\n`;
  };
  assert.equal(codexTurnStartTrusted(row(0), command, false), true, "first handler without pane state");
  assert.equal(codexTurnStartTrusted(row(1), command, true), true, "second handler with pane state");
  assert.equal(codexTurnStartTrusted(row(0), command, true), false, "cannot borrow trust from the first handler");
  assert.equal(codexTurnStartTrusted(row(1, true), command, true), false, "async trust does not cover a sync hook");
});

test("codexHookLines emits one prompt pair only when a valid target and command are present", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aify-hook-lines-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const runner = path.join(home, "helper with spaces.mjs").split(path.sep).join("/");
  const registry = path.join(home, "services.json");
  const env = { AIFY_SERVICE_REGISTRY: registry, CODEX_HOME: home };
  const note = (message) => assert.fail(message);
  const lines = script => codexHookLines(["--turn-start-script", script], { env, note });
  fs.writeFileSync(registry, JSON.stringify({ version: 1, services: {} }));
  assert.deepEqual(lines(runner), [], "no opt-in, no prompt pair");
  fs.writeFileSync(registry, JSON.stringify({ version: 1, services: {
    dash: { endpoint: "http://127.0.0.1:1", turnStart: { path: "/turn" } },
  } }));
  const command = JSON.stringify(`node "${runner}"`);
  assert.deepEqual(lines(runner), ["-c", `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${command},timeout=3,async=false}]}]`]);
  assert.deepEqual(lines("relative.mjs"), [], "do not install a relative hook command");
});

test("icaclsPath uses the named system root without falling back to PATH", () => {
  const root = path.resolve("fixture Windows root");
  const expected = path.join(root, "System32", "icacls.exe");
  assert.equal(icaclsPath({ SystemRoot: root, WINDIR: `${root}-other` }), expected);
  assert.equal(icaclsPath({ windir: root }), expected);
  assert.equal(icaclsPath({ PATH: expected }), "");
});
