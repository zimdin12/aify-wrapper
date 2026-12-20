// The aify-env serving this launch, found only through its loopback descriptor (~/.aify/env/<instance>.json).
// No service endpoint, credential or registry is involved; a descriptor that is missing or malformed means no Env.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;

/**
 * The base URL of the aify-env instance `instance`, or null. The instance name must be plain (it names a file), and
 * the descriptor must name that instance, a live-looking pid, a start time and an http://127.0.0.1:<port> URL.
 */
export function envInstanceUrl(instance, { env = process.env, home = os.homedir(), platform = process.platform, read = (file) => fs.readFileSync(file, "utf8") } = {}) {
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return null;
  try {
    const root = platform === "win32" ? env.USERPROFILE || home : env.HOME || home;
    const descriptor = JSON.parse(read(path.join(root, ".aify", "env", `${instance}.json`)));
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor) || descriptor.instance !== instance
      || !Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0
      || typeof descriptor.startedAt !== "string" || Number.isNaN(Date.parse(descriptor.startedAt))
      || typeof descriptor.url !== "string" || !LOOPBACK.test(descriptor.url)) return null;
    return new URL(descriptor.url);
  } catch { return null; }
}
