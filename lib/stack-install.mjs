// The stack's own Node and commands, read from the record `aify-env install` writes. Nothing here writes or runs anything.
// The format: aify-env docs/STACK-INSTALL-v1.md.

import fs from "node:fs";
import path from "node:path";

import { resolveOnPath, suffixes } from "./path-lookup.mjs";
import { sha256Bytes } from "./template-source.mjs";

const AGAIN = "run the install again: aify-env install";

const pathsOf = (platform) => (platform === "win32" ? path.win32 : path.posix);

/** The folder that holds the record, the Node copies and the packages. */
export function stackRoot({ env = process.env, home, platform = process.platform }) {
  const p = pathsOf(platform);
  if (platform === "win32") return p.join(env.LOCALAPPDATA || p.join(home, "AppData", "Local"), "aify");
  // The XDG specification: a relative value is ignored.
  return p.join(p.isAbsolute(env.XDG_DATA_HOME ?? "") ? env.XDG_DATA_HOME : p.join(home, ".local", "share"), "aify");
}

/** The files one command has in the command folder. */
const commandFiles = (name, platform) => (platform === "win32" ? [name, `${name}.cmd`] : [name]);

/** What keeps `value` from being an object with exactly the keys of `shape`, each accepted by its own check; else null. */
function mismatch(value, shape, at) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return `${at} is not an object`;
  const extra = Object.keys(value).find((key) => !Object.hasOwn(shape, key));
  if (extra !== undefined) return `${at} has an unknown key ${JSON.stringify(extra)}`;
  const wrong = Object.keys(shape).find((key) => !Object.hasOwn(value, key) || !shape[key](value[key]));
  return wrong === undefined ? null : `${at}.${wrong} is missing or invalid`;
}

function recordProblem(record, platform) {
  if (record?.version !== 1) return `its version is ${JSON.stringify(record?.version)}, and this package reads version 1`;
  const hash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const text = (value) => typeof value === "string" && value !== "";
  const absolute = (value) => text(value) && pathsOf(platform).isAbsolute(value);
  const nested = () => true; // judged by its own shape below
  const problem = mismatch(record, { version: nested, node: nested, npmPrefix: (value) => value === null || absolute(value),
    commandsDir: absolute, paths: nested, commands: (value) => value !== null && typeof value === "object" && Object.keys(value).length > 0 }, "record")
    ?? mismatch(record.node, { version: text, path: absolute, sha256: hash }, "node")
    ?? mismatch(record.paths, { sha256: hash }, "paths");
  if (problem) return problem;
  for (const [name, command] of Object.entries(record.commands)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return `${JSON.stringify(name)} is not a command name`;
    const files = Object.fromEntries(commandFiles(name, platform).map((file) => [file, hash]));
    const found = mismatch(command, { package: text, type: (value) => value === "node" || value === "bash", script: absolute, files: nested }, name)
      ?? mismatch(command.files, files, `${name}.files`);
    if (found) return found;
  }
  return null;
}

/**
 * The record under `root`: `none` when the stack is not installed this way, `refused` with the reason when the record
 * cannot be trusted, else `read`. A caller never falls back from `refused` to the rule it had before the record.
 *
 * @returns {{state: "none"} | {state: "refused", file: string, problem: string} | {state: "read", file: string, record: object}}
 */
export function readStackRecord(root, { platform = process.platform, io = fs } = {}) {
  const file = pathsOf(platform).join(root, "stack.json");
  let text;
  try {
    text = io.readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { state: "none" } : { state: "refused", file, problem: `it cannot be read (${error.code ?? error.message})` };
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { state: "refused", file, problem: "it is not valid JSON" };
  }
  const problem = recordProblem(record, platform);
  return problem ? { state: "refused", file, problem } : { state: "read", file, record };
}

/** The file's bytes as a SHA-256, or null when it cannot be read. */
function hashOf(file, io) {
  try {
    return sha256Bytes(io.readFileSync(file));
  } catch {
    return null;
  }
}

function sameFolder(a, b, { platform, io }) {
  const real = (dir) => {
    try { return io.realpathSync(dir); } catch { return pathsOf(platform).resolve(dir); }
  };
  const [left, right] = [real(a), real(b)];
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** What is wrong with the recorded files themselves, whatever PATH finds. */
function fileProblems(record, { platform, io }) {
  const p = pathsOf(platform);
  const problems = [];
  const judge = (name, file, expected) => {
    const actual = hashOf(file, io);
    if (actual === null) problems.push({ name, file, detail: `${file} is missing or cannot be read`, remedy: AGAIN });
    else if (actual !== expected) problems.push({ name, file, detail: `${file} is not the file the install wrote`, remedy: AGAIN });
  };
  judge("node", record.node.path, record.node.sha256);
  judge("aify-commands.paths", p.join(record.commandsDir, "aify-commands.paths"), record.paths.sha256);
  for (const [name, command] of Object.entries(record.commands)) {
    for (const [base, expected] of Object.entries(command.files)) judge(name, p.join(record.commandsDir, base), expected);
    if (!io.existsSync(command.script)) problems.push({ name, file: command.script, detail: `its script ${command.script} is missing`, remedy: AGAIN });
  }
  return problems;
}

/** What would start instead of a recorded command: another file PATH finds first, or one beside it with the same name. */
function shadowProblems(record, { env, platform, io }) {
  const p = pathsOf(platform);
  const dir = record.commandsDir;
  const packages = [...new Set(Object.values(record.commands).map((command) => command.package))].sort();
  // Where npm keeps a global package beside its command: in the same folder on Windows, under ../lib elsewhere.
  const byNpm = (folder, name) => [["node_modules"], ["..", "lib", "node_modules"]].some((parts) => io.existsSync(p.join(folder, ...parts, name)));
  return Object.entries(record.commands).flatMap(([name, { files, package: owner }]) => {
    const { found } = resolveOnPath(name, { env, platform, io });
    if (!found) return [{ name, file: null, detail: "PATH does not find it", remedy: `add ${dir} to PATH` }];
    if (!sameFolder(p.dirname(found), dir, { platform, io })) {
      return [{ name, file: found, detail: `PATH finds ${found}, which is not the stack's own command`,
        remedy: byNpm(p.dirname(found), owner) ? `npm uninstall -g ${packages.join(" ")}` : `put ${dir} first on PATH` }];
    }
    // Windows chooses between files of one name by their extension, and PowerShell prefers a .ps1.
    const others = new Set(suffixes(platform, env).map((end) => (name + end).toLowerCase()).filter((base) => !Object.hasOwn(files, base)));
    return [...others].map((base) => p.join(dir, base)).filter((file) => io.existsSync(file))
      .map((file) => ({ name, file, detail: `${file} may start instead of the stack's own command`, remedy: `${AGAIN} --take-over-commands` }));
  });
}

/** Every reason a recorded stack command would not start as installed. Empty means none was found. */
export function stackProblems(record, { env = process.env, platform = process.platform, io = fs } = {}) {
  return [...fileProblems(record, { platform, io }), ...shadowProblems(record, { env, platform, io })];
}
