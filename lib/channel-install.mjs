// Installs aify's channel plugin so claude-aify can start without the development-channels prompt.
//
//   node lib/channel-install.mjs install --bridge-dir <dir>   bridge checked, policy merged, plugin rendered and installed
//   node lib/channel-install.mjs check [--bridge-dir <dir>]   the route claude-aify would take here, and why
//   node lib/channel-install.mjs prepare-policy --path <file> POSIX policy-only operation, explicit canonical path, root
//   node lib/channel-install.mjs remove                       plugin and marketplace removed, per-user policy entry taken out
//
// NOTHING ELSE IS TOUCHED. The user-scope aify-comms-channel server stays: it is the development route, and every
// server decides for itself whether it produces (lib/channel-route.mjs), so it never needs removing. This is the
// only entry that writes channel policy, explicitly through installation, never from a launcher. A step that
// fails stops the install, with no rollback: the plugin is uninstalled and added again, so a failure after the
// uninstall leaves it uninstalled, and the launcher then declines the plugin route until `install` runs again. Exit 0
// done, 78 refused or incomplete (with the reason), 64 bad usage.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./main-module.mjs";
import { effectivePolicy, OUR_ENTRY, planInstall, policySources, readSource, removeRegistrySettings,
  withoutOurChannel, writeRegistrySettings } from "./channel-policy.mjs";
import { marketplaceDir, renderMarketplace } from "./channel-plugin.mjs";
import { ManagedChannelPolicyFile, policyPreparationCommand } from "./channel-posix-policy.mjs";
import { gateOf, PLUGIN_ENTRY, PLUGIN_ID, routeHere, samePath, SUPPORTED_GATE, USER_SCOPE_ENTRY } from "./channel-route.mjs";
import { missingChannelProblem, selectDeclaredChannel } from "./channel-selection.mjs";
import { parseRegistry } from "./registry.mjs";

/**
 * Run `claude <args>`; ok when it exits 0. npm's claude on Windows is a .cmd, which starts only through the shell, and Node
 * hands the shell its arguments unquoted: a user's folder with a space became two of them. So each is quoted here. Quoted,
 * the shell still replaces %NAME% when that variable exists, and there is no way to write it so that it does not.
 */
export const claudeCli = (args, { env = process.env } = {}) => {
  const options = { env, encoding: "utf8", windowsHide: true };
  const names = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  const replaced = process.platform === "win32" && args.find((arg) => [...arg.matchAll(/%([^%:]+)(?=[^%]*%)/g)].some(([, name]) => names.has(name.toUpperCase())));
  if (replaced) return { ok: false, out: `Windows would replace the variable named in ${replaced}; claude cannot be given a folder with that name` };
  const result = process.platform === "win32"
    ? spawnSync(`claude ${args.map((arg) => `"${arg}"`).join(" ")}`, { ...options, shell: true })
    : spawnSync("claude", args, options);
  return { ok: result.status === 0, out: `${result.stdout || ""}${result.stderr || ""}`.trim() };
};

/** Write the rendered marketplace under `dir`. */
const writeTree = (dir, files) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
};

const readText = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };

/** Read-only policy preflight before connect. Preparation stays with the existing policy-only owner. */
export function channelPolicyReadiness({ clients, platform = process.platform, uid = process.geteuid?.(), env = process.env, read = readSource } = {}) {
  const result = (state, reason, command = null) => ({ state, command, reason });
  if (!Array.isArray(clients) || clients.some(client => typeof client !== "string" || !client.trim())) {
    return result("refused", "selected clients must be an explicit list of client names");
  }
  if (!clients.includes("claude")) return result("ready", "the selected clients do not install the Claude channel");
  if (platform !== "win32" && (!Number.isInteger(uid) || uid < 0)) return result("refused", "a known non-negative uid is required for policy preparation");
  const plan = planInstall(platform, read, env);
  if (plan.action === "none") return result("ready", plan.reason);
  if (platform === "win32" && plan.action === "write") {
    return result("ready", "the existing installer writes and verifies the per-user policy; write permission is not probed here");
  }
  if (plan.action !== "prepare") return result("refused", plan.reason ?? "the existing policy cannot be prepared automatically");
  return result("needs-action", "the managed channel policy is absent; explicit policy-only preparation is required", {
    file: process.execPath,
    args: [fileURLToPath(import.meta.url), "prepare-policy", "--path", plan.source.path],
    elevate: uid !== 0,
  });
}

/**
 * Install, step by step. Every collaborator is injected so the order and every refusal are tested without the real
 * registry, the real Claude configuration or the real claude.
 */
export function installChannel({ bridgeDir, channel, devScript, repairArgs = [], platform = process.platform, uid = process.geteuid?.(), home = os.homedir(), env = process.env, read = readSource,
  write = writeRegistrySettings, readScript = readText, writeFiles = writeTree, claude = claudeCli,
  preparePolicy = options => new ManagedChannelPolicyFile({ platform, uid, env, read }).prepare(options),
  route = () => routeHere({ platform, home, env, bridgeDir, channel, devScript }) } = {}) {
  const steps = [];
  if (platform !== "win32" && (!Number.isInteger(uid) || uid < 0)) {
    return { ok: false, steps, reason: "install the channel plugin only with a known non-negative uid" };
  }
  if (platform !== "win32" && uid === 0) steps.push("warning: installing the channel plugin as root in root's selected HOME; non-root use is recommended");
  if (channel?.plugin !== PLUGIN_ID) return { ok: false, steps, reason: `the declaration must name ${PLUGIN_ID} for local installation` };
  if (!bridgeDir || !devScript || !samePath(path.dirname(devScript), bridgeDir, platform)) {
    return { ok: false, steps, reason: "--bridge-dir must contain the declared development provider" };
  }
  const entry = path.join(bridgeDir, PLUGIN_ENTRY);
  if (readScript(entry) === null) return { ok: false, steps, reason: `${entry} is missing; update the service first` };
  if (gateOf(entry, readScript) !== SUPPORTED_GATE) {
    return { ok: false, steps, reason: `${path.join(bridgeDir, USER_SCOPE_ENTRY)} does not declare producer gate ${SUPPORTED_GATE}; update the service first` };
  }
  let plan = planInstall(platform, read, env);
  if (plan.action === "prepare" && uid === 0) {
    const prepared = preparePolicy({ path: plan.source.path });
    if (!prepared.ok) return { ok: false, steps, reason: prepared.reason };
    steps.push(`managed policy prepared at ${plan.source.path}`);
    plan = planInstall(platform, read, env);
    if (plan.action !== "none") return { ok: false, steps, reason: "the prepared managed policy does not admit the channel on readback" };
  }
  if (plan.action === "refuse") return { ok: false, steps, reason: plan.reason };
  if (plan.action === "prepare") {
    const command = policyPreparationCommand({ node: process.execPath, module: fileURLToPath(import.meta.url), file: plan.source.path });
    return { ok: false, steps, reason: `the managed channel policy is absent. Run this policy-only command, then rerun the installer as the same non-root user:\n${command}` };
  }
  if (plan.action === "write") {
    const wrote = write(plan.source.key, plan.text);
    if (!wrote.ok) {
      const repair = platform === "win32"
        ? "\nOpen PowerShell as Administrator under the same Windows account and run once:\n& "
          + [process.execPath, fileURLToPath(import.meta.url), "install", "--bridge-dir", path.resolve(bridgeDir), ...repairArgs]
            .map(word => `'${word.replaceAll("'", "''")}'`).join(" ")
        : "";
      return { ok: false, steps, reason: `the policy was not written: ${wrote.reason}${repair}` };
    }
    steps.push(`policy written to ${plan.source.key}`);
  } else {
    steps.push(plan.reason);
  }
  if (planInstall(platform, read, env).action !== "none") return { ok: false, steps, reason: "the policy read back does not admit the channel" };

  const dir = marketplaceDir(home);
  writeFiles(dir, renderMarketplace(bridgeDir, channel));
  steps.push(`plugin rendered at ${dir} for ${bridgeDir}`);
  // Claude installs a copy of the plugin, so a re-render reaches it only through a fresh install.
  claude(["plugin", "uninstall", PLUGIN_ID]);
  claude(["plugin", "marketplace", "remove", OUR_ENTRY.marketplace]);
  for (const args of [["plugin", "marketplace", "add", dir], ["plugin", "install", PLUGIN_ID]]) {
    const ran = claude(args);
    if (!ran.ok) return { ok: false, steps, reason: `claude ${args.join(" ")} failed: ${ran.out}` };
    steps.push(`claude ${args.slice(0, 3).join(" ")} done`);
  }
  const decision = route();
  if (decision.route !== "plugin") return { ok: false, steps, reason: `installed, but the route here is ${decision.route}: ${decision.reason}` };
  steps.push("claude-aify will start with --channels plugin:aify-channel@aify-local");
  return { ok: true, steps };
}

/** Remove the plugin, its marketplace, and our policy entry (the whole value only when nothing else is in it). */
export function removeChannel({ platform = process.platform, read = readSource, write = writeRegistrySettings,
  remove = removeRegistrySettings, claude = claudeCli } = {}) {
  const steps = [];
  const uninstalled = claude(["plugin", "uninstall", PLUGIN_ID]);
  steps.push(uninstalled.ok ? "plugin uninstalled" : "the plugin was not installed");
  const removed = claude(["plugin", "marketplace", "remove", OUR_ENTRY.marketplace]);
  steps.push(removed.ok ? "marketplace removed" : "the marketplace was not added");
  const user = policySources(platform).find((s) => !s.admin);
  if (user) {
    const next = withoutOurChannel(read(user));
    if (!next.ok) return { ok: false, steps, reason: `the per-user policy was left as it is: ${next.reason}` };
    if (next.changed) {
      const done = next.remove ? remove(user.key) : write(user.key, next.text);
      if (!done.ok) return { ok: false, steps, reason: done.reason };
      steps.push(next.remove ? `${user.key} Settings removed` : `our entry removed from ${user.key}`);
    }
  }
  return { ok: true, steps };
}

/** `--bridge-dir <dir>` out of argv, or undefined. */
const flagArg = (argv, flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
};
export const bridgeDirArg = (argv) => flagArg(argv, "--bridge-dir");

if (isMainModule(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  const bridge = bridgeDirArg(rest);
  const bridgeDir = bridge ? path.resolve(bridge) : undefined;
  let selected, repairArgs;
  if (command === "install" || command === "check") {
    const service = flagArg(rest, "--service") ?? "";
    const registry = path.resolve(flagArg(rest, "--registry") || process.env.AIFY_SERVICE_REGISTRY || path.join(os.homedir(), ".aify", "services.json"));
    try {
      const parsed = parseRegistry(fs.readFileSync(registry, "utf8"));
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      selected = selectDeclaredChannel(parsed.registry, service);
      if (selected.state !== "declared") throw new Error(selected.problem ?? (service ? missingChannelProblem(service) : "a declared channel is required"));
    } catch (error) {
      process.stderr.write(`channel ${command}: ${error.message}\n`);
      process.exit(78);
    }
    repairArgs = ["--service", selected.service, "--registry", registry];
  }
  if (command === "check") {
    const decision = routeHere({ ...selected, bridgeDir: bridgeDir || selected.bridgeDir });
    const policy = effectivePolicy(process.platform, (source) => readSource(source));
    process.stdout.write(`route: ${decision.route}${decision.reason ? ` (${decision.reason})` : ""}\n`
      + `policy source: ${policy.source ? (policy.source.key ?? policy.source.path) : "none"}\n`);
    process.exit(0);
  }
  const run = command === "install" ? () => installChannel({ ...selected, bridgeDir, repairArgs })
    : command === "prepare-policy" ? () => new ManagedChannelPolicyFile().prepare({ path: rest.length === 2 && rest[0] === "--path" ? rest[1] : undefined })
      : command === "remove" ? () => removeChannel() : null;
  if (!run) {
    process.stderr.write("usage: channel-install.mjs install --bridge-dir <dir> | prepare-policy --path <managed file> | check [--bridge-dir <dir>] | remove\n");
    process.exit(64);
  }
  const result = run();
  for (const step of result.steps) process.stdout.write(`${step}\n`);
  if (!result.ok) process.stderr.write(`channel ${command}: ${result.reason}\n`);
  process.exit(result.ok ? 0 : 78);
}
