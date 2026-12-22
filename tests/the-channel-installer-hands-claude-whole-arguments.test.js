#!/usr/bin/env node
// The channel installer gives `claude` each argument whole, also a path with a space in it.
//
// On Windows `claude plugin marketplace add C:\Users\First Last\...` arrived as two arguments, and the install ended with
// "Path does not exist: C:\Users\First". EXECUTED against a stand-in: on Windows the text npm writes for a global program
// (cmd-shim), elsewhere a script. The real claude is never run.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { claudeCli } from "../lib/channel-install.mjs";

const WINDOWS = process.platform === "win32";
const SHIM = ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\claude.cjs" %*', ""].join("\r\n");

test("every argument arrives whole, whatever the folder is called, and the exit status is claude's", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "aify claude ")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = path.join(dir, "claude.cjs"), got = path.join(dir, "got.json");
  fs.writeFileSync(program, 'require("fs").writeFileSync(process.env.GOT, JSON.stringify(process.argv.slice(2))); console.log("said"); process.exit(process.argv.includes("fail") ? 3 : 0);\n');
  if (WINDOWS) {
    fs.copyFileSync(process.execPath, path.join(dir, "node.exe"));
    fs.writeFileSync(path.join(dir, "claude.cmd"), SHIM);
  }
  else fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`, { mode: 0o755 });
  const { Path, PATH, ...rest } = process.env;
  const env = { ...rest, PATH: [dir, PATH ?? Path].join(path.delimiter), GOT: got };
  for (const name of ["plain", "First Last", "ä b", "R&D team", "a (x) b", "O'Neil jr", "hey ! you!", "a ^ b", "50% off", "%no such name%"]) {
    const words = ["plugin", "marketplace", "add", path.join(dir, name, "aify-local")];
    assert.deepEqual(claudeCli(words, { env }), { ok: true, out: "said" }, name);
    assert.deepEqual(JSON.parse(fs.readFileSync(got, "utf8")), words, name);
  }
  assert.equal(claudeCli(["plugin", "fail"], { env }).ok, false);
  if (!WINDOWS) return;
  fs.rmSync(got);
  for (const name of ["%got%", "a %GOT:~0,2% b"]) {
    const refused = claudeCli(["plugin", "marketplace", "add", path.join(dir, name)], { env });
    assert.equal(refused.ok, false, name);
    assert.match(refused.out, /Windows would replace the variable named in .*%/i);
  }
  assert.equal(fs.existsSync(got), false, "claude was started with a folder Windows had changed");
});
