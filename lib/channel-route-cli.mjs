// Resolve one rendered declaration. A bad plan never falls back to another channel.
import path from "node:path";

import { channelDeclaration } from "./channel-declaration.mjs";
import { USER_SCOPE_ENTRY, entryScript, routeHere } from "./channel-route.mjs";
import { isMainModule } from "./main-module.mjs";

/** Arguments that bring their own MCP servers, plugins or channels. */
export function namesItsOwnChannels(args) {
  return args.some((a) => /^--(mcp-config|strict-mcp-config|channels|dangerously-load-development-channels|plugin-dir)(=|$)/.test(a));
}

function declaredLaunch(args, env) {
  const plan = JSON.parse(Buffer.from(env.AIFY_CHANNEL_DECLARED_PLAN, "base64").toString("utf8"));
  if (plan?.state === "refused") return { route: "none", reason: plan.problem };
  const { channel } = channelDeclaration(plan?.channel, [{ name: plan?.channel?.server }], "rendered channel");
  if (plan?.state !== "declared" || !channel || !/^[A-Za-z0-9._-]+$/.test(plan.service ?? "")
      || (env.AIFY_CHANNEL_SERVICE && env.AIFY_CHANNEL_SERVICE !== plan.service)
      || typeof plan.devScript !== "string" || !path.isAbsolute(plan.devScript)
      || path.basename(plan.devScript) !== USER_SCOPE_ENTRY || typeof plan.devCommand !== "string"
      || (!path.isAbsolute(plan.devCommand) && !/^node(?:\.exe)?$/i.test(plan.devCommand))
      || entryScript({ command: plan.devCommand, args: [plan.devScript] }) !== plan.devScript || !Array.isArray(plan.endpointEnv)
      || !Array.isArray(plan.otherPlugins) || !plan.otherPlugins.every((id) => typeof id === "string" && id !== channel.plugin)
      || !plan.endpointEnv.every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    return { route: "none", reason: "the rendered channel plan is invalid" };
  }
  if (namesItsOwnChannels(args)) return { route: "none", reason: "the arguments name MCP servers, plugins or channels independently of the declaration" };

  const alias = (plan.endpointOverrideEnv?.default ?? []).find((name) => env[name]);
  const endpoint = env.AIFY_CHANNEL_SERVICE ? env.AIFY_CHANNEL_RESOLVED_BASE : alias ? env[alias] : plan.endpoint;
  let validBase = false;
  try {
    const url = new URL(endpoint);
    validBase = /^https?:\/\//i.test(endpoint) && !/[?#\\\x00-\x20\x7f]/.test(endpoint) && !url.username && !url.password;
  } catch { /* No fallback from a selected but unusable base. */ }
  if (!validBase) return { route: "none", reason: "the declared channel endpoint is not a usable HTTP base" };

  const strict = env.AIFY_CLAUDE_STRICT_MCP === "1";
  const input = env.AIFY_CHANNEL_SESSION_MCP;
  const tools = input && !strict ? JSON.parse(Buffer.from(input, "base64").toString("utf8")).mcpServers : {};
  if (!tools || typeof tools !== "object" || Array.isArray(tools) || Object.hasOwn(tools, channel.server)) {
    return { route: "none", reason: "the tools configuration collides with the declared channel" };
  }
  const endpointEnv = Object.fromEntries(plan.endpointEnv.map((name) => [name, endpoint]));
  const dev = { command: plan.devCommand, args: [plan.devScript], env: endpointEnv };
  const sessionConfigText = JSON.stringify({ mcpServers: { ...tools, [channel.server]: dev } });
  const route = routeHere({ channel, bridgeDir: path.dirname(plan.devScript), devScript: plan.devScript,
    otherPlugins: plan.otherPlugins, sessionConfigText, strict });
  if (route.route === "none") return route;
  return { ...route, target: route.route === "plugin" ? `plugin:${channel.plugin}` : `server:${channel.server}`,
    service: plan.service, endpoint,
    stdioB64: route.route === "dev" && !strict ? Buffer.from(sessionConfigText).toString("base64") : "",
    strictRow: strict ? `${JSON.stringify(channel.server)}: ${JSON.stringify(dev)}` : "", endpointEnv: JSON.stringify(endpointEnv) };
}

if (isMainModule(import.meta.url)) {
  let decision;
  try { decision = declaredLaunch(process.argv.slice(2), process.env); }
  catch { decision = { route: "none", reason: "the declared channel plan could not be resolved" }; }
  const lines = [decision.route, String(decision.reason ?? "").replace(/\s+/g, " "),
    decision.target, decision.service, decision.endpoint, decision.stdioB64, decision.strictRow, decision.endpointEnv];
  process.stdout.write(`${lines.join("\n")}\n`);
}
