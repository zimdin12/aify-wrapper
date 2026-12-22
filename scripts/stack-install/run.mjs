#!/usr/bin/env node
// The full test of the stack's own Node and commands (aify-wrapper#39), in a throwaway profile with its own nvm folder.
//
//   node scripts/stack-install/run.mjs --installer <install.sh> --node-a <node> --node-b <node> [--node-old <node>]
//     [--set <NAME>=<value>]... [-- <installer arguments>]
//   node scripts/stack-install/codex-and-hermes.mjs   the same question for codex-aify and hermes-aify, on its own
//
// A <node> is a folder that holds one, for example one of nvm's, which is only read; or a version such as 24.1.0, which is
// downloaded from nodejs.org into .check-output/nodes and checked (fetch-node.mjs). The installer is aify-env's own
// ./install.sh, or any other that writes aify-env's docs/STACK-INSTALL-v1.md. --set gives it one more variable, such as
// AIFY_INSTALL_WRAPPER_SOURCE to test an aify-wrapper that aify-env does not pin yet; the profile's own variables win.
// --node-old is a version aify does not support, 18.20.8 when left out: agents must start while it is the active one.
//
// IT REFUSES TO START when it could reach this computer's own PATH, ~/.local/bin or nvm (sealed-profile.mjs), and it
// compares those before and after. A Linux with its own Node in /usr/bin is refused too: use a container there, such as
// node:22-bookworm, whose Node is in /usr/local (--node-a /usr/local). Exit 0 only when every check passed; a check that
// could not run counts as a failure.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readStackRecord, stackProblems, stackRoot } from "../../lib/stack-install.mjs";
import { fetchNode } from "./fetch-node.mjs";
import { realState, SealedProfile } from "./sealed-profile.mjs";

const WINDOWS = process.platform === "win32";
const GUARD = fileURLToPath(new URL("./guard.mjs", import.meta.url));
const NODES = fileURLToPath(new URL("../../.check-output/nodes", import.meta.url));
/** Arguments that only ask, for each command. A command without a row here is a failed check, never a guess. */
const ASK = {
  "aify-env": { args: ["--version"], says: /^aify-env \d/ },
  "aify-wrapper-install": { args: ["--help"], says: /install/i },
  "aify-wrapper-check": { args: ["--json"], says: /"stackCommands"/ },
  "aify-wrapper-connect": { args: [], status: 78, says: /usage/i },
  "aify-herdr-pane": { args: ["--help"], says: /usage/i },
  "herdr-aify": { args: ["--help"], says: /usage/i },
};
/** The install's own exit codes, from the format: refused or failed, and everything done but the PATH step. */
const REFUSED = 78, ONLY_PATH_MISSING = 79;
/** Commands started at the same time. */
const LANES = 4;
const SHELLS = WINDOWS
  ? { cmd: (words) => ["cmd.exe", ["/d", "/c", ...words]], powershell: (words) => ["powershell.exe", ["-NoProfile", "-Command", `${words.join(" ")}; exit $LASTEXITCODE`]], bash: (words) => ["bash.exe", ["-c", words.join(" ")]] }
  : { sh: (words) => ["/bin/sh", ["-c", words.join(" ")]], bash: (words) => ["/bin/bash", ["-c", words.join(" ")]] };

/** The shells a user can open without any of Git's folders on PATH, so a command may not count on them there. */
const WITHOUT_GIT = ["cmd", "powershell"];

export class StackInstallTest {
  #installer; #installerArgs; #installerEnv; #nodes; #names; #guard; #say;
  #parts = {
    "switching": (profile) => this.#switching(profile),
    "update while a command runs": (profile) => this.#updateWhileRunning(profile),
    "files that are not ours": (profile) => this.#foreignFiles(profile),
    "command folder not on PATH": (profile) => this.#notOnPath(profile),
    "agents with an old Node, or none": (profile) => this.#agentsStart(profile),
  };
  results = [];

  /** `names` narrows which commands are started, and `run`'s argument which parts run; the full test leaves both out. */
  constructor({ installer, installerArgs = [], installerEnv = {}, nodes, names = Object.keys(ASK), guard = GUARD, say = (line) => process.stdout.write(`${line}\n`) }) {
    this.#installer = installer; this.#installerArgs = installerArgs; this.#installerEnv = installerEnv; this.#nodes = nodes; this.#names = names; this.#guard = guard; this.#say = say;
  }

  run(parts = Object.keys(this.#parts)) {
    return this.#comparingReality(async () => { for (const part of parts) await this.#inProfile(part, this.#parts[part]); });
  }

  async #comparingReality(work) {
    const before = realState();
    await work();
    const after = realState();
    const changed = Object.keys(before).filter((name) => before[name] !== after[name]);
    this.#check("this computer's own PATH, command folder and nvm are unchanged", changed.length === 0, changed.join(", "));
    return this.results.every((row) => row.ok);
  }

  async #inProfile(title, work) {
    this.#say(`# ${title}`);
    const profile = await SealedProfile.create({ nodes: this.#nodes, names: Object.keys(ASK) });
    profile.use("a");
    profile.seal(this.#guard, this.#installerEnv);
    try { await work(profile); }
    catch (error) { this.#check(`${title}: ran to its end`, false, error.message); }
    finally { profile.dispose(); }
  }

  #check(name, ok, detail = "") {
    this.results.push({ name, ok, detail });
    this.#say(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
    return ok;
  }

  async #install(profile, { args = [], ...where } = {}) {
    const env = { ...this.#installerEnv, ...profile.env(where), AIFY_STACK_PROBE_HOLD: "" }; // the profile's own always win
    const ran = await start(WINDOWS ? "bash.exe" : "/bin/bash", [this.#installer, ...this.#installerArgs, ...args], { env, cwd: profile.home, timeout: 900_000 });
    return { status: ran.status, said: ran.stdout + ran.stderr };
  }

  #record(profile) {
    return readStackRecord(stackRoot({ env: profile.env(), home: profile.home }));
  }

  /** Every recorded command, from every shell: it answers, and Node commands run on the stack's own copy. */
  async #allCommandsStart(profile, when) {
    const { record } = this.#record(profile);
    const jobs = this.#names.flatMap((name) => Object.entries(SHELLS).map(([shell, words]) => ({ name, shell, words, label: `${when}: ${name} from ${shell}` })));
    const verdicts = new Map();
    const waiting = [...jobs];
    await Promise.all(Array.from({ length: LANES }, async () => {
      for (let job; (job = waiting.shift());) verdicts.set(job, await this.#oneCommand(profile, record, job));
    }));
    for (const job of jobs) this.#check(job.label, verdicts.get(job) === "", verdicts.get(job));
    for (const name of Object.keys(record.commands).filter((other) => !ASK[other])) this.#check(`${when}: ${name}`, false, "this test knows no safe arguments for it");
  }

  /** What is wrong with one command from one shell, or "". */
  async #oneCommand(profile, record, { name, shell, words }) {
    const command = record.commands[name];
    if (!command) return "the record does not name it";
    const log = path.join(profile.root, `probe-${name}-${shell}.jsonl`);
    fs.rmSync(log, { force: true });
    const [program, args] = words([name, ...ASK[name].args]);
    const ran = await start(program, args, { env: { ...profile.env({ gitOnPath: !WITHOUT_GIT.includes(shell) }), AIFY_STACK_PROBE_LOG: log }, cwd: profile.home, timeout: 120_000 });
    if (ran.status !== (ASK[name].status ?? 0) || !ASK[name].says.test(ran.stdout + ran.stderr)) return `exit ${ran.status}: ${(ran.stderr || ran.stdout).trim().slice(0, 300)}`;
    const rows = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    const own = command.type === "bash" || rows.some((row) => sameFile(row.script, command.script) && sameFile(row.exec, record.node.path));
    return own ? "" : `it ran on ${rows.map((row) => row.exec).join(", ") || "no Node at all"}, not on the stack's own copy`;
  }

  #problems(profile) {
    const read = this.#record(profile);
    return read.state === "read" ? stackProblems(read.record, { env: profile.env() }) : [{ name: "stack.json", detail: read.problem ?? "there is no record" }];
  }

  #sound(profile, when) {
    const problems = this.#problems(profile);
    return this.#check(`${when}: the record and every file agree`, problems.length === 0, problems.map((row) => `${row.name}: ${row.detail}`).join("; "));
  }

  async #switching(profile) {
    const first = await this.#install(profile);
    if (!this.#check("the install succeeds", first.status === 0, first.said.slice(-600)) || !this.#sound(profile, "installed")) return;
    await this.#allCommandsStart(profile, "installed");
    if (!WINDOWS) await this.#startsThroughALink(profile);

    profile.use("b");
    await this.#allCommandsStart(profile, "after switching Node");
    await this.#doctorAgrees(profile, "after switching Node");
    await this.#namesWhatIsWrong(profile);
    profile.remove("a");
    await this.#allCommandsStart(profile, "after removing the version that installed it");
    await this.#doctorAgrees(profile, "after removing the version that installed it");
    if (this.#names.includes("aify-wrapper-install")) await this.#claudeStarts(profile);
    profile.use(null);
    await this.#allCommandsStart(profile, "with no Node on PATH");
    await this.#doctorAgrees(profile, "with no Node on PATH");
  }

  /** What `aify-env doctor` says about the stack. Its other rows ask a running aify-env, and a profile has none. */
  async #doctorAgrees(profile, when) {
    if (!this.#names.includes("aify-env")) return;
    const [program, args] = Object.values(SHELLS)[0](["aify-env", "doctor"]);
    const { status, stdout, stderr } = await start(program, args, { env: { ...profile.env(), AIFY_STACK_PROBE_HOLD: "" }, cwd: profile.home, timeout: 120_000 });
    this.#check(`${when}: aify-env doctor finds the stack in order`, /^\s*ok\s+stack\s/m.test(stdout), `exit ${status}: ${/^.*\bstack\b.*$/m.exec(stdout)?.[0] ?? (stderr || stdout).trim().slice(-300)}`);
  }

  /** A link's own target is read from the folder the link is in, not from the one the user stands in. */
  async #startsThroughALink(profile) {
    const link = path.join(profile.root, "links", "deeper", "aify-env"); // deeper than the home folder, so that its target is wrong from there
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(link), path.join(profile.commands, "aify-env")), link);
    const { status, stdout, stderr } = await start(link, ASK["aify-env"].args, { env: profile.env(), cwd: profile.home, timeout: 120_000 });
    this.#check("a command starts through a relative link in another folder", status === 0 && ASK["aify-env"].says.test(stdout), `exit ${status}: ${(stderr || stdout).trim().slice(0, 300)}`);
  }

  /**
   * A new claude-aify, rendered by the stack's own aify-wrapper-install, and a stand-in for the Claude client. `run` gives a
   * line to Git Bash or the system's; the client leaves its arguments, its hook settings and what `node` is for the agent.
   */
  async #writeClaude(profile) {
    const client = path.join(profile.root, "client"), called = path.join(profile.root, "claude-was-called"), registry = path.join(profile.home, ".aify", "services.json");
    for (const dir of [client, path.dirname(registry)]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(registry, JSON.stringify({ version: 1, services: {} }));
    fs.writeFileSync(path.join(client, "claude"), `#!/bin/sh
for word in "$@"; do printf '%s\\n' "$word"; [ "$last" != --settings ] || cp "$word" "$CLAUDE_WAS_CALLED.settings"; last=$word; done > "$CLAUDE_WAS_CALLED"
{ node --version || echo none; } > "$CLAUDE_WAS_CALLED.node" 2>/dev/null
[ ! -f "$CLAUDE_WAS_CALLED.channel.sh" ] || . "$CLAUDE_WAS_CALLED.channel.sh"
`, { mode: 0o755 });
    const quoted = (file) => `'${file.replaceAll("\\", "/")}'`;
    const run = (line, more = {}) => {
      const env = { ...profile.env(), CLAUDE_WAS_CALLED: called, ...more }, [program, args] = SHELLS.bash([line]);
      env.PATH = [client, env.PATH].join(path.delimiter);
      return start(program, args, { env, cwd: profile.home, timeout: 300_000 });
    };
    const rendered = await run(`aify-wrapper-install --client claude --no-own-service --render-only ${quoted(profile.commands)} --registry ${quoted(registry)}`);
    if (!this.#check("aify-wrapper-install writes a claude-aify", rendered.status === 0 && fs.existsSync(path.join(profile.commands, "claude-aify")), (rendered.stdout + rendered.stderr).slice(-600))) return null;
    return { run, called };
  }

  async #claudeStarts(profile) {
    const claude = await this.#writeClaude(profile);
    if (!claude) return;
    const { run, called } = claude;
    const checked = await this.#askCheck(profile);
    this.#check("aify-wrapper-check answers ok about the new claude-aify", checked.status === 0 && checked.ok && checked.current.some((row) => row.name === "claude-aify"), `exit ${checked.status}: ${checked.summary}`);
    const launched = await run("claude-aify said-to-claude");
    this.#check("the new claude-aify starts the client", launched.status === 0 && fs.existsSync(called) && fs.readFileSync(called, "utf8").includes("said-to-claude"), `exit ${launched.status}: ${(launched.stdout + launched.stderr).slice(-600)}`);
  }

  /**
   * The channel plugin, as the stack's own aify-wrapper renders it, for the stand-in client to start. sh expands `${NAME:-word}`
   * as Claude does. The installer itself is not run: it writes the user's Claude policy. Gives the file its server writes.
   */
  async #writeChannel(profile, called) {
    const lib = path.join(path.dirname(this.#record(profile).record.commands["aify-wrapper-install"].script), "lib"); // it is the package's own install.sh
    const { renderMarketplace } = await import(pathToFileURL(path.join(lib, "channel-plugin.mjs")));
    const { PLUGIN_ID } = await import(pathToFileURL(path.join(lib, "channel-route.mjs")));
    const manifest = Object.values(renderMarketplace(profile.root, { server: "channel", plugin: PLUGIN_ID })).map((text) => JSON.parse(text)).find((file) => file.mcpServers);
    const { command, args: [entry] } = manifest.mcpServers.channel;
    fs.writeFileSync(entry, `import fs from "node:fs";\nfs.writeFileSync(process.env.CLAUDE_WAS_CALLED + ".channel", process.execPath);\n`);
    fs.writeFileSync(`${called}.channel.sh`, `"${command}" '${entry.replaceAll("\\", "/")}'\n`);
    return `${called}.channel`;
  }

  /** A named claude-aify starts, and its hooks run, on the stack's own Node, while the agent keeps the user's. */
  async #agentsStart(profile) {
    if (!this.#names.includes("aify-wrapper-install")) return; // it renders a launcher, as #claudeStarts does
    const first = await this.#install(profile);
    if (!this.#check("the install before the agents succeeds", first.status === 0, first.said.slice(-600))) return;
    const claude = await this.#writeClaude(profile);
    if (!claude) return;
    const { run, called } = claude, own = this.#record(profile).record.node.path, log = path.join(profile.root, "probe-agent.jsonl");
    const onOwn = async (line, more) => {
      fs.rmSync(log, { force: true });
      // Without the lease's watch: it outlives the launcher by a moment, and keeps the profile's Node folder in use.
      const ran = await run(line, { ...more, AIFY_STACK_PROBE_LOG: log, AIFY_STACK_PROBE_HOLD: "", AIFY_AGENT_LEASE_WATCH: "0" });
      const execs = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((row) => JSON.parse(row)).filter((row) => row.script).map((row) => row.exec) : [];
      const others = execs.filter((file) => !sameFile(file, own));
      return { ran, wrong: ran.status !== 0 ? `exit ${ran.status}: ${(ran.stderr || ran.stdout).trim().slice(0, 400)}` : !execs.length ? "it started no Node" : others.length ? `it ran on ${others.join(", ")}` : "" };
    };
    const channel = await this.#writeChannel(profile, called);
    for (const [label, when, version] of [["old", "with an old Node active", /^v\d+/], [null, "with no Node on PATH", /^none/]]) {
      profile.use(label);
      for (const file of [called, `${called}.settings`, `${called}.node`, channel]) fs.rmSync(file, { force: true });
      const { wrong } = await onOwn("claude-aify --aify-agent install-test said-to-claude");
      if (!this.#check(`${when}: a named claude-aify starts, on the stack's own Node`, wrong === "" && fs.existsSync(called), wrong || "the client was not started")) continue;
      const seen = fs.readFileSync(`${called}.node`, "utf8").trim();
      this.#check(`${when}: the agent's own node is still that one`, version.test(seen) && !seen.startsWith(`v${this.#record(profile).record.node.version}`), seen);
      const ranChannel = fs.existsSync(channel) ? fs.readFileSync(channel, "utf8") : "nothing";
      this.#check(`${when}: the channel plugin's server runs on the stack's own Node`, sameFile(ranChannel, own), `it ran on ${ranChannel}`);
      const { hooks } = JSON.parse(fs.readFileSync(`${called}.settings`, "utf8"));
      const commands = new Map(Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks).map((hook) => [/([\w-]+)\.m?js/.exec(hook.command)?.[1], { event, command: hook.command }])));
      commands.delete(undefined);
      for (const [name, { event, command }] of commands) {
        const payload = JSON.stringify({ session_id: "11111111-1111-4111-8111-111111111111", cwd: profile.home, hook_event_name: event, source: "startup", tool_name: "Read", tool_input: { file_path: "x" } });
        const hook = await onOwn(`printf %s "$HOOK_INPUT" | ${command}`, { HOOK_INPUT: payload, AIFY_AGENT_ID: "install-test" });
        this.#check(`${when}: the hook ${name} runs on the stack's own Node`, hook.wrong === "", hook.wrong);
      }
      this.#check(`${when}: there are hooks to run`, commands.size > 1, `${commands.size}`);
    }
  }

  /** What aify-wrapper-check answers when it is started as a command, with `names` for the stack commands it faults. */
  async #askCheck(profile) {
    const [program, args] = Object.values(SHELLS)[0](["aify-wrapper-check", "--json", "--strict"]);
    const ran = await start(program, args, { env: profile.env(), cwd: profile.home, timeout: 120_000 });
    try {
      const { ok, summary, current, stackCommands } = JSON.parse(ran.stdout);
      return { status: ran.status, ok, summary, current, names: stackCommands.problems.map((row) => row.name) };
    } catch { return { status: ran.status, ok: false, current: [], summary: `no report: ${ran.stderr.slice(0, 200)}` }; }
  }

  /** aify-wrapper-check, started as a command: it names a file changed by hand, and one that comes first on PATH. */
  async #namesWhatIsWrong(profile) {
    const expect = async (what, file, text) => {
      const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
      fs.writeFileSync(file, text, { mode: 0o755 });
      const { status, names } = await this.#askCheck(profile);
      this.#check(what, status === 1 && names?.join() === "aify-env", `exit ${status}, it named ${names?.join(", ") || "nothing"}`);
      if (before) fs.writeFileSync(file, before); else fs.rmSync(file);
    };
    const quiet = await this.#askCheck(profile);
    // It is not ok yet: without a launcher it says that nothing was checked. After the first one it is (#claudeStarts).
    this.#check("aify-wrapper-check finds no fault in a sound stack's commands", quiet.names?.length === 0, quiet.names?.join(", ") ?? quiet.summary);
    await expect("aify-wrapper-check names a command changed by hand", path.join(profile.commands, "aify-env"), "#!/bin/sh\necho changed\n");
    await expect("aify-wrapper-check names a command that nvm's folder hides", path.join(profile.bin, "aify-env"), "#!/bin/sh\necho another\n");
  }

  /** The install moves the stack to the Node that is active now, while a command still runs on the old one. */
  async #updateWhileRunning(profile) {
    const first = await this.#install(profile);
    if (!this.#check("the first install succeeds", first.status === 0, first.said.slice(-600))) return;
    profile.use("b");
    const before = this.#record(profile).record;
    fs.writeFileSync(profile.hold, "");
    const [program, args] = Object.values(SHELLS)[0](["aify-env", ...ASK["aify-env"].args]);
    const command = start(program, args, { env: profile.env(), cwd: profile.home, timeout: 900_000 });
    const running = await waitFor(() => fs.existsSync(`${profile.hold}.reached`), 60_000);
    const update = await this.#install(profile);
    fs.rmSync(profile.hold);
    const { status, stdout: out, stderr: err } = await command;
    const after = this.#record(profile).record;
    this.#check("the update succeeds while a command runs", running && update.status === 0, running ? update.said.slice(-600) : "the command never started");
    this.#check("the update moved the stack to the Node that is active now", Boolean(after) && after.node.path !== before.node.path, "the record names the same Node, so nothing was replaced under the running command");
    this.#check("the command that ran across the update ended normally", status === 0 && err === "" && ASK["aify-env"].says.test(out) && out.trim().split("\n").length === 1, `exit ${status}: ${out}${err}`);
    this.#check("the old Node copy is still there", fs.existsSync(before.node.path));
    if (this.#sound(profile, "updated")) await this.#allCommandsStart(profile, "after the update");
  }

  async #foreignFiles(profile) {
    const files = WINDOWS ? ["aify-herdr-pane", "aify-herdr-pane.cmd", "aify-env.ps1"] : ["aify-herdr-pane"];
    const unrelated = ["ccusage", "ccr"];
    for (const name of [...files, ...unrelated]) fs.writeFileSync(path.join(profile.commands, name), `mine: ${name}`);
    const untouched = (names) => names.every((name) => { try { return fs.readFileSync(path.join(profile.commands, name), "utf8") === `mine: ${name}`; } catch { return false; } });

    const stopped = await this.#install(profile);
    this.#check("the install stops at files that are not ours", stopped.status === REFUSED && this.#record(profile).state === "none", `exit ${stopped.status}`);
    this.#check("it names each of them", files.every((name) => stopped.said.includes(name)), stopped.said.slice(-600));
    this.#check("it has changed nothing", untouched([...files, ...unrelated]) && fs.readdirSync(profile.commands).length === files.length + unrelated.length);

    const taken = await this.#install(profile, { args: ["--take-over-commands"] });
    if (!this.#check("with --take-over-commands it succeeds", taken.status === 0, taken.said.slice(-600))) return;
    const backup = path.join(stackRoot({ env: profile.env(), home: profile.home }), "backup");
    const kept = fs.existsSync(backup) ? fs.readdirSync(backup, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : [];
    this.#check("the old files are in the backup folder", kept.length === files.length && kept.every((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8") === `mine: ${entry.name}`), kept.map((entry) => entry.name).join(", "));
    this.#check("it says where", taken.said.includes("backup"));
    this.#check("files with other names are untouched", untouched(unrelated));
    this.#sound(profile, "taken over");
  }

  async #notOnPath(profile) {
    const ran = await this.#install(profile, { commandsOnPath: false });
    this.#check("the install says that only the PATH step is missing", ran.status === ONLY_PATH_MISSING, `exit ${ran.status}: ${ran.said.slice(-600)}`);
    this.#check("it names the folder to add", ran.said.replaceAll("\\", "/").includes(profile.commands.replaceAll("\\", "/")), ran.said.slice(-600));
    this.#sound(profile, "once the folder is on PATH");
  }
}

/** One child process to its end: its status and everything it wrote. A process past its time is ended, and has no status. */
function start(program, args, { env, cwd, timeout }) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { env, cwd, timeout, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const said = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"]) child[stream].setEncoding("utf8").on("data", (text) => { said[stream] += text; });
    child.on("error", (error) => resolve({ status: null, ...said, stderr: error.message }));
    child.on("close", (status) => resolve({ status, ...said }));
  });
}

function sameFile(a, b) {
  try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch { return false; }
}

async function waitFor(ready, ms) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (ready()) return true; await new Promise((resolve) => setTimeout(resolve, 50)); }
  return false;
}

if (process.argv[1] && sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  const [own, installerArgs = []] = [process.argv.slice(2).join("\0").split("\0--\0")].map(([mine, theirs]) => [mine.split("\0"), theirs?.split("\0")])[0];
  const value = (name) => (own.includes(name) ? own[own.indexOf(name) + 1] : name === "--node-old" ? "18.20.8" : undefined);
  if (["--installer", "--node-a", "--node-b"].some((name) => !own.includes(name) || !value(name))) {
    process.stderr.write("usage: run.mjs --installer <install.sh> --node-a <node> --node-b <node> [--node-old <node>] [--set <NAME>=<value>]... [-- <installer arguments>]\n<node>: a folder that holds one, or a version to download\n");
    process.exitCode = 64;
  } else {
    const installerEnv = Object.fromEntries(own.flatMap((word, i) => (own[i - 1] === "--set" ? [[word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]] : [])));
    const node = (name) => (/^\d+\.\d+\.\d+$/.test(value(name)) ? fetchNode(value(name), NODES) : path.resolve(value(name)));
    const test = new StackInstallTest({ installer: path.resolve(value("--installer")), installerArgs, installerEnv, nodes: { a: await node("--node-a"), b: await node("--node-b"), old: await node("--node-old") } });
    const ok = await test.run();
    process.stdout.write(`\n${test.results.filter((row) => row.ok).length} of ${test.results.length} checks passed\n`);
    process.exitCode = ok ? 0 : 1;
  }
}
