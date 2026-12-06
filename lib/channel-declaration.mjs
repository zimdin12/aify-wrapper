// The public channel declaration names an existing MCP row and an installed plugin. Neither is a command.
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const identifier = (value) => typeof value === "string" && value === value.trim() && IDENTIFIER.test(value);

export function channelDeclaration(value, mcp, where) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2
      || !Object.hasOwn(value, "server") || !Object.hasOwn(value, "plugin")) {
    return { problem: `${where} must contain only server and plugin` };
  }
  if (!identifier(value.server) || !mcp.some((entry) => entry?.name === value.server)) {
    return { problem: `${where}.server must name the declaring service's own MCP entry` };
  }
  const pluginId = typeof value.plugin === "string" ? value.plugin.split("@") : [];
  if (pluginId.length !== 2 || !pluginId.every(identifier)) {
    return { problem: `${where}.plugin must be one plugin@marketplace identifier` };
  }
  return { channel: { server: value.server, plugin: value.plugin } };
}

/** The runtime's stdio tools, excluding only the channel declared by this service. */
export function stdioToolsFor(service) {
  return service.mcp.filter((server) => server.name !== service.channel?.server);
}
