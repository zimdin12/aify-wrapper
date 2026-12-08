// hermes-aify points its delivery loop at the service it was launched for, whatever the environment held.
//
// The launcher exported CLAUDE_MCP_SERVER_URL="${CLAUDE_MCP_SERVER_URL:-$AIFY_SERVER_URL}", keeping an inherited
// value, and the bridge's delivery loop reads CLAUDE_MCP_SERVER_URL before AIFY_SERVER_URL (aify-comms
// aify-http.mjs). A spawn or definition variable named CLAUDE_MCP_SERVER_URL, which neither the AIFY_ nor the
// HARNESS_ reservation covers, therefore aimed a worker's deliveries at another service (aify-comms' triage of
// the external review of 0.8.4). The launcher now exports the selected service and endpoint together.
import assert from "node:assert/strict";
import { test } from "node:test";

import { launch, NOWHERE } from "./launch-to-a-stub-runtime.mjs";

const definition = { version: 1, agent: { id: "lead", name: "Lead", role: "reviewer", harness: "hermes",
  mode: "resident", workspace: "C:/work", model: "m-1", effort: "high", instructions: "", env: {}, herdrSpace: true } };
const args = ["--aify-agent", "lead", "chat"];

for (const inherited of [undefined, "http://127.0.0.3:9"]) test(`Hermes publishes its own endpoint with ${inherited === undefined ? "no inherited value" : "an inherited legacy URL"}`, () => {
  const { run, started } = launch("hermes", args, { definitions: { lead: definition },
    env: inherited === undefined ? {} : { CLAUDE_MCP_SERVER_URL: inherited } });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  assert.equal(started.CLAUDE_MCP_SERVER_URL, inherited, "a caller's legacy variable was rewritten");
  assert.deepEqual([started.AIFY_LAUNCH_SERVICE, started.AIFY_LAUNCH_ENDPOINT, started.AIFY_LAUNCH_MCP_TRANSPORT],
    ["aify-comms", NOWHERE, "stdio"], "the legacy value must not retarget the launch tuple");
});
