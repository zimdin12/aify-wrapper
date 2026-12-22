// A launcher that runs a package folder the stack has replaced is rendered from the new one (aify-env
// docs/STACK-INSTALL-v1.md, step 6). An update puts aify-wrapper into a new `packages/<UTC time>/` and leaves the old
// folder, so a launcher that names it would go on starting the old aify-wrapper.
//
// ONLY FORWARD: the aify-wrapper that does this must be the one the stack's record names now. An older copy started by
// hand would otherwise take every launcher back to itself.
//
// ONLY A LAUNCHER NOBODY CHANGED. render.sh records the launcher's hash, and one that differs is left alone and named.
//
// THE OLD FOLDER COMES FROM THE RECORD'S LAUNCHER_OWNER_ROOT, which is native. WRAPPER_DIR is spelled as the installing
// shell spelled it: under Git Bash `/c/Users/...`, or a mount such as `/tmp/...` that Node cannot resolve.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readStackRecord, stackRoot } from "./stack-install.mjs";
import { sha256Bytes } from "./template-source.mjs";

const slashes = (file) => file.split(path.sep).join("/");
const real = (file) => { try { return fs.realpathSync.native(file); } catch { return path.resolve(file); } };
const fold = (file) => (process.platform === "win32" ? real(file).toLowerCase() : real(file));
const inside = (file, folder) => fold(file).startsWith(fold(folder) + path.sep);

export class LauncherMove {
  #packages = null; #to;

  /** `wrapperRoot` is the aify-wrapper that renders. The stack is found through `env`, as aify-env's install finds it. */
  constructor({ wrapperRoot, env = process.env, home = os.homedir() }) {
    this.#to = wrapperRoot;
    const root = stackRoot({ env, home }), read = readStackRecord(root);
    const script = read.state === "read" ? read.record.commands["aify-wrapper-connect"]?.script : undefined;
    if (script && inside(script, wrapperRoot)) this.#packages = path.join(root, "packages");
  }

  /** Whether this record's launcher runs a package folder that has been replaced. */
  applies({ ownerRoot }) {
    return Boolean(this.#packages && ownerRoot && inside(ownerRoot, this.#packages) && fold(ownerRoot) !== fold(this.#to));
  }

  /** Whether `file` still has the bytes that were rendered for `record`. */
  unchanged(record, file = record.target) {
    return Boolean(record.launcherSha) && sha256Bytes(fs.readFileSync(file)) === record.launcherSha;
  }

  /** The recorded values, with each one inside the old folder at the same place in the new one, and the new version. */
  pairs({ pairs, ownerRoot }) {
    const old = [pairs.find((pair) => pair.startsWith("WRAPPER_DIR="))?.slice("WRAPPER_DIR=".length), slashes(ownerRoot)].filter(Boolean);
    const moved = (value) => {
      const from = old.find((folder) => value === folder || value.startsWith(`${folder}/`));
      return from === undefined ? value : slashes(this.#to) + value.slice(from.length);
    };
    const version = fs.readFileSync(path.join(this.#to, "VERSION"), "utf8").trim();
    return pairs.map((pair) => {
      const at = pair.indexOf("=") + 1, name = pair.slice(0, at);
      return name + (name === "WRAPPER_VERSION=" ? version : moved(pair.slice(at)));
    });
  }
}
