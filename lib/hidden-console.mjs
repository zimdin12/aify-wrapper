// A program that outlives the command that starts it, and opens no window on Windows.
//
// `detached` and `windowsHide` do not go together there. A detached program gets no console at all, so every console
// program it starts without hiding it (python, git, a shell) opens a window of its own on the desktop. Not detached, Node
// ends it together with its starter. So a small keeper stays between the two: it is started detached, starts the program
// with a console that has no window, which everything below shares, and ends when the program does. Its own command line
// holds the program's, so whoever recognises the program by its command line recognises the keeper, and it is the parent.
import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const KEEPER = fileURLToPath(new URL("../bin/aify-hidden-console.mjs", import.meta.url));

/** PURE. What to start, detached, for `program` with `args`: the keeper on Windows, the program itself elsewhere. */
export function withHiddenConsole(program, args, { platform = process.platform } = {}) {
  return platform === "win32" ? [process.execPath, [KEEPER, program, ...args]] : [program, args];
}

/** The keeper's whole work: the program's exit code, or 127 with the reason on stderr when it cannot be started. */
export function keepInHiddenConsole(program, args, { spawn = nodeSpawn, say = (line) => process.stderr.write(line) } = {}) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: "inherit", windowsHide: true });
    child.once("error", (error) => { say(`${program} could not be started: ${error.code || error.message}\n`); resolve(127); });
    child.once("exit", (code) => resolve(code ?? 1));
  });
}
