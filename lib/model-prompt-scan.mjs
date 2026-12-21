// The turn-start hook's look for a saved /model pick that no PostModelSwitch announced (saving the model already active).
//
// IN A WORKER THREAD, NOT IN THE HOOK'S OWN. The scan reads files and waits for a lock synchronously, so in the hook's
// thread a slow one would hold back the brief. Once the brief is ready the hook waits MODEL_SCAN_GRACE_MS at most, and a
// scan cut short then has consumed nothing (ModelSelectionReporter.prompt). It starts no process.
//
// A THREAD ENDED INSIDE ITS LOCK RELEASES NOTHING ITSELF, and a lock left with this pid would hold every later hook off
// once Windows gave the pid to another process. So the hook ends the thread first and then removes what is its own.
import fs from "node:fs";
import { Worker } from "node:worker_threads";

// Measured on Windows: a scan takes under 100 ms beside a hook of about 125 ms, so one that has a brief's time rarely needs this.
export const MODEL_SCAN_GRACE_MS = 150;
export const NO_MODEL_SCAN = Object.freeze({ line: Promise.resolve(""), release() {}, async stop() {} });

/** Remove a lock that names this process, and this process's temporary file. Another process's lock is left alone. */
function removeOwn({ lock, temp }) {
  try { if (JSON.parse(fs.readFileSync(lock, "utf8")).pid === process.pid) fs.rmSync(lock, { force: true }); } catch { /* None, or not ours. */ }
  try { fs.rmSync(temp, { force: true }); } catch { /* The next write of that name replaces it. */ }
}

/**
 * `line`: the operator's line, or "" when there is none, this is not such a prompt, or the scan failed; never rejects.
 * `stop()`: end the thread, then `release()`. `release()`: remove what it left, for an exit that cannot wait.
 */
export function modelPromptScan(input, { env = process.env, worker = new URL("./model-prompt-scan-worker.mjs", import.meta.url) } = {}) {
  if (input?.hook_event_name !== "UserPromptSubmit" || !env.AIFY_LIFETIME || env.AIFY_MODEL_SELECTION !== env.AIFY_LIFETIME) return NO_MODEL_SCAN;
  const { hook_event_name, session_id, transcript_path } = input;
  let thread = null, leftovers = null;
  const line = new Promise((resolve) => {
    try {
      thread = new Worker(worker, { workerData: { hook_event_name, session_id, transcript_path } });
      // First what it could leave behind, before it takes a lock; then its line.
      thread.on("message", (message) => { if (message?.lock) leftovers = message; else resolve(typeof message === "string" ? message : ""); });
      thread.once("error", () => resolve(""));
      thread.once("exit", () => resolve(""));
    } catch { resolve(""); }
  });
  const release = () => { if (leftovers) removeOwn(leftovers); };
  return { line, release, stop: async () => { try { await thread?.terminate(); } catch { /* It has ended. */ } release(); } };
}
