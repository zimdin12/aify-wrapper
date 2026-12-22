// A throwaway user profile with its own version manager's folder, and the refusals that keep a run away from the real one.
//
// The child environment is built from nothing: each variable is named here, and every path in it lies in the profile or
// in a system folder that holds no Node and no stack command. `refusals` checks that on the finished environment, so a
// mistake in building it stops the run before anything is started.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { cp } from "node:fs/promises"; // Node 22's cpSync ends the process on Windows under a folder name with non-English letters
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WINDOWS = process.platform === "win32";
const real = (file) => { try { return fs.realpathSync.native(file); } catch { return path.resolve(file); } };
const same = (file) => (WINDOWS ? real(file).toLowerCase() : real(file));
const inside = (file, folder) => { const [a, b] = [same(file), same(folder)]; return a === b || a.startsWith(b + path.sep); };

/** The folders of this computer's own user that a run must never write, whatever they are called there. */
export function protectedFolders(env = process.env, home = os.homedir()) {
  const local = WINDOWS ? env.LOCALAPPDATA ?? path.join(home, "AppData", "Local") : env.XDG_DATA_HOME ?? path.join(home, ".local", "share");
  return [path.join(home, ".local", "bin"), path.join(local, "aify"), ...[".aify", ".claude", ".codex", ".hermes", ".nvm"].map((name) => path.join(home, name)),
    ...["NVM_HOME", "NVM_SYMLINK", "NVM_DIR"].map((name) => env[name]).filter(Boolean)];
}

/** Every reason not to start: a path of `env` outside the profile and the system folders, or a system folder that is not clean. */
export function refusals({ root, env, system, names, protect = protectedFolders() }) {
  const found = [];
  for (const folder of protect) if (inside(root, folder) || inside(folder, root)) found.push(`the profile ${root} overlaps ${folder}`);
  for (const [name, value] of Object.entries(env)) {
    for (const part of name === "PATH" ? value.split(path.delimiter) : [value]) {
      if (path.isAbsolute(part) && !inside(part, root) && !system.some((folder) => inside(part, folder))) found.push(`${name} names ${part}, outside the profile`);
    }
  }
  for (const folder of system) {
    for (const name of ["node", ...names]) {
      for (const end of WINDOWS ? ["", ".exe", ".cmd", ".ps1"] : [""]) {
        if (fs.existsSync(path.join(folder, name + end))) found.push(`the system folder ${folder} holds ${name + end}`);
      }
    }
  }
  return found;
}

/** The folders every shell has, and on Windows Git's own, which only Git Bash is sure to have. */
function systemFolders() {
  if (!WINDOWS) return { always: ["/usr/bin", "/bin"], git: [] };
  const windows = process.env.SystemRoot;
  const git = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(); // <Git>/mingw64/libexec/git-core
  const gitRoot = path.resolve(git, "..", "..", "..");
  return { git: [path.join(gitRoot, "usr", "bin"), path.join(gitRoot, "cmd")], always: [path.join(windows, "System32"), path.join(windows, "System32", "WindowsPowerShell", "v1.0"), windows] };
}

/**
 * The start of the profile folder's name: letters that a path can lose on its way through a script. On Linux npm builds
 * node-pty, and node-gyp's Makefile breaks on a space or an "&" in the home folder's path, so there it has neither.
 */
const NAME = WINDOWS ? "aify st\u00e4ck & test " : "aify-st\u00e4ck-test-";

export class SealedProfile {
  /** A new profile. `nodes` maps a version label to a folder holding that Node and its npm; both are only read. */
  static async create({ nodes, ...rest }) {
    const profile = new SealedProfile(rest);
    for (const [label, from] of Object.entries(nodes)) await profile.#copyNode(from, path.join(profile.nvm, label));
    return profile;
  }

  constructor({ names, parent = os.tmpdir() }) {
    this.root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, NAME)));
    this.names = names;
    this.home = path.join(this.root, "home");
    this.commands = path.join(this.home, ".local", "bin");
    this.nvm = path.join(this.root, "nvm");
    this.current = path.join(this.nvm, "current");
    this.hold = path.join(this.root, "hold");
    this.folders = systemFolders();
    this.system = [...this.folders.git, ...this.folders.always];
    for (const dir of [this.commands, this.nvm, path.join(this.root, "tmp"), path.join(this.home, "AppData", "Local"), path.join(this.home, "AppData", "Roaming")]) fs.mkdirSync(dir, { recursive: true });
  }

  /** Node and its npm only: a real version folder also holds that user's own global packages. */
  async #copyNode(from, to) {
    const parts = WINDOWS ? ["node.exe", "npm", "npm.cmd", "npx", "npx.cmd", "node_modules/npm"] : ["bin/node", "bin/npm", "bin/npx", "lib/node_modules/npm"];
    for (const part of parts) await cp(path.join(from, part), path.join(to, part), { recursive: true, verbatimSymlinks: true });
  }

  get bin() { return WINDOWS ? this.current : path.join(this.current, "bin"); }

  /** What `nvm use` does: the one folder on PATH now shows another version. */
  use(label) {
    fs.rmSync(this.current, { recursive: false, force: true });
    if (label) fs.symlinkSync(path.join(this.nvm, label), this.current, WINDOWS ? "junction" : "dir");
  }

  remove(label) { fs.rmSync(path.join(this.nvm, label), { recursive: true }); }

  env({ commandsOnPath = true, gitOnPath = true } = {}) {
    const local = path.join(this.home, "AppData", "Local"), tmp = path.join(this.root, "tmp");
    return {
      HOME: this.home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, npm_config_cache: path.join(this.root, "npm-cache"),
      npm_config_userconfig: path.join(this.home, ".npmrc"), npm_config_update_notifier: "false", GIT_TERMINAL_PROMPT: "0",
      PATH: [this.bin, ...(commandsOnPath ? [this.commands] : []), ...(gitOnPath ? this.folders.git : []), ...this.folders.always].join(path.delimiter),
      AIFY_ENV_ENDPOINT: "http://127.0.0.2:1", // nobody listens there: the running aify-env is never asked anything
      AIFY_STACK_PROBE_HOLD: this.hold,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(this.root, "guard.mjs")).href}`,
      ...(WINDOWS && { USERPROFILE: this.home, LOCALAPPDATA: local, APPDATA: path.join(this.home, "AppData", "Roaming"), SystemRoot: process.env.SystemRoot,
        ComSpec: path.join(process.env.SystemRoot, "System32", "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD" }),
    };
  }

  /** Stops the run when the finished environment could reach anything real, or its guard does not hold. */
  seal(guard, installerEnv = {}) {
    fs.copyFileSync(guard, path.join(this.root, "guard.mjs"));
    const found = refusals({ root: this.root, env: { ...installerEnv, ...this.env() }, system: this.system, names: this.names });
    if (!found.length && !this.#guardHolds()) found.push("the guard did not stop a bare aify-env");
    if (found.length) { this.dispose(); throw new Error(`refused to start:\n  ${found.join("\n  ")}`); }
  }

  /** Starts a stand-in named aify-env without arguments, in the finished environment: its code must not run. */
  #guardHolds() {
    const started = path.join(this.root, "started"), program = path.join(this.root, "aify-env.mjs");
    fs.writeFileSync(program, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(started)}, "");`);
    const ran = spawnSync(path.join(this.bin, WINDOWS ? "node.exe" : "node"), [program], { env: this.env(), cwd: this.home });
    return ran.status === 99 && !fs.existsSync(started);
  }

  dispose() { fs.rmSync(this.current, { force: true }); fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

/** What this computer's own command folder, stack, version manager and PATH setting look like, to compare after the run. */
export function realState(env = process.env, home = os.homedir()) {
  const listing = (folder) => {
    try { return fs.readdirSync(folder).sort().map((name) => { const s = fs.lstatSync(path.join(folder, name)); return `${name} ${s.size} ${s.mtimeMs}`; }).join("\n"); } catch (error) { return error.code; }
  };
  const live = new Set([".aify", ".claude", ".codex", ".hermes"].map((name) => path.join(home, name))); // other programs write these all the time
  const state = Object.fromEntries(protectedFolders(env, home).filter((folder) => !live.has(folder)).map((folder) => [folder, listing(folder)]));
  if (WINDOWS) state["the user's PATH setting"] = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" }).stdout;
  else for (const name of [".profile", ".bashrc", ".bash_profile", ".zshrc"]) state[name] = listing(path.join(home, name)) + (fs.existsSync(path.join(home, name)) ? fs.statSync(path.join(home, name)).mtimeMs : "");
  return Object.fromEntries(Object.entries(state).map(([name, text]) => [name, createHash("sha256").update(String(text)).digest("hex")]));
}
