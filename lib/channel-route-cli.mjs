// claude-aify asks this which channel route to take, passing the arguments it will hand Claude. It prints the route
// (`plugin`, `dev` or `none`) on the first line and the reason on the second, and exits 0. The environment carries
// AIFY_CHANNEL_SERVICE (the service the launcher serves), AIFY_BRIDGE_DIR (its bridge) and AIFY_CHANNEL_SESSION_MCP (the
// --mcp-config it adds, base64, or empty). Any failure here prints `dev`: today's route, which needs none of this.
import fs from "node:fs";
import path from "node:path";

import { channelDeclaration } from "./channel-declaration.mjs";
import { CHANNEL_SERVER, USER_SCOPE_ENTRY, configuredChannels, devProvider, entryScript, routeHere } from "./channel-route.mjs";
import { isMainModule } from "./main-module.mjs";

/** Arguments that bring MCP servers, plugins or channels this check cannot read: the plugin route is declined. */
export function namesItsOwnChannels(args) {
  return args.some((a) => /^--(mcp-config|strict-mcp-config|channels|dangerously-load-development-channels|plugin-dir)(=|$)/.test(a));
}

/** The values given to --mcp-config: `--mcp-config=v`, or every word after `--mcp-config` up to the next option. */
export function mcpConfigValues(args) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith("--mcp-config=")) { values.push(args[i].slice("--mcp-config=".length)); continue; }
    if (args[i] !== "--mcp-config") continue;
    while (i + 1 < args.length && !args[i + 1].startsWith("-")) values.push(args[(i += 1)]);
  }
  return values;
}

/**
 * With the caller's own --strict-mcp-config, the session gets only the --mcp-config servers: the caller's and the one
 * the launcher adds. When every one of them can be read, the development route needs a usable aify-comms-channel among
 * them, or the session would start deaf. When any cannot be read, what they name is unknown and the default stands.
 */
export function strictDevProvider({ args, sessionConfigText, readFile }) {
  const configs = [];
  for (const value of mcpConfigValues(args)) {
    let text = value.trimStart().startsWith("{") ? value : null;
    if (text === null) {
      try { text = readFile(value); } catch { return { known: false }; }
    }
    configs.push({ scope: "--mcp-config", text, servers: (p) => p.mcpServers });
  }
  if (sessionConfigText) configs.push({ scope: "session", text: sessionConfigText, servers: (p) => p.mcpServers });
  const configured = configuredChannels(configs);
  if (!configured.ok) return { known: false };
  const read = (file) => { try { return readFile(file); } catch (error) { return error?.code === "ENOENT" ? null : { unreadable: String(error) }; } };
  return { known: true, ...devProvider(configured.found, read) };
}

/** The decision for one launch, before the machine is read. */
export function routeFor({ service, args, sessionConfig, here, readFile = (file) => fs.readFileSync(file, "utf8") }) {
  if (`${service}-channel` !== CHANNEL_SERVER) return { route: "dev", reason: "" };
  const sessionConfigText = sessionConfig ? Buffer.from(sessionConfig, "base64").toString("utf8") : null;
  if (namesItsOwnChannels(args)) {
    if (args.includes("--strict-mcp-config")) {
      const strict = strictDevProvider({ args, sessionConfigText, readFile });
      if (strict.known && !strict.usable) return { route: "none", reason: `--strict-mcp-config leaves ${strict.reason}` };
    }
    return { route: "dev", reason: "the arguments name MCP servers, plugins or channels themselves" };
  }
  return here({ sessionConfigText });
}

function declaredLaunch(args, env) {
  const plan = JSON.parse(Buffer.from(env.AIFY_CHANNEL_DECLARED_PLAN, "base64").toString("utf8"));
  if (plan?.state === "refused") return { route: "none", reason: plan.problem };
  const { channel } = channelDeclaration(plan?.channel, [{ name: plan?.channel?.server }], "rendered channel");
  if (plan?.state !== "declared" || !channel || !/^[A-Za-z0-9._-]+$/.test(plan.service ?? "")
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
  const dev = { command: plan.devCommand, args: [plan.devScript], env: Object.fromEntries(plan.endpointEnv.map((name) => [name, endpoint])) };
  const sessionConfigText = JSON.stringify({ mcpServers: { ...tools, [channel.server]: dev } });
  const route = routeHere({ channel, bridgeDir: path.dirname(plan.devScript), devScript: plan.devScript,
    otherPlugins: plan.otherPlugins, sessionConfigText, strict });
  if (route.route === "none") return route;
  return { ...route, target: route.route === "plugin" ? `plugin:${channel.plugin}` : `server:${channel.server}`,
    service: plan.service, endpoint,
    stdioB64: route.route === "dev" && !strict ? Buffer.from(sessionConfigText).toString("base64") : "",
    strictRow: strict ? `${JSON.stringify(channel.server)}: ${JSON.stringify(dev)}` : "" };
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2), env = process.env;
  const declared = Boolean(env.AIFY_CHANNEL_DECLARED_PLAN);
  let decision;
  try {
    decision = declared ? declaredLaunch(args, env) : routeFor({ service: env.AIFY_CHANNEL_SERVICE, args,
      sessionConfig: env.AIFY_CHANNEL_SESSION_MCP || "", here: routeHere });
  } catch (error) {
    decision = declared ? { route: "none", reason: "the declared channel plan could not be resolved" }
      : { route: "dev", reason: `route check failed: ${error.message}` };
  }
  const lines = [decision.route, String(decision.reason ?? "").replace(/\s+/g, " ")];
  if (declared) lines.push(decision.target, decision.service, decision.endpoint, decision.stdioB64, decision.strictRow);
  process.stdout.write(`${lines.join("\n")}\n`);
}
