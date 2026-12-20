// The aify-env serving this launch, found only through its loopback descriptor (~/.aify/env/<instance>.json).
// No service endpoint, credential or registry is involved; a descriptor that is missing or malformed means no Env.
// One validation, two readers: synchronous for the model-selection report, asynchronous where a slow read must not
// hold a hook's deadline.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const INSTANCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;

/** PURE. The descriptor's file for a plain instance name, or null for a name that could climb out of the folder. */
function descriptorFile(instance, { env, home, platform }) {
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return null;
  const root = platform === "win32" ? env.USERPROFILE || home : env.HOME || home;
  return path.join(root, ".aify", "env", `${instance}.json`);
}

/**
 * PURE. The base URL a descriptor's text gives for `instance`, or null. It must name that instance, a live-looking pid,
 * a start time and an http://127.0.0.1:<port> URL.
 */
export function envInstanceUrlFrom(instance, text) {
  try {
    const descriptor = JSON.parse(text);
    if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor) || descriptor.instance !== instance
      || !Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0
      || typeof descriptor.startedAt !== "string" || Number.isNaN(Date.parse(descriptor.startedAt))
      || typeof descriptor.url !== "string" || !LOOPBACK.test(descriptor.url)) return null;
    return new URL(descriptor.url);
  } catch { return null; }
}

/** The base URL of the aify-env instance `instance`, read synchronously, or null. */
export function envInstanceUrl(instance, { env = process.env, home = os.homedir(), platform = process.platform, read = (file) => fs.readFileSync(file, "utf8") } = {}) {
  const file = descriptorFile(instance, { env, home, platform });
  if (!file) return null;
  try { return envInstanceUrlFrom(instance, read(file)); } catch { return null; }
}

/** The same, read without blocking: a caller bounds it with its own deadline. */
export async function readEnvInstanceUrl(instance, { env = process.env, home = os.homedir(), platform = process.platform, readFile = fs.promises.readFile } = {}) {
  const file = descriptorFile(instance, { env, home, platform });
  if (!file) return null;
  try { return envInstanceUrlFrom(instance, await readFile(file, "utf8")); } catch { return null; }
}
