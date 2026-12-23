#!/usr/bin/env node
// hermes-aify resumes the session that `resolve-session` names, and starts fresh when it names none (#65).
//
// The launcher also read the agent's saved session id itself, before it asked. When resolve-session had found that id
// gone from the gateway and cleared it, the launcher still resumed it. On Windows that read never worked (Node refuses
// to import a drive path), so there the first test passes on the old launcher too; it fails on Linux.
//
// EXECUTED: the rendered launcher on its agent path, to a stub gateway step, a stub bridge and a stub TUI.

import assert from "node:assert/strict";
import { test } from "node:test";

import { launch } from "./launch-to-a-stub-runtime.mjs";

const SAVED = "20260101_000000_saved0", NAMED = "20260202_000000_named0";

/** What the TUI is started with when the agent's saved id is SAVED and resolve-session prints `answer`. */
const WHY = "starts a new conversation: a reason only the bridge knows";
function resumed(answer, args = []) {
  const { run, args: tui } = launch("hermes", ["--aify-agent", `resume-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, ...args], {
    bridgeFiles: {
      "hermes-endpoint.js": `export const readSessionIdMarker = () => ${JSON.stringify(SAVED)};\n`,
      "hermes-managed-host.js": `const [verb, , flag, id] = process.argv.slice(2);\nif (verb === "resolve-session") console.error(${JSON.stringify(WHY)}), console.log(flag === "--explicit" ? id : ${JSON.stringify(answer)});\n`,
    },
    files: { "wrapper/bin/aify-hermes-gateway.mjs": `console.log('{"port":9999,"token":"t","wsUrl":"ws://127.0.0.2:9999/api/ws?token=t"}');\n` },
  });
  assert.ok(tui.includes("--tui"), `control: the TUI was not started: ${run.stderr}`);
  assert.ok(run.stderr.includes(WHY), "what resolve-session says on stderr is hidden from the operator");
  return tui.includes("--resume") ? tui[tui.indexOf("--resume") + 1] : null;
}

test("an empty answer starts fresh, also when the agent has a saved id", () => {
  assert.equal(resumed(""), null);
});

test("the session it names is resumed, not the saved one", () => {
  assert.equal(resumed(NAMED), NAMED);
});

test("the operator's own --resume wins over what it would name", () => {
  assert.equal(resumed(NAMED, ["--resume", "20260303_000000_asked0"]), "20260303_000000_asked0");
});
