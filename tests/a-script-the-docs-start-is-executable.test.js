#!/usr/bin/env node
// A file our documents start as `./name` is executable in Git. `./install.sh` was not, and ended with "Permission denied"
// on a fresh Linux clone. Windows does not show it: there Git Bash runs the file either way.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });

const skip = !fs.existsSync(path.join(ROOT, ".git")) && "a copy without .git has no modes to read";

test("every file the documents start with ./ is executable in Git", { skip }, () => {
  // Not docs/evidence: what was typed on a past day, not what a reader is told to type.
  const lines = git("grep", "-hE", "\\./[A-Za-z]", "--", "*.md", ":!docs/evidence").split("\n");
  // At the start of a line or a code span, or after && : a command, not a path in a sentence.
  const started = new Set(lines.flatMap((line) => [...line.matchAll(/(?:^\s*|`|&& )\.\/([\w./-]+\.(?:sh|mjs))\b/g)].map((found) => found[1])));
  assert.ok(started.has("install.sh"), "control: the README starts ./install.sh");
  const mode = new Map(git("ls-files", "-s").split("\n").filter(Boolean).map((row) => { const [entry, file] = row.split("\t"); return [file, entry.split(" ")[0]]; }));
  assert.deepEqual([...started].filter((file) => mode.get(file) !== "100755"), [], "make it executable: git update-index --chmod=+x <file>");
});
