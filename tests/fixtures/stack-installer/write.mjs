// The stand-in installer. Both packages are linked: aify-wrapper is this checkout, aify-env is the program beside this file
// or the one --aify-env names. STAND_IN_FAULT=<name> makes one known mistake, so the test of the test can see it caught.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { cp } from "node:fs/promises"; // Node 22's cpSync ends the process on Windows under a folder name with non-English letters
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stackRoot } from "../../../lib/stack-install.mjs";
import { npmCliBeside } from "../../../lib/npm-cli.mjs";

const WINDOWS = process.platform === "win32";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER = path.resolve(HERE, "..", "..", "..");
const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fault = process.env.STAND_IN_FAULT;
const home = os.homedir();
const root = stackRoot({ home });
const commands = path.join(home, ".local", "bin");
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const relative = (file) => path.relative(commands, file).split(path.sep).join("/");
const replace = (file, text) => { fs.writeFileSync(`${file}.new`, text); fs.renameSync(`${file}.new`, file); };

const CMD = `@echo off
setlocal DisableDelayedExpansion
if not exist "%~dp0aify-commands.paths" goto :missing
for /f "usebackq tokens=1,* delims==" %%a in ("%~dp0aify-commands.paths") do (
  if "%%a"=="%PROGRAM%" set "_p=%%b"
  if "%%a"=="%~n0" set "_s=%%b"
)
if not defined _p goto :missing
if not defined _s goto :missing
if not "%_p:~1,1%"==":" set "_p=%~dp0%_p%"
if not "%_s:~1,1%"==":" set "_s=%~dp0%_s%"
endlocal & "%_p%" "%_s%" %*
exit /b %ERRORLEVEL%
:missing
echo %~n0: its aify-commands.paths names no program for it. Run the install again. 1>&2
exit /b 78
`;
const SH = `#!/bin/sh
self=$0
while [ -h "$self" ]; do
  to=$(readlink "$self"); case $to in /* | ?:*) self=$to ;; *) self=LINKFOLDER$to ;; esac
done
dir=$(cd "$(dirname "$self")" && pwd -P); name=$(basename "$self"); program= script=
# Git Bash: a mount such as /tmp is not under its real parent there, so ".." needs the Windows spelling of the folder.
command -v cygpath >/dev/null 2>&1 && dir=$(cygpath -m "$dir")
while IFS='=' read -r key value; do
  value=$(printf %s "$value" | tr -d '\\r')
  case $value in /* | ?:*) ;; *) value=$dir/$value ;; esac
  [ "$key" = PROGRAM ] && program=$value; [ "$key" = "$name" ] && script=$value
done 2>/dev/null < "$dir/aify-commands.paths"
[ -n "$program" ] && [ -n "$script" ] || { echo "$name: its aify-commands.paths names no program for it. Run the install again." >&2; exit 78; }
exec "$program" "$script" "$@"
`;

const wrapperBin = JSON.parse(fs.readFileSync(path.join(WRAPPER, "package.json"), "utf8")).bin;
const programs = { "aify-env": ["aify-env", path.resolve(value("--aify-env") ?? path.join(HERE, "aify-env.mjs"))],
  ...Object.fromEntries(Object.entries(wrapperBin).map(([name, file]) => [name, ["aify-wrapper", path.join(WRAPPER, file)]])) };
const typeOf = (script) => (script.endsWith(".sh") ? "bash" : "node");
const filesOf = (name) => (WINDOWS ? [name, `${name}.cmd`] : [name]);

function text(name, script) {
  const program = typeOf(script);
  if (fault === "node-from-path" && program === "node") return name.endsWith(".cmd") ? `@node "${script}" %*\r\n` : `#!/bin/sh\nexec node "${script.split(path.sep).join("/")}" "$@"\n`;
  return name.endsWith(".cmd") ? CMD.replaceAll("%PROGRAM%", program).replaceAll("\n", "\r\n") : SH.replaceAll("PROGRAM", program).replace("LINKFOLDER", fault === "link-from-here" ? "" : '$(dirname "$self")/');
}

/** The file names Windows may start for one command, ours included. */
const sameName = (name) => (WINDOWS ? ["", ".cmd", ".ps1", ".exe", ".bat", ".com"].map((end) => name + end) : [name]);
fs.mkdirSync(commands, { recursive: true });
const foreign = Object.entries(programs).flatMap(([name, [, script]]) => sameName(name).map((base) => path.join(commands, base))
  .filter((file) => fs.existsSync(file) && !(filesOf(name).includes(path.basename(file)) && fs.readFileSync(file, "utf8") === text(path.basename(file), script))));
if (foreign.length && !args.includes("--take-over-commands") && fault !== "overwrites") {
  process.stderr.write(`these files are not from this install:\n${foreign.map((file) => `  ${file}\n`).join("")}Run it again with --take-over-commands to move them to a backup folder.\n`);
  process.exit(78);
}

// The Node that runs this, with its npm, under its own version.
// The test's two versions may be one Node twice, so the folder also carries the label of the version folder it came from.
const label = path.basename(WINDOWS ? path.dirname(fs.realpathSync.native(process.execPath)) : path.resolve(fs.realpathSync.native(process.execPath), "..", ".."));
const node = path.join(root, "node", `${process.versions.node}-${label}`, WINDOWS ? "node.exe" : "bin/node");
const recorded = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, "stack.json"), "utf8")).node; } catch { return null; } })();
const use = fault === "keeps-node" && recorded ? recorded.path : node;
if (!fs.existsSync(use)) {
  const npm = path.resolve(npmCliBeside(process.execPath), "..", "..");
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.copyFileSync(process.execPath, node);
  await cp(npm, WINDOWS ? path.join(path.dirname(node), "node_modules", "npm") : path.join(path.dirname(node), "..", "lib", "node_modules", "npm"), { recursive: true });
}
// Git's bin/bash.exe puts Git's programs on PATH itself. The first bash on PATH in Git Bash is usr/bin/bash.exe, which does not.
const gitUsrBin = WINDOWS && process.env.PATH.split(";").find((dir) => fs.existsSync(path.join(dir, "bash.exe")) && dir.toLowerCase().includes("usr"));
const bash = !WINDOWS ? "/bin/bash" : fault === "bash-from-path" ? path.join(gitUsrBin, "bash.exe") : path.resolve(gitUsrBin, "..", "..", "bin", "bash.exe");
const local = (file) => (WINDOWS && path.parse(file).root.toLowerCase() !== path.parse(commands).root.toLowerCase() ? file.split(path.sep).join("/") : relative(file));
const pathsFile = path.join(commands, "aify-commands.paths");
replace(pathsFile, `node=${local(use)}\nbash=${local(bash)}\n${Object.entries(programs).map(([name, [, script]]) => `${name}=${local(script)}\n`).join("")}`);

if (foreign.length && fault !== "overwrites") {
  const backup = path.join(root, "backup", new Date().toISOString().replace(/[:.]/g, ""));
  fs.mkdirSync(backup, { recursive: true });
  for (const file of foreign) { fs.copyFileSync(file, path.join(backup, path.basename(file))); fs.rmSync(file); }
  process.stdout.write(`moved ${foreign.length} files to the backup folder ${backup}\n`);
}
for (const [name, [, script]] of Object.entries(programs)) {
  for (const base of filesOf(name)) {
    const file = path.join(commands, base);
    if (fault === "rewrites-cmd" && base.endsWith(".cmd")) fs.writeFileSync(file, `${"@rem moved\r\n".repeat(recorded ? 40 : 0)}${text(base, script)}`);
    else if (!fs.existsSync(file) || fault === "overwrites") fs.writeFileSync(file, text(base, script), { mode: 0o755 });
  }
}
replace(path.join(root, "stack.json"), JSON.stringify({
  version: 1, node: { version: path.basename(WINDOWS ? path.dirname(use) : path.resolve(use, "..", "..")), path: use, sha256: sha(use) }, npmPrefix: null, commandsDir: commands,
  paths: { sha256: sha(pathsFile) },
  commands: Object.fromEntries(Object.entries(programs).map(([name, [pkg, script]]) => [name, { package: pkg, type: typeOf(script), script,
    files: Object.fromEntries(filesOf(name).map((base) => [base, sha(path.join(commands, base))])) }])),
}, null, 2));

const first = process.env.PATH.split(path.delimiter).some((dir) => { try { return fs.realpathSync.native(dir) === fs.realpathSync.native(commands); } catch { return false; } });
if (!first && fault !== "silent-off-path") {
  process.stderr.write(`command folder on PATH: failed. Add ${commands} to PATH.\n`);
  process.exitCode = fault === "plain-error-off-path" ? 78 : 79;
}
