// A dashboard Reset starts a fresh conversation (a launcher defect found on a live host on 2026-09-08):
// Reset sets AIFY_HERMES_FRESH_CONTEXT=1, which this launcher never read, so a Reset resumed the old (often dead)
// session. The launcher must mint an id hermes has never seen and drop the agent's markers.
//
// (This file also held kill_prior's port-kill tests: `lsof -ti tcp:$port | xargs kill` once SIGTERMed aify-env.
// kill_prior kills no gateway since 0.9.10, when aify-env took over ending an older lifetime's gateway.)
import { test } from "node:test";
import { checkoutSource } from "./sibling-checkouts.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = fs.readFileSync(path.join(ROOT, "wrappers", "hermes-aify.sh.in"), "utf8");

test("the delivery-loop kill goes through the node reap, whose id match is whole (tests/hermes-prior-runs.test.js)", () => {
  assert.match(TEMPLATE, /aify-hermes-reap-prior\.mjs" --agent "\$agent_id"/, "`run probe-agent` must not match `run probe-agent-2`");
});

test("a fresh-context launch mints a new session id before the handle is exported, and drops the marker", () => {
  const block = TEMPLATE.indexOf('if [ "${AIFY_HERMES_FRESH_CONTEXT:-}" = "1" ]');
  const firstExport = TEMPLATE.indexOf('if [ "$HERMES_EXPLICIT_SESSION_HANDLE" = "true" ] && [ -n "$HERMES_SESSION_HANDLE" ]');
  assert.ok(block > 0, "the fresh-context block exists");
  assert.ok(block < firstExport, "it runs before the explicit-handle export");
  assert.match(TEMPLATE, /HERMES_EXPLICIT_SESSION_HANDLE="true"/);
  // Actual deletion and preservation are exercised below against the real marker writers.
});

for (const [fresh, failure] of [[true, ""], [false, ""], [true, "import"], [true, "rm"]]) {
  test(failure ? `a ${failure} cleanup failure warns but the fresh launch continues` :
    `the launcher's reset block ${fresh ? "clears" : "preserves"} the lifetime markers only`, async (t) => {
    const source = checkoutSource({ variable: "AIFY_COMMS_REPO", files: ["mcp/stdio/hermes-endpoint.js", "mcp/stdio/hermes-loop-ready.js"],
      required: process.env.AIFY_COMMS_REPO !== undefined });
    if (source.skip) { t.skip(source.skip); return; }
    const stdio = path.join(source.root, "mcp/stdio");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-markers-"));
    const temp = path.join(dir, "temp");
    const home = path.join(dir, "home");
    const bundle = path.join(dir, "installed-wrapper");
    const savedEnv = { ...process.env };
    const target = "fixture.target";
    const sibling = "fixture.target-sibling";
    const old = "fixture_old_session";
    try {
      for (const root of [temp, home, bundle]) fs.mkdirSync(root);
      // Seal before importing the real owners, including os.homedir() on Windows.
      Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp, HOME: home,
        USERPROFILE: home, HERMES_HOME: path.join(home, ".hermes") });
      const endpoint = await import(pathToFileURL(path.join(stdio, "hermes-endpoint.js")));
      const ready = await import(pathToFileURL(path.join(stdio, "hermes-loop-ready.js")));

      // Mirror the packaged helper directories, never a live bridge's node_modules.
      const packaged = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).files;
      for (const name of ["bin/", "lib/", "wrappers/", "render.sh"]) {
        assert.ok(packaged.includes(name), `${name} must ship in the package`);
        fs.cpSync(path.join(ROOT, name), path.join(bundle, name), { recursive: true });
      }
      const values = Object.fromEntries([...TEMPLATE.matchAll(/@@([A-Z0-9_]+)@@/g)].map((m) => [m[1], ""]));
      Object.assign(values, { SERVICE_NAME: "owned-service", WRAPPER_DIR: bundle.replaceAll("\\", "/"),
        HERMES_STDIO_DIR: (failure === "import" ? path.join(dir, "missing-stdio") : stdio).replaceAll("\\", "/") });
      const launcher = path.join(dir, "hermes-aify");
      const render = spawnSync("bash", [path.join(bundle, "render.sh").replaceAll("\\", "/"),
        "hermes-aify.sh.in", launcher.replaceAll("\\", "/"),
        ...Object.entries(values).map(([key, value]) => `${key}=${value}`)], { encoding: "utf8" });
      assert.equal(render.status, 0, render.stderr);
      const emitted = fs.readFileSync(launcher, "utf8");
      const start = emitted.indexOf('if [ "${AIFY_HERMES_FRESH_CONTEXT:-}" = "1" ]');
      assert.ok(start > 0 && start < emitted.indexOf('aify_hermes_kill_prior "$HERMES_AIFY_AGENT_ID"'));
      const block = emitted.slice(start, emitted.indexOf("\nfi", start) + 3);
      const wrapperRoot = emitted.split("\n").find(line => line.startsWith('AIFY_WRAPPER_DIR_FWD='));
      assert.ok(wrapperRoot);

      for (const id of [target, sibling]) {
        assert.equal(endpoint.writeSessionIdMarker(id, old, { tempDir: temp }), true);
        // A gateway-URL marker an older bridge wrote (before 0.9.10) is still cleared; nothing writes one now.
        fs.writeFileSync(path.join(temp, `aify-hermes-gateway-${endpoint.sanitizeAgentId(id)}`), "ws://127.0.0.1:19001/api/ws");
        ready.writeLoopReady(id, temp);
      }
      const before = fs.readdirSync(temp).map(name => [path.join(temp, name), fs.readFileSync(path.join(temp, name), "utf8")]);
      assert.equal(before.length, 6);
      const safe = endpoint.sanitizeAgentId(target);
      const session = path.join(temp, `aify-hermes-session-${safe}`);
      if (failure === "rm") {
        fs.unlinkSync(session);
        fs.mkdirSync(session);
        fs.writeFileSync(path.join(session, "retained"), old);
      }
      // Execute the emitted Reset caller only, before reap, host or triad can run.
      const preload = pathToFileURL(path.join(ROOT, "tests/test-data/fresh-markers-sealed.mjs")).href;
      const result = spawnSync("bash", ["-c", `${wrapperRoot}\n${block}\nprintf '%s' "$HERMES_SESSION_HANDLE"`], {
        encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--import=${preload}`,
          AIFY_HERMES_FRESH_CONTEXT: fresh ? "1" : "",
          HERMES_AIFY_AGENT_ID: target, HERMES_SESSION_HANDLE: old },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /FORBIDDEN/, "cleanup must not spawn or use the network");
      const warnings = result.stderr.split("\n").filter(line => line.startsWith("[hermes-aify] WARN: could not clear")); // a checkout without its packages also cannot keep the old id
      assert.equal(warnings.length, failure ? 1 : 0, result.stderr);
      if (failure) {
        assert.ok(warnings[0].startsWith(`[hermes-aify] WARN: could not clear ${target}'s markers: `));
        assert.match(warnings[0], failure === "import" ? /Cannot find module/ : /directory|EISDIR/);
      }
      for (const [file, bytes] of before) {
        if (failure === "rm" && file === session) {
          assert.equal(fs.readFileSync(path.join(session, "retained"), "utf8"), bytes);
          continue;
        }
        const cleared = fresh && !failure && ["session", "gateway", "loop-ready"].some(kind => path.basename(file) === `aify-hermes-${kind}-${safe}`);
        if (cleared) assert.equal(fs.existsSync(file), false, `Reset must clear ${file}`);
        else assert.equal(fs.readFileSync(file, "utf8"), bytes, file);
      }
      if (fresh) assert.notEqual(result.stdout, old);
      else assert.equal(result.stdout, old);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// The bridge is a stand-in here: what it does with the id is its own test's; which files it is given, and when, is ours.
for (const [name, body, says] of [
  ["keeps the old id first", (log) => `export function leaveOwnSession(agent, where) { fs.writeFileSync(${log}, JSON.stringify({ agent, ...where, marker: fs.existsSync(where.tempDir + "/aify-hermes-session-probe") })); return "KEPT"; }`, /old session is kept in KEPT/],
  ["still clears the markers when the id cannot be kept", () => 'export function leaveOwnSession() { throw new Error("disk\\nfull"); }', /WARN: the id of probe's old session could not be kept: disk full/],
  ["does as before with a bridge that cannot keep it", () => "export const other = 1;", null],
]) test(`a Reset ${name}`, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-keep-")), at = (file) => path.join(dir, file);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(at("package.json"), '{"type":"module"}');
  fs.writeFileSync(at("hermes-endpoint.js"), "export const sanitizeAgentId = (id) => id;\n");
  fs.writeFileSync(at("hermes-active-session.mjs"), `import fs from "node:fs";\n${body(JSON.stringify(at("asked")))}\n`);
  fs.writeFileSync(at("aify-hermes-session-probe"), "old");
  const run = spawnSync(process.execPath, [path.join(ROOT, "bin/aify-hermes-fresh-markers.mjs"), dir, "probe", at("active.json")],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(at("aify-hermes-session-probe")), false, "the Reset did not clear the marker");
  if (says) assert.match(run.stderr, says); else assert.equal(run.stderr, "");
  if (fs.existsSync(at("asked"))) assert.deepEqual(JSON.parse(fs.readFileSync(at("asked"), "utf8")), { agent: "probe", activeSessionFile: at("active.json"), tempDir: dir, marker: true });
  else assert.notEqual(says?.source.includes("KEPT"), true, "the bridge was never asked");
});

test("the Reset names the active-session file the TUI is given later", () => {
  const named = [...TEMPLATE.matchAll(/HERMES_AIFY_ACTIVE_SESSION_FILE=/g)].length;
  assert.equal(named, 1, "one place says where that file is");
  assert.match(TEMPLATE, /aify-hermes-fresh-markers\.mjs" "@@HERMES_STDIO_DIR@@" "\$HERMES_AIFY_AGENT_ID" "\$HERMES_AIFY_ACTIVE_SESSION_FILE"/);
  assert.match(TEMPLATE, /export HERMES_TUI_ACTIVE_SESSION_FILE="\$HERMES_AIFY_ACTIVE_SESSION_FILE"/);
});
