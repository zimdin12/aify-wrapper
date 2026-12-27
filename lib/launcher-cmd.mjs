// cmd.exe reads the rest of a batch file when its child returns. Never replace a running launcher's command.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptBash } from "aify-env/interpreter";
import { launcherNames } from "./launcher-names.mjs";
import { isMainModule } from "./main-module.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// Keep the original Comms format. cmd reads the file in its console code page, but expands %~dp0 as Unicode.
function command(bash, name) {
  return ["@echo off", "setlocal", `for %%I in ("${bash}") do set "AIFY_BASH_DIR=%%~dpI"`,
    'set "PATH=%AIFY_BASH_DIR%;%AIFY_BASH_DIR%..\\usr\\bin;%AIFY_BASH_DIR%..\\..\\bin;%PATH%"',
    `"${bash}" "%~dp0${name}" %*`, 'set "AIFY_EXIT=%ERRORLEVEL%"', "endlocal & exit /b %AIFY_EXIT%", ""].join("\r\n");
}

function owned(bytes, name, bash) {
  if (bytes === command(bash, name)) return true;
  // Earlier Git Bash installs found usr/bin/bash.exe instead of bin/bash.exe in the same Git installation.
  const previous = /\r\nfor %%I in \("([^"\r\n]+)"\)/.exec(bytes)?.[1];
  if (!previous || bytes !== command(previous, name)) return false;
  const git = path.dirname(path.dirname(bash));
  return [bash, path.join(git, "usr", "bin", "bash.exe")].some(file =>
    file.toLowerCase() === previous.toLowerCase() && fs.existsSync(file));
}

/** The installer's preflight and write, the re-render, and removal by the installer that owns the launcher. */
export function launcherCmd(action, target, env = process.env) {
  if (process.platform !== "win32") return;
  const name = path.basename(target), file = `${target}.cmd`;
  if (!path.isAbsolute(target) || !launcherNames(ROOT).includes(name) || !/^[a-z0-9-]+$/.test(name)) {
    throw new Error(`not a launcher path: ${target}`);
  }
  if (!["check", "install", "remove"].includes(action)) throw new Error(`unknown launcher command action: ${action}`);
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!existing && action === "remove") return;
  const bash = scriptBash(env);
  if (!bash || !path.isAbsolute(bash) || /[^\x20-\x7e]|["%!]/.test(bash)) {
    throw new Error(`cannot write ${file}: install Git for Windows in an ASCII path without % or !`);
  }
  if (existing) {
    if (!existing.isFile() || !owned(fs.readFileSync(file, "utf8"), name, bash)) {
      throw new Error(`${file} is not ours. Move it aside before trying again.`);
    }
    if (action === "remove") fs.unlinkSync(file);
  } else if (action === "install") {
    if (!fs.lstatSync(target).isFile()) throw new Error(`not a regular launcher: ${target}`);
    fs.writeFileSync(file, command(bash, name), { flag: "wx" });
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const [action, ...targets] = process.argv.slice(2);
    if (!targets.length) throw new Error("expected check, install or remove and a launcher path");
    for (const target of targets) launcherCmd(action, target);
  } catch (error) {
    console.error(`launcher-cmd: ${error.message}`);
    process.exitCode = 78;
  }
}
