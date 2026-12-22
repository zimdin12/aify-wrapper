// Loaded into every Node process of the runner (NODE_OPTIONS --import). It writes down which Node ran which script, and
// it ends a bare `aify-env` before any of its code runs: started without a subcommand, aify-env takes over the
// environment that is running on this computer and ends its agents. A command that loses its arguments would do that.

import fs from "node:fs";
import path from "node:path";

const script = process.argv[1] ?? "";
if (/^aify-env(\.mjs)?$/.test(path.basename(script)) && !["--version", "doctor", "install"].includes(process.argv[2])) {
  fs.writeSync(2, "guard: aify-env was called without a safe argument, and is not started\n");
  process.exit(99);
}

const log = process.env.AIFY_STACK_PROBE_LOG;
if (log && script) fs.appendFileSync(log, `${JSON.stringify({ exec: process.execPath, version: process.version, script })}\n`);

// While this file exists, the process stays: that is how a command is kept running across an update.
const hold = process.env.AIFY_STACK_PROBE_HOLD;
if (hold && fs.existsSync(hold)) {
  fs.writeFileSync(`${hold}.reached`, "");
  for (const end = Date.now() + 300_000; fs.existsSync(hold) && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
