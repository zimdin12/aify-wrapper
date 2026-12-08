// Select launch data from the parsed registry. A declaration does not make a process or grant policy.
import path from "node:path";
import { entryScript, USER_SCOPE_ENTRY } from "./channel-route.mjs";

export const missingChannelProblem = (service) => `Service '${service}' has no declared Claude channel. Re-register it with the updated service installer, then re-render the launcher.`;

export function selectDeclaredChannel(registry, ownService) {
  const services = registry.services;
  const candidates = ownService
    ? (Object.hasOwn(services, ownService) && services[ownService].channel ? [[ownService, services[ownService]]] : [])
    : Object.entries(services).filter(([, service]) => service.channel);
  if (!candidates.length) return { state: ownService ? "legacy" : "none" };
  if (candidates.length !== 1) return { state: "refused", problem: "more than one service declares a channel; select one service" };
  const [[name, service]] = candidates;
  const row = service.mcp.find(({ name }) => name === service.channel.server);
  const devScript = entryScript(row);
  if (!devScript || !path.isAbsolute(devScript) || path.basename(devScript) !== USER_SCOPE_ENTRY || row.args.length !== 1
      || (!path.isAbsolute(row.command) && !/^node(?:\.exe)?$/i.test(row.command))) {
    return { state: "refused", problem: `services.${name}.channel must name one absolute Node development script` };
  }
  if (service.endpointEnv.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    return { state: "refused", problem: `services.${name}.endpointEnv must name shell variables for its channel` };
  }
  const otherPlugins = [...new Set(Object.values(services).flatMap((entry) =>
    entry.channel && entry.channel.plugin !== service.channel.plugin ? [entry.channel.plugin] : []))];
  return { state: "declared", service: name, channel: service.channel, bridgeDir: path.dirname(devScript),
    devScript, devCommand: row.command, otherPlugins, endpoint: service.endpoint, endpointEnv: service.endpointEnv,
    endpointOverrideEnv: service.endpointOverrideEnv };
}
