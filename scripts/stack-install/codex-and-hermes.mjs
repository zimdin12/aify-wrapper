#!/usr/bin/env node
// codex-aify and hermes-aify in a throwaway profile, with stand-in clients and a stand-in comms bridge (aify-wrapper#39):
// with Node 18 active and with none, does every program of ours run on the stack's own Node? run.mjs asks this for
// claude-aify. Without the recorded Node the same launches must stop: that is the control.
//
//   node scripts/stack-install/codex-and-hermes.mjs
//
// The stack is written by the stand-in installer in tests/fixtures. Node 22.23.4 and 18.20.8 are downloaded as run.mjs does
// it. The profile is sealed the same way, so on Linux it needs a container such as node:22-bookworm. Not covered: a managed
// hermes-aify, which needs a running aify-env. Exit 0 only when every check passed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readStackRecord, stackRoot } from "../../lib/stack-install.mjs";
import { fetchNode } from "./fetch-node.mjs";
import { SealedProfile } from "./sealed-profile.mjs";

const WIN = process.platform === "win32", ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const fwd = (file) => file.replaceAll("\\", "/");
const same = (a, b) => { try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch { return false; } };
const BASH = WIN ? "bash.exe" : "/bin/bash";
let failed = 0;
const check = (name, ok, detail = "") => { if (!ok) failed += 1; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `: ${detail}`}`); return ok; };
const start = (program, args, env, cwd) => new Promise((resolve) => {
  const child = spawn(program, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000, windowsHide: true });
  let said = ""; for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => { said += d; });
  child.on("error", (e) => resolve({ status: null, said: e.message })); child.on("exit", (status) => setTimeout(() => resolve({ status, said }), 200));
});

const downloads = path.join(ROOT, ".check-output", "nodes");
const a = await fetchNode("22.23.4", downloads), old = await fetchNode("18.20.8", downloads);
const names = ["aify-env", "aify-wrapper-install", "aify-wrapper-check", "aify-wrapper-connect", "aify-herdr-pane", "herdr-aify"];
const profile = await SealedProfile.create({ nodes: { a, old }, names });
try {
  profile.use("a");
  profile.seal(path.join(ROOT, "scripts/stack-install/guard.mjs"));
  const env = () => ({ ...profile.env(), AIFY_STACK_PROBE_HOLD: "" });
  const installed = await start(BASH, [path.join(ROOT, "tests/fixtures/stack-installer/install.sh")], env(), profile.home);
  if (!check("the stand-in installer writes the stack", installed.status === 0, installed.said.slice(-500))) throw new Error("no stack");
  const own = readStackRecord(stackRoot({ env: profile.env(), home: profile.home })).record.node.path;

  // ---- the stand-ins: a comms bridge, and the two clients ----
  const at = (name) => path.join(profile.root, name), bridge = at("bridge"), clients = at("client"), seen = at("seen"), helper = at("helper");
  for (const dir of [bridge, clients, seen, helper, path.join(profile.home, ".codex", "sessions")]) fs.mkdirSync(dir, { recursive: true });
  const note = `import fs from "node:fs"; import path from "node:path";\nconst note = (name) => fs.appendFileSync(path.join(process.env.SEEN, name), process.execPath + "\\n");\n`;
  fs.writeFileSync(path.join(bridge, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(bridge, "agent-state-event.mjs"), `${note}note("agent-state-event");\n`);
  fs.writeFileSync(path.join(bridge, "agent-for-handle.mjs"), `${note}note("agent-for-handle");\n`);
  fs.writeFileSync(path.join(bridge, "server.js"), `${note}note("warmed-bridge");\n`);
  fs.writeFileSync(path.join(bridge, "hermes-endpoint.js"), `${note}note("hermes-endpoint");\nexport const readSessionIdMarker = () => "";\n`);
  fs.writeFileSync(path.join(bridge, "hermes-managed-host.js"), `${note}const [verb] = process.argv.slice(2);\nnote("managed-host-" + verb);\nif (verb === "run") setTimeout(() => {}, 60_000);\n`);
  // The clients' own programs run on a Node named in full, without the probe: only ours are measured.
  const node22 = path.join(profile.nvm, "a", WIN ? "node.exe" : "bin/node"), third = path.join(helper, WIN ? "node.exe" : "node");
  fs.copyFileSync(node22, third); fs.chmodSync(third, 0o755);
  fs.writeFileSync(path.join(helper, "listen.cjs"), 'require("net").createServer((s) => { s.on("error", () => {}); s.end(); }).listen(Number(process.argv[2].split(":").pop()), "127.0.0.1"); setTimeout(() => process.exit(), 30000);\n');
  // A gateway as Hermes 1.0.8 is one: its page carries no token, and /api/ws opens only with the one it was started with.
  const gateway = `const http = require("http"), crypto = require("crypto");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]), token = process.env.HERMES_DASHBOARD_SESSION_TOKEN;
const server = http.createServer((q, r) => { r.setHeader("connection", "close"); r.end("<html></html>"); });
server.on("upgrade", (q, socket) => { socket.on("error", () => {}); if (new URL(q.url, "http://x").searchParams.get("token") !== token) return socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n"); const accept = crypto.createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n"); setTimeout(() => socket.destroy(), 500); });
server.listen(port, "127.0.0.1"); setTimeout(() => process.exit(), 30000);\n`;
  fs.writeFileSync(path.join(helper, "gateway.cjs"), gateway);
  const leave = (name) => `{ node --version || echo none; } > "$SEEN/${name}.node" 2>/dev/null\nprintf '%s\\n' "$@" > "$SEEN/${name}.args"\nprintf '%s' "$AIFY_NODE" > "$SEEN/${name}.aify-node"\n`;
  fs.writeFileSync(path.join(clients, "codex"), `#!/bin/bash
for a in "$@"; do if [ "$a" = app-server ]; then
  printf '%s\\n' "$@" > "$SEEN/codex.app-server"
  prev=""; for b in "$@"; do [ "$prev" = --listen ] && url="$b"; prev="$b"; done
  unset NODE_OPTIONS; exec "$HELPER/${path.basename(third)}" "$HELPER/listen.cjs" "$url"
fi; done
${leave("codex")}`, { mode: 0o755 });
  fs.writeFileSync(path.join(clients, "hermes"), `#!/bin/bash
if [ "$1" = dashboard ]; then unset NODE_OPTIONS; exec "$HELPER/${path.basename(third)}" "$HELPER/gateway.cjs" "$@"; fi
${leave("hermes")}`, { mode: 0o755 });
  // Windows starts the gateway without a shell, so it needs a real program: Node under hermes' name, which runs the file
  // called "dashboard" in the folder it is started in.
  if (WIN) { fs.copyFileSync(node22, path.join(clients, "hermes.exe")); fs.writeFileSync(path.join(profile.home, "dashboard"), gateway); }

  const registry = path.join(profile.home, ".aify", "services.json"); fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ version: 1, services: { probe: { endpoint: "http://127.0.0.2:1", turnStart: { path: "/t", budgetMs: 200 } } } }));
  const log = at("ran.jsonl");
  const run = (line, more = {}) => {
    const e = { ...env(), SEEN: fwd(seen), HELPER: fwd(helper), AIFY_AGENT_LEASE_WATCH: "0", ...more };
    e.PATH = [clients, e.PATH].join(path.delimiter);
    return start(BASH, ["-c", line], e, profile.home);
  };
  for (const client of ["codex", "hermes"]) {
    const wrote = await run(`aify-wrapper-install --client ${client} --service probe --endpoint http://127.0.0.2:1 --bridge-dir '${fwd(bridge)}' --render-only '${fwd(profile.commands)}' --registry '${fwd(registry)}'`);
    if (!check(`aify-wrapper-install writes ${client}-aify`, wrote.status === 0, wrote.said.slice(-600))) throw new Error("no launcher");
  }

  /** One launch: what it exited with, and every program that ran on Node with the Node it ran on. */
  const launch = async (client, args) => {
    fs.rmSync(log, { force: true }); fs.rmSync(seen, { recursive: true, force: true }); fs.mkdirSync(seen);
    const ran = await run(`${client}-aify --aify-agent ${client}-probe ${args}`, { AIFY_STACK_PROBE_LOG: log });
    await new Promise((r) => setTimeout(r, 1500));
    const rows = (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []).filter(Boolean).map((row) => JSON.parse(row)).filter((row) => !/hermes\.exe$/i.test(row.exec));
    const files = Object.fromEntries(fs.readdirSync(seen).map((f) => [f, fs.readFileSync(path.join(seen, f), "utf8").trim()]));
    return { ran, rows, files, foreign: rows.filter((row) => !same(row.exec, own)) };
  };
  const short = (rows) => [...new Set(rows.map((row) => path.basename(row.script)))].join(", ");
  const cases = [["codex", "--resident"], ["codex", "--managed"], ["hermes", "--resident"]];
  for (const [label, when] of [["old", "Node 18 active"], [null, "no Node on PATH"]]) {
    profile.use(label);
    for (const [client, mode] of cases) {
      const { ran, rows, files, foreign } = await launch(client, mode);
      const title = `${when}: ${client}-aify ${mode}`;
      if (!check(`${title} starts the client`, ran.status === 0 && files[`${client}.args`] !== undefined, `exit ${ran.status}: ${ran.said.slice(-900)}`)) continue;
      check(`${title}: all ${rows.length} of our programs ran on the stack's Node`, rows.length > 2 && foreign.length === 0, JSON.stringify(foreign).slice(0, 500));
      check(`${title}: the client gets AIFY_NODE`, same(files[`${client}.aify-node`], own), files[`${client}.aify-node`]);
      const inBridge = Object.entries(files).filter(([f]) => !f.includes("."));
      check(`${title}: the bridge's programs ran on it too (${inBridge.map(([f]) => f).join(", ")})`, inBridge.length > 0 && inBridge.every(([, text]) => text.split("\n").every((exec) => same(exec, own))), JSON.stringify(inBridge));
      console.log(`      the agent's own node: ${files[`${client}.node`]}; ours: ${short(rows)}`);
      if (/withheld|unavailable|could not|FATAL|not found/i.test(ran.said)) console.log(`      it said: ${ran.said.trim().slice(0, 600)}`);
      if (client === "codex") console.log(`      codex hooks passed: ${(files["codex.app-server"].match(/aify-turn-start\.mjs/g) ?? []).length}`);
    }
  }

  // ---- control: without the recorded Node the same launches must fail or run on the user's Node ----
  const paths = path.join(profile.commands, "aify-commands.paths"), kept = fs.readFileSync(paths);
  fs.rmSync(paths);
  for (const [label, when] of [["old", "Node 18 active"], [null, "no Node on PATH"]]) {
    profile.use(label);
    for (const client of ["codex", "hermes"]) {
      const { ran, rows, files, foreign } = await launch(client, "--resident");
      const broke = ran.status !== 0 || files[`${client}.args`] === undefined;
      check(`CONTROL, no recorded Node, ${when}: ${client}-aify does not pass`, broke || foreign.length > 0, `exit ${ran.status}, ${rows.length} rows`);
      console.log(`      exit ${ran.status}, on another Node: ${foreign.length}; it said: ${ran.said.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}`);
    }
  }
  fs.writeFileSync(paths, kept);
} finally {
  profile.use(null);
  try { profile.dispose(); } catch (error) { console.log(`left behind: ${error.message}`); }
}
console.log(failed ? `${failed} failed` : "all passed");
process.exitCode = failed ? 1 : 0;
