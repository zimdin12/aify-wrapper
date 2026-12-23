#!/usr/bin/env node
// aify-hermes-fresh-markers <bridge stdio folder> <agent-id> <active-session file>
//
// Reset starts a new lifetime: clear the agent's session and loop-ready markers so it starts a fresh conversation.
// (The gateway markers this also cleared left with comms' gateway start in 0.9.10; `gateway` stays in the list so a
// marker an older bridge wrote is still cleared.)
//
// The bridge first keeps the old session's id in a file, so that the conversation can still be found, and clears both places
// that name it. A bridge without `leaveOwnSession` keeps nothing. Neither that nor a failure stops the Reset.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [stdio, agentId, activeSessionFile] = process.argv.slice(2);
const dir = process.env.TEMP || process.env.TMP || os.tmpdir();
const oneLine = (err) => String(err?.message || err).replace(/[\r\n]+/g, " ");

const sessions = path.join(stdio || "", "hermes-active-session.mjs");
if (fs.existsSync(sessions)) {
  try {
    const { leaveOwnSession } = await import(pathToFileURL(sessions));
    const kept = leaveOwnSession?.(agentId, { activeSessionFile, tempDir: dir });
    if (kept) console.error(`[hermes-aify] the id of ${agentId}'s old session is kept in ${kept}`);
  } catch (err) { console.error(`[hermes-aify] WARN: the id of ${agentId}'s old session could not be kept: ${oneLine(err)}`); }
}
try {
  const { sanitizeAgentId } = await import(pathToFileURL(path.join(stdio, "hermes-endpoint.js")));
  const id = sanitizeAgentId(agentId);
  if (id) {
    for (const [root, kind] of [[dir, "session"], [dir, "gateway"], [os.tmpdir(), "loop-ready"]]) {
      fs.rmSync(path.join(root, `aify-hermes-${kind}-${id}`), { force: true });
    }
  }
} catch (err) {
  console.error(`[hermes-aify] WARN: could not clear ${agentId}'s markers: ${oneLine(err)}`);
}
