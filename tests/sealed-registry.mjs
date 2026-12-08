// Test-owned registry data and argv. Neither the fixture nor the installer may read the host's registry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registryPairs } from "../lib/launcher-rerender.mjs";

export const FIXTURE_SERVICE = "aify-comms";
const ENDPOINT = "http://127.0.0.2:1";
const forward = file => file.replaceAll("\\", "/");
const empty = () => ({ version: 1, services: {} });

export function emptyRegistry() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aify-registry-")), "services.json");
  fs.writeFileSync(file, JSON.stringify(empty()));
  return forward(file);
}

/** Complete the test's owned entry. Preserve explicit declarations and any installed neighbour. */
export function declareFixtureOwner(registry, bridge, { service = FIXTURE_SERVICE, channel = true } = {}) {
  const input = structuredClone(registry ?? empty());
  if (input?.version !== 1 || !input.services || typeof input.services !== "object") return input;
  const owner = input.services[service] ??= { endpoint: ENDPOINT };
  if (!owner || typeof owner !== "object") return input;
  if (service === FIXTURE_SERVICE) owner.endpointOverrideEnv ??= { default: ["AIFY_COMMS_URL"], hermes: ["AIFY_SERVER_URL", "AIFY_COMMS_URL"] };
  if (channel && !Object.hasOwn(owner, "channel")) {
    const script = path.resolve(bridge, "claude-channel.js");
    const server = `${service}-channel`;
    owner.channel = { server, plugin: "aify-channel@aify-local" };
    owner.endpointEnv ??= ["AIFY_SERVER_URL", "CLAUDE_MCP_SERVER_URL"];
    owner.mcp = [...(owner.mcp ?? []).filter(row => row.name !== server), { name: server, command: "node", args: [script] }];
  }
  return input;
}

export function seedFixtureProvider(bridge) {
  const script = path.join(bridge, "claude-channel.js");
  if (!fs.existsSync(script)) {
    fs.mkdirSync(bridge, { recursive: true });
    fs.writeFileSync(script, "export const CHANNEL_PRODUCER_GATE = 1;\n");
  }
}

/** An owned fixture. Pass the real fixture bridge when the test actually runs Claude. */
export function ownedRegistry(bridge, service = FIXTURE_SERVICE) {
  const file = emptyRegistry();
  if (bridge) seedFixtureProvider(bridge);
  fs.writeFileSync(file, JSON.stringify(declareFixtureOwner(undefined, bridge ?? path.dirname(file), { service })));
  return file;
}

export function ownedArgs({ bridge, service = FIXTURE_SERVICE, registry = ownedRegistry(bridge, service) } = {}) {
  return ["--service", service, "--registry", registry];
}

/** For copy-alone renderer tests. The production planner encodes the declaration. */
export function declaredChannelPair(bridge, service = FIXTURE_SERVICE) {
  const fixture = declareFixtureOwner(undefined, bridge, { service });
  const resolved = registryPairs(JSON.stringify(fixture), "claude-aify.sh.in", {}, service);
  if (!resolved.pairs) throw new Error(resolved.problem);
  return resolved.pairs.find(pair => pair.startsWith("CLAUDE_CHANNEL_PLAN_B64="));
}
