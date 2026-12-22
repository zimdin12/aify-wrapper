// Look at a file now and after each change to it, until the look finds what it came for or the limit passes. It never polls.
import fs from "node:fs";
import path from "node:path";

function nearestFolder(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) if (fs.existsSync(dir) || dir === path.dirname(dir)) return dir;
}

/**
 * True once `look` returns true, false when it had not by `limitMs`. The watch is on the file's folder, or on its nearest
 * existing parent until that folder is made, and is always active before the look that follows it, so a write between the
 * two is seen by one of them. A folder that cannot be watched gets the one look. `look` runs one at a time.
 */
export async function lookUntil(file, look, { limitMs, watch = fs.watch }) {
  let watcher = null, watched = "", changed = false, over = false, wake = () => {};
  const stop = () => { over = true; wake(); };
  const arm = () => {
    const folder = nearestFolder(file);
    if (folder === watched) return;
    watcher?.close(); watcher = null; watched = folder;
    const name = folder === path.dirname(file) ? path.basename(file) : null;
    try {
      watcher = watch(folder, (_event, changedName) => { if (name && changedName && changedName !== name) return; changed = true; wake(); });
      watcher.on("error", stop);
    } catch { over = true; }
  };
  const timer = setTimeout(stop, limitMs);
  try {
    for (;;) {
      changed = false; arm();
      if (await look()) return true;
      if (!changed && !over) await new Promise((resolve) => { wake = resolve; });
      if (over) return false;
    }
  } finally { clearTimeout(timer); watcher?.close(); }
}
