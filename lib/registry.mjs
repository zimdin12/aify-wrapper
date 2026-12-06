// The service registry: `~/.aify/services.json`, parsed.
//
// Each service's installer writes its own entry; this package reads the file at INSTALL time and
// bakes what it finds into the launchers. Reading it at LAUNCH was rejected deliberately — hermes
// gives MCP discovery a 0.75s window and this project has already lost that fight once, which is why
// the bridge runtime is copied to a native dotfolder in the first place.
//
// Everything here is pure: text in, value out, no filesystem and no environment. The caller owns I/O.
// That is not tidiness — logic that can only be reached through a shell script can only fail in
// production, and the one predicate module extracted from this project's bridge for the same reason
// caught a real bug in its first test.
//
// GUARDS FAIL CLOSED. A registry that does not validate returns no registry at all, never a
// half-populated one. Half is how a host ends up with launchers built against one service because the
// second failed validation quietly, which is indistinguishable from a host where the second was never
// installed.

import { createHash } from "node:crypto";
import { credentialRefProblem } from "aify-env/client/credentials";
import { channelDeclaration } from "./channel-declaration.mjs";

/** The only schema version this package understands. An unknown version is refused, not guessed. */
export const REGISTRY_VERSION = 1;

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

const EMPTY = () => ({ version: REGISTRY_VERSION, services: {} });

//: Every entry field parseRegistry reads and validates. A spec may set a field only when some reader owns it
//: (lib/service-spec.mjs), so a read added to parseRegistry belongs here too; tests/fixed-fields-have-owners.test.js
//: holds this list to the reads in parseRegistry's own source.
export const READ_FIELDS = Object.freeze(["endpoint", "endpointEnv", "keyEnv", "mcp", "strictMcp", "sessionInject", "credentialRef", "agentState", "turnStart", "fileActivity", "mcpTransport", "channel", "httpEntryOwner", "endpointOverrideEnv"]);

//: How a service's launchers reach its MCP tools, when the service declares it: its own bridge as a child, or its
//: endpoint's /mcp/http. Declared, it decides the launchers rendered for that service (install and re-render alike).
export const MCP_TRANSPORTS = Object.freeze(["stdio", "http"]);

/** The transport `service` declares in `registry`, or "" when it declares none. */
export function mcpTransportFor(registry, service) {
  return registry.services[service]?.mcpTransport ?? "";
}

/**
 * Whether a service that opts into every session is reached over HTTP (session-http.mjs) rather than by the local
 * process its `mcp` entries start. Its stdio session entries are then left out, for Claude and Hermes alike; Codex
 * keeps them (session-codex.mjs).
 */
export function reachedOverHttp(service) {
  return service?.sessionInject?.mcp === true && service?.mcpTransport === "http";
}

/**
 * Parse registry text.
 *
 * Absent text — missing file, empty file, whitespace — is a VALID EMPTY registry rather than an
 * error. A host with no service installed is a legitimate state and the launchers still install on
 * it; treating absence as failure would make "no services yet" indistinguishable from "the file is
 * corrupt", which are opposite situations with opposite remedies.
 *
 * @param {string|null|undefined} text
 * @returns {{ok: boolean, registry?: object, errors: string[]}}
 */
export function parseRegistry(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") return { ok: true, registry: EMPTY(), errors: [] };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, errors: [`registry is not valid JSON: ${error.message}`] };
  }

  const errors = [];
  if (!isPlainObject(parsed)) {
    return { ok: false, errors: ["registry must be a JSON object"] };
  }
  if (parsed.version !== REGISTRY_VERSION) {
    return {
      ok: false,
      errors: [`registry version ${JSON.stringify(parsed.version)} is not supported (expected ${REGISTRY_VERSION})`],
    };
  }
  if (!isPlainObject(parsed.services)) {
    return { ok: false, errors: ["registry.services must be an object keyed by service name"] };
  }

  const services = {};
  const claimedMcpNames = new Map();
  //: Case-folded, because two references differing only in case are ONE file on Windows and on
  //: macOS's default volume. Keyed by the folded form so a pair is caught however each is spelled.
  const claimedCredentialRefs = new Map();

  for (const name of Object.keys(parsed.services).sort()) {
    const entry = parsed.services[name];
    const where = `services.${name}`;

    if (!isPlainObject(entry)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    if (!isNonEmptyString(entry.endpoint)) {
      errors.push(`${where}.endpoint must be a non-empty string`);
      continue;
    }

    const endpointEnv = normaliseEndpointEnv(entry.endpointEnv, where, errors);
    const endpointOverrideEnv = normaliseEndpointOverrides(entry.endpointOverrideEnv, `${where}.endpointOverrideEnv`, errors);
    // Same shape, same rule: absent is an empty list, and an empty list means this service declares no
    // key names rather than that it refuses keys.
    const keyEnv = normaliseEndpointEnv(entry.keyEnv, `${where}.keyEnv`, errors);
    const mcp = normaliseMcp(entry.mcp, where, errors, claimedMcpNames, name);
    const { channel, problem: channelProblem } = channelDeclaration(entry.channel, mcp, `${where}.channel`);
    if (channelProblem) {
      errors.push(channelProblem);
      continue;
    }

    const httpEntryOwner = entry.httpEntryOwner;
    if (httpEntryOwner !== undefined && (!isPlainObject(httpEntryOwner)
        || Object.entries(httpEntryOwner).some(([runtime, owner]) => runtime !== "hermes" || owner !== "service"))) {
      errors.push(`${where}.httpEntryOwner supports only hermes: "service"`);
      continue;
    }

    // Opting a service into strict mode has a cost attached, so it is a boolean or it is refused.
    // "true" and 1 are truthy to some readers and not others, and a config value whose meaning depends
    // on who parses it is worse than no value at all.
    if (entry.strictMcp !== undefined && typeof entry.strictMcp !== "boolean") {
      errors.push(`${where}.strictMcp must be true or false`);
      continue;
    }
    if (entry.mcpTransport !== undefined && !MCP_TRANSPORTS.includes(entry.mcpTransport)) {
      errors.push(`${where}.mcpTransport must be one of ${MCP_TRANSPORTS.join(", ")}`);
      continue;
    }

    const sessionInject = normaliseSessionInject(entry.sessionInject, where, errors);
    if (sessionInject === null) continue;
    // Refused as policy, at parse. The session emitters bind `endpointEnv` only and never resolve a key, so this
    // is not a leak they have; it is what keeps them that way. `mcpEntriesFor` resolves `keyEnv` to the VALUE
    // (WRAP-M1), and a session file built from it would publish the key in every launcher. A service that opts
    // in reads its key itself, from its `credentialRef` file.
    if (sessionInject.mcp && keyEnv.length) {
      errors.push(
        `${where}.sessionInject.mcp cannot be combined with keyEnv: the per-session file would carry the key's `
        + `value. Drop keyEnv and have the service read its key from its credentialRef file.`,
      );
      continue;
    }

    const credentialRef = normaliseCredentialRef(entry.credentialRef, where, errors);
    const agentState = normaliseAgentState(entry.agentState, where, errors);
    const turnStart = normaliseTurnStart(entry.turnStart, where, errors);
    const fileActivity = normaliseFileActivity(entry.fileActivity, where, errors);
    for (const reference of new Set([credentialRef, agentState?.credentialRef].filter(Boolean))) {
      // CASE-FOLD CLOSURE ACROSS THE MERGED REGISTRY. Two references differing only in case are one
      // file on a case-insensitive volume, so accepting both would have two services silently
      // sharing a credential -- and the host it was tested on might be the one where they are two.
      // Checked here because only the whole file can see the pair.
      const folded = reference.toLowerCase();
      const claimedBy = claimedCredentialRefs.get(folded);
      if (claimedCredentialRefs.has(folded) && claimedBy !== name) {
        errors.push(
          `credentialRef ${JSON.stringify(reference)} is claimed by both ${claimedBy} and `
          + `${name}; two services cannot share one credential file`,
        );
        continue;
      }
      claimedCredentialRefs.set(folded, name);
    }

    services[name] = {
      endpoint: entry.endpoint.trim(),
      endpointEnv,
      ...(endpointOverrideEnv === undefined ? {} : { endpointOverrideEnv }),
      keyEnv,
      mcp,
      ...(channel === undefined ? {} : { channel }),
      ...(httpEntryOwner === undefined ? {} : { httpEntryOwner: { ...httpEntryOwner } }),
      strictMcp: entry.strictMcp === true,
      sessionInject,
      credentialRef,
      ...(agentState === undefined ? {} : { agentState }),
      ...(turnStart === undefined ? {} : { turnStart }),
      ...(fileActivity === undefined ? {} : { fileActivity }),
      ...(entry.mcpTransport === undefined ? {} : { mcpTransport: entry.mcpTransport }),
    };
  }

  // ⛔ ACROSS SERVICES, for the opted-in ones. The keyEnv refusal above is per service, so an opted-in entry could
  // still name, in endpointEnv, the variable a NEIGHBOUR keeps its key in (aify-comms' senior review, 2026-10-01).
  // Claude binds that name to this entry's endpoint, so no key reaches the file, but the bridge's copy of the variable
  // is silently a URL; codex forwards the inherited value, which is the key. Refused here so both runtimes' verbs
  // refuse the same registries. Only the whole file can see the pair. KEYED CASE-FOLDED: a native Windows environment
  // folds case, so `a_key` and `A_KEY` are one variable there (the reviewer's C3); folded on every platform.
  const keyHolders = new Map();
  for (const name of Object.keys(services)) {
    for (const variable of services[name].keyEnv) {
      const folded = variable.toUpperCase();
      keyHolders.set(folded, [...(keyHolders.get(folded) ?? []), name]);
    }
  }
  for (const name of Object.keys(services).sort()) {
    const aliases = Object.values(services[name].endpointOverrideEnv ?? {}).flat();
    if (aliases.some((variable) => keyHolders.has(variable.toUpperCase()))) {
      errors.push(`services.${name}.endpointOverrideEnv must not name a variable declared in keyEnv`);
    }
    if (!services[name].sessionInject.mcp) continue;
    for (const variable of services[name].endpointEnv.filter((v) => keyHolders.has(v.toUpperCase()))) {
      errors.push(
        `services.${name}.endpointEnv names ${JSON.stringify(variable)}, which ${keyHolders.get(variable.toUpperCase()).join(", ")} `
        + `keeps a key in, in some spelling; an opted-in service cannot be given a variable another service's credential lives in`,
      );
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, registry: { version: REGISTRY_VERSION, services }, errors: [] };
}

/** Version 1 declares only the approved ingress route, never a credential or producer activation. */
function normaliseFileActivity(value, where, errors) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value) || Object.keys(value).length !== 1 || value.path !== "/api/v1/file-activity") {
    errors.push(`${where}.fileActivity must be {path: "/api/v1/file-activity"}`);
    return undefined;
  }
  return { path: value.path };
}

/** Optional state-feed route. Preserve its literals; the sender resolves it against endpoint. */
function normaliseAgentState(value, where, errors) {
  if (value === undefined) return undefined;
  const at = `${where}.agentState`;
  if (!isPlainObject(value)) {
    errors.push(`${at} must be an object`);
    return undefined;
  }
  const { path, credentialRef, ...unknown } = value;
  if (Object.keys(unknown).length) errors.push(`${at} carries an unknown option`);
  // Backslashes and stripped whitespace can turn an apparent path into a URL authority.
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")
      || /[\\\u0000-\u0020\u007f]/.test(path)) {
    errors.push(`${at}.path must be an absolute path with no scheme or host`);
  }
  const option = { path };
  if (credentialRef !== undefined) {
    if (typeof credentialRef !== "string" || credentialRef === "" || credentialRef !== credentialRef.trim()) {
      errors.push(`${at}.credentialRef must be a credential basename`);
    } else {
      option.credentialRef = normaliseCredentialRef(credentialRef, at, errors);
    }
  }
  return option;
}

//: The turn-start runner's shared deadline (aify-dashboard DESIGN-INTEGRATION item 4). A service's own budget can
//: only shorten its wait inside it, so a larger one is refused rather than clamped.
export const TURN_START_DEADLINE_MS = 1500;

/** Optional turn-start capability, `{path, budgetMs}`: the route the runner calls as a turn begins. */
function normaliseTurnStart(value, where, errors) {
  if (value === undefined) return undefined;
  const at = `${where}.turnStart`;
  if (!isPlainObject(value)) {
    errors.push(`${at} must be an object`);
    return undefined;
  }
  const { path, budgetMs, ...unknown } = value;
  if (Object.keys(unknown).length) errors.push(`${at} carries an unknown option`);
  // The same rule as agentState.path: a route on this service's endpoint, never another authority.
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")
      || /[\\\u0000- \u007f]/.test(path)) {
    errors.push(`${at}.path must be an absolute path with no scheme or host`);
  }
  if (budgetMs !== undefined && !(Number.isInteger(budgetMs) && budgetMs >= 1 && budgetMs <= TURN_START_DEADLINE_MS)) {
    errors.push(`${at}.budgetMs must be a whole number of milliseconds from 1 to ${TURN_START_DEADLINE_MS}`);
  }
  return { path, budgetMs: budgetMs ?? TURN_START_DEADLINE_MS };
}

/**
 * A reference to a credential FILE, validated here but never resolved here.
 *
 * WHY THIS PACKAGE VALIDATES IT. Nothing here reads credentials; this parser validates the registry
 * that names them, and aify-comms calls it authoritative before writing its own entry. A field this
 * parser merely passed through would be a field nothing checked -- and it did pass through, silently
 * dropped, until 2026-08-31, which meant the grammar below was enforced nowhere on the write path.
 *
 * WHERE the key lives, never what it is: this file is readable by everything on the host. Absent is
 * an empty string, meaning this service stores no credential here -- a normal state, not a fault.
 */
function normaliseCredentialRef(value, where, errors) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") {
    errors.push(`${where}.credentialRef must be a string`);
    return "";
  }
  const text = value.trim();
  if (credentialRefProblem(text)) {
    errors.push(
      `${where}.credentialRef must be one name of letters, digits, dot, dash or underscore, `
      + `not starting with a dot -- got ${JSON.stringify(value)}`,
    );
    return "";
  }
  return text;
}

//: The keys `sessionInject` may carry. A key outside this set is refused rather than ignored, because an
//: option this parser dropped silently would look accepted to the service that wrote it.
const SESSION_INJECT_KEYS = ["mcp"];

/** `{mcp}` with absence as false, or null after recording why the value is refused. */
function normaliseSessionInject(value, where, errors) {
  if (value === undefined) return { mcp: false };
  if (!isPlainObject(value)) {
    errors.push(`${where}.sessionInject must be an object`);
    return null;
  }
  const unknown = Object.keys(value).filter((key) => !SESSION_INJECT_KEYS.includes(key));
  if (unknown.length) {
    errors.push(`${unknown.map((key) => `${where}.sessionInject.${key}`).join(", ")}: not a known option`);
    return null;
  }
  // A boolean or refused, for the reason strictMcp is: "true" and 1 mean yes to some readers only.
  if (value.mcp !== undefined && typeof value.mcp !== "boolean") {
    errors.push(`${where}.sessionInject.mcp must be true or false`);
    return null;
  }
  return { mcp: value.mcp === true };
}

function normaliseEndpointOverrides(value, where, errors) {
  if (value === undefined) return undefined;
  if (!isPlainObject(value) || Object.entries(value).some(([runtime, names]) =>
    (runtime !== "default" && runtime !== "hermes") || !Array.isArray(names)
    || names.some((name) => typeof name !== "string" || name !== name.trim() || name.startsWith("_aify_ep_")
      || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) {
    errors.push(`${where} must contain ordered lists of environment variable names for default or hermes`);
    return undefined;
  }
  return value;
}

function normaliseEndpointEnv(value, where, errors) {
  // Optional, and its absence is meaningful rather than a default to fill in. See mcpEntriesFor.
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    errors.push(`${where}.endpointEnv must be an array of environment variable names`);
    return [];
  }
  return value.map((n) => n.trim());
}

function normaliseMcp(value, where, errors, claimedMcpNames, serviceName) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    errors.push(`${where}.mcp must be an array`);
    return [];
  }

  const out = [];
  value.forEach((server, index) => {
    const at = `${where}.mcp[${index}]`;
    if (!isPlainObject(server)) {
      errors.push(`${at} must be an object`);
      return;
    }
    if (!isNonEmptyString(server.name)) {
      errors.push(`${at}.name must be a non-empty string`);
      return;
    }
    if (!isNonEmptyString(server.command)) {
      errors.push(`${at}.command must be a non-empty string`);
      return;
    }
    if (server.args !== undefined && (!Array.isArray(server.args) || !server.args.every((a) => typeof a === "string"))) {
      errors.push(`${at}.args must be an array of strings`);
      return;
    }

    // mcpServers is a MAP. A duplicate name does not error anywhere downstream — it silently drops
    // one service, and which one survives depends on emission order. Refuse it at the boundary.
    const claimedBy = claimedMcpNames.get(server.name);
    if (claimedBy && claimedBy !== serviceName) {
      errors.push(`mcp server name ${JSON.stringify(server.name)} is claimed by both ${claimedBy} and ${serviceName}`);
      return;
    }
    if (claimedBy === serviceName) {
      errors.push(`mcp server name ${JSON.stringify(server.name)} is declared twice by ${serviceName}`);
      return;
    }
    claimedMcpNames.set(server.name, serviceName);

    out.push({ name: server.name, command: server.command, args: [...(server.args ?? [])] });
  });
  return out;
}

/**
 * Every registered MCP server, flattened and deterministically ordered, with its environment resolved.
 *
 * The env is built ONLY from the names the service declared — `endpointEnv` bound to its endpoint, and
 * `keyEnv` bound to whatever the process environment carries under those names. A service that
 * declared none gets an empty env, and that is the correct answer rather than a gap: a runtime's
 * per-server MCP env block is key-scoped — proven on Claude Code 2.1.236, where a per-server
 * AIFY_SERVER_URL beat an inherited value while an inherited AIFY_COMMS_URL passed through untouched.
 * So guessing a name would work silently for the one service whose name we happened to guess, and fail
 * silently for every other, putting the bug as far as possible from where it was introduced.
 *
 * THE KEY'S VALUE COMES FROM THE ENVIRONMENT, never from the registry. A shared file naming every
 * service's endpoint is fine; one holding every service's credential is a different object with
 * different handling, and this reader is not the place to invent it.
 *
 * AND IT IS PINNED EVEN WHEN EMPTY. Omitting the name is precisely what lets it be inherited, which
 * with one service is harmless — the inherited key IS that service's key — and with two means service
 * B's bridge presenting service A's credential. An empty value reads to a bridge exactly as no key.
 *
 * Ordering is by service name then declaration order, so two installs from one registry render
 * byte-identically. Without that, every reinstall looks like a change to anything comparing wrappers.
 */
export function mcpEntriesFor(registry) {
  const services = registry?.services ?? {};
  return Object.keys(services)
    .sort()
    .flatMap((serviceName) => {
      const service = services[serviceName];
      const env = {
        ...Object.fromEntries(service.endpointEnv.map((key) => [key, service.endpoint])),
        ...Object.fromEntries(service.keyEnv.map((key) => [key, process.env[key] ?? ""])),
      };
      return service.mcp.map((server) => ({ ...server, args: [...server.args], env: { ...env } }));
    });
}

/**
 * A stable digest of what a launcher was built from.
 *
 * Baked into each launcher so `--check` can report itself stale when a service is registered after
 * the launcher was installed — the same read-never-run rule that already governs
 * HARNESS_WRAPPER_VERSION, and for the same reason: asking a pre-contract wrapper its version by
 * executing it would launch the runtime.
 */
export function fingerprint(registry) {
  return createHash("sha256").update(canonicalise(registry ?? EMPTY())).digest("hex").slice(0, 16);
}

/**
 * The MCP servers an operator opted into strict mode, resolved like any other.
 *
 * Strict mode (`AIFY_CLAUDE_STRICT_MCP=1`) exists BECAUSE extra MCP servers cause the Claude Code
 * init race that leaves `aify-comms-channel` stuck in "still connecting" and stops channel
 * notifications. So it carries what was explicitly named and nothing else: emitting every registered
 * service would reintroduce exactly the failure the flag is the workaround for.
 *
 * Absent `strictMcp` means today's behaviour, byte for byte.
 */
export function strictMcpEntriesFor(registry) {
  const services = registry?.services ?? {};
  return mcpEntriesFor(registry).filter((entry) =>
    Object.values(services).some((service) => service.strictMcp && service.mcp.some((s) => s.name === entry.name)));
}

/**
 * Those entries as a JSON fragment that splices into the strict config, after the last entry.
 *
 * Plain text, escaped for nothing. Getting it to the launcher intact is `strictMcpFragmentBase64`'s
 * job, and the reason that exists is worth stating here so nobody re-adds escaping to this function:
 *
 * The fragment used to be escaped for the unquoted heredoc that writes the config. That is one hop
 * short. The value also passes through the installer's `${text//@@KEY@@/$value}` substitution, and
 * bash consumes a level of escaping THERE too — a path baked with four backslashes arrived at the
 * launcher with two. Escaping for both hops means encoding bash's replacement rules into this file
 * and hoping they hold across versions. Base64 removes the hops instead of counting them.
 *
 * An empty strict set yields an EMPTY string, so a host that opted nothing in gets the config it gets
 * today with nothing added and nothing reordered.
 */
/**
 * The reason strict mode would bake a live credential into every rendered launcher, or "".
 *
 * WRAP-M1. `mcpEntriesFor` resolves `keyEnv` to the VALUE the installing shell carries, and
 * `strictMcpFragment` writes that value into an `env` block which the installer bakes into each
 * launcher. A launcher is mode 755 -- world-readable by design, since it is a command on PATH -- so
 * any local user could read the fleet's credential out of it. Base64 is a transport encoding, not a
 * secret: the reproduction decoded it in one line.
 *
 * REPRODUCED 2026-09-03 rather than reasoned about: rendering with `strictMcp: true` and a key
 * exported produced `"AIFY_API_KEY": "<the key>"` inside the fragment. It has been latent only
 * because no service sets `strictMcp` -- measured on the live registry, where the fragment is the
 * empty string.
 *
 * WHY THIS REFUSES RATHER THAN SOLVING IT. Keeping the pin AND keeping the secret out of the file
 * means resolving the value in the launcher at RUN time, and the fragment is base64 precisely so its
 * content is never re-parsed by the shell -- reintroducing a substitution hop is how the escaping
 * bugs this encoding was chosen to end would come back. A design that resolves per-server env at run
 * time is worth having when a service actually needs strict mode with a credential; inventing one
 * speculatively, inside a package other services are about to consume, is not. Until then the honest
 * state is that this combination does not ship.
 *
 * IT IS THE COMBINATION THAT IS REFUSED, never `strictMcp` alone: a strict service with no `keyEnv`,
 * or one whose key is simply not set in the installing shell, renders exactly as before.
 */
export function strictMcpSecretProblem(registry, env = process.env) {
  const services = registry?.services ?? {};
  const offenders = [];
  for (const serviceName of Object.keys(services).sort()) {
    const service = services[serviceName];
    if (!service?.strictMcp) continue;
    for (const key of service.keyEnv ?? []) {
      if (String(env?.[key] ?? "").length) offenders.push(`${serviceName} (${key})`);
    }
  }
  if (offenders.length === 0) return "";
  return `strict-mode MCP would write a live credential into every rendered launcher, and a launcher `
    + `is world-readable: ${offenders.join(", ")}. Unset the variable for the install, or drop `
    + `"strictMcp" from that service until per-server env is resolved at run time.`;
}

export function strictMcpFragment(registry) {
  const entries = strictMcpEntriesFor(registry);
  if (entries.length === 0) return "";

  const body = entries.map((entry) => {
    const args = entry.args.map((arg) => JSON.stringify(arg)).join(", ");
    const env = Object.entries(entry.env)
      .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(", ");
    return [
      `    ${JSON.stringify(entry.name)}: {`,
      `      "command": ${JSON.stringify(entry.command)},`,
      `      "args": [${args}],`,
      `      "env": { ${env} }`,
      "    }",
    ].join("\n");
  }).join(",\n");

  return `,\n${body}`;
}

/**
 * The fragment as base64 — the form that survives the trip to the launcher.
 *
 * Base64 is `[A-Za-z0-9+/=]`, so it passes through the installer's parameter substitution and lands in
 * the launcher as itself. The launcher decodes it into a shell VARIABLE and expands that variable
 * inside the heredoc, and a variable expansion is not re-parsed — no backslash, dollar or backtick in
 * a service's path can be eaten or executed on the way. Correct by construction rather than by
 * counting escape levels.
 *
 * Empty stays empty, so the default path is untouched.
 */
export function strictMcpFragmentBase64(registry) {
  const fragment = strictMcpFragment(registry);
  return fragment === "" ? "" : Buffer.from(fragment, "utf8").toString("base64");
}

/**
 * The MCP servers a service opted into EVERY default-mode session, with `sessionInject: { mcp: true }`.
 *
 * The default mode adds these with `--mcp-config` and WITHOUT `--strict-mcp-config`, so they load beside
 * the operator's own servers rather than replacing them (proven on Claude Code 2.1.278, 2026-09-19). That
 * is why this exists at all: the alternative is writing the server into ~/.claude.json at install time,
 * and running sessions rewrite that file, so an installer editing it races them.
 *
 * The env block holds `endpointEnv` and nothing else. It is key-scoped (see `mcpEntriesFor`), so the
 * server still inherits AIFY_AGENT_ID and the rest of what the launcher exports. `keyEnv` cannot be here:
 * parseRegistry refuses it beside this option.
 */
export function sessionMcpEntriesFor(registry) {
  const services = registry?.services ?? {};
  return Object.keys(services)
    .sort()
    .filter((serviceName) => services[serviceName].sessionInject?.mcp === true)
    // Reached over HTTP instead, with an entry written per launch (bin/aify-session-mcp.mjs).
    .filter((serviceName) => !reachedOverHttp(services[serviceName]))
    .flatMap((serviceName) => {
      const service = services[serviceName];
      const env = Object.fromEntries(service.endpointEnv.map((key) => [key, service.endpoint]));
      return service.mcp.map((server) => ({ ...server, args: [...server.args], env }));
    });
}

/**
 * Those entries as a whole `--mcp-config` document, or "" when no service opted in.
 *
 * Empty means the launcher passes no `--mcp-config` at all, so a host that opted nothing in launches
 * exactly as it did before this option existed. An entry with an empty env gets no env block.
 */
export function sessionMcpConfig(registry) {
  const entries = sessionMcpEntriesFor(registry);
  if (entries.length === 0) return "";
  const mcpServers = Object.fromEntries(entries.map(({ name, command, args, env }) =>
    [name, Object.keys(env).length ? { command, args, env } : { command, args }]));
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/** The document as base64, for the reason `strictMcpFragmentBase64` gives. Empty stays empty. */
export function sessionMcpConfigBase64(registry) {
  const config = sessionMcpConfig(registry);
  return config === "" ? "" : Buffer.from(config, "utf8").toString("base64");
}

/** JSON with every object key sorted, so key order is not mistaken for a change. */
function canonicalise(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalise(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}
