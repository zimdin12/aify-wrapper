// Git for Windows writes CRLF into a clone by default. aify-env's install then finds a linked checkout different from the package it tested.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RULES = fileURLToPath(new URL("../.gitattributes", import.meta.url));
const FILES = { "lib/code.mjs": "one\ntwo\n", "wrappers/launcher.sh.in": "#!/usr/bin/env bash\n", "docs/evidence/recorded.txt": "lf\ncrlf\r\nlf\n" };

test("a clone with Git for Windows' default line endings holds the committed bytes, recorded output included", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aify-clone-"))); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source"), config = path.join(root, "gitconfig");
  fs.writeFileSync(config, "[user]\nname = Fixture\nemail = fixture@invalid.example\n[core]\nautocrlf = true\nsafecrlf = false\n");
  const git = (...args) => {
    const run = spawnSync("git", args, { cwd: source, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: config } });
    assert.equal(run.status, 0, run.stderr ?? String(run.error));
  };
  for (const [file, text] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true }); fs.writeFileSync(path.join(source, file), text); }
  const changedIn = (clone) => {
    git("add", "."); git("commit", "-qm", clone); git("clone", "-q", source, path.join(root, clone));
    return Object.keys(FILES).filter((file) => fs.readFileSync(path.join(root, clone, file), "utf8") !== FILES[file]);
  };
  git("init", "-q");
  assert.deepEqual(changedIn("without-rules"), Object.keys(FILES), "control: Git changes each of these files when there is no rule");
  // Recorded again, so that the rules decide what is committed too.
  fs.copyFileSync(RULES, path.join(source, ".gitattributes")); git("rm", "-qr", "--cached", ".");
  assert.deepEqual(changedIn("with-rules"), []);
});
