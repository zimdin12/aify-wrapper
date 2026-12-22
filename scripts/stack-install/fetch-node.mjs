// An official Node for the throwaway nvm, from nodejs.org, kept in the runner's own folder and checked against the
// SHA-256 that nodejs.org publishes for it. This computer's nvm and PATH are not involved.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { sha256Bytes } from "../../lib/template-source.mjs";

const WINDOWS = process.platform === "win32";

async function download(url, fetchImpl) {
  const answer = await fetchImpl(url);
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}`);
  return Buffer.from(await answer.arrayBuffer());
}

/** The folder holding Node `version`, downloaded into `into` unless it is there already. */
export async function fetchNode(version, into, { fetchImpl = fetch, unpack = unpackArchive } = {}) {
  const name = `node-v${version}-${WINDOWS ? "win" : process.platform}-${process.arch}`;
  const folder = path.join(into, name);
  if (fs.existsSync(folder)) return folder;
  const archive = `${name}.${WINDOWS ? "zip" : "tar.gz"}`;
  const base = `https://nodejs.org/dist/v${version}`;
  const published = (await download(`${base}/SHASUMS256.txt`, fetchImpl)).toString("utf8").split("\n").find((line) => line.endsWith(`  ${archive}`))?.split(" ")[0];
  if (!published) throw new Error(`nodejs.org publishes no checksum for ${archive}`);
  const bytes = await download(`${base}/${archive}`, fetchImpl);
  if (sha256Bytes(bytes) !== published) throw new Error(`${archive} does not have its published SHA-256`);
  // Unpacked beside its place and renamed, so an interrupted run never leaves half a Node under the final name.
  fs.mkdirSync(into, { recursive: true });
  const partial = fs.mkdtempSync(path.join(into, "partial-"));
  try {
    fs.writeFileSync(path.join(partial, archive), bytes);
    unpack(path.join(partial, archive), partial);
    fs.renameSync(path.join(partial, name), folder);
  } finally {
    fs.rmSync(partial, { recursive: true, force: true });
  }
  return folder;
}

function unpackArchive(archive, into) {
  const tar = WINDOWS ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar"; // Windows' own tar reads zip; Git's does not
  const ran = spawnSync(tar, ["-xf", path.basename(archive)], { cwd: into, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`cannot unpack ${archive}: ${ran.stderr || ran.error?.message}`);
}
