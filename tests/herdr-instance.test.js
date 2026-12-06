#!/usr/bin/env node
// The context this repo mints must be one aify-env accepts — proven against aify-env's real reader.
//
// THIS IS THE SEAM THAT BREAKS SILENTLY. `readInstanceContext` rejects an unexpected field count, a
// root whose parent is not named `invocations`, a private file at the wrong name, and the wrong
// platform spelling of an endpoint. Every one of those is a mistake a launcher can make while
// looking completely correct here, and each surfaces as the daemon refusing to start with a reason
// that names the context rather than the launcher. So this asserts the agreement itself: the exact
// object we write, read back by the exact function that judges it.
//
// AND IT CARRIES ITS OWN NEGATIVE CONTROL. An agreement test that only ever feeds the reader a good
// context cannot tell a strict reader from one that accepts anything — so each refusal below is
// driven by REMOVING or changing exactly the thing the reader is supposed to be watching, and the
// test fails if the reader shrugs.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { checkoutSource } from "./sibling-checkouts.mjs";
import { pathToFileURL } from "node:url";

import {
  CONTEXT_VERSION,
  EMPTY_SERVICE_REGISTRY,
  assertSocketPathLengths,
  buildInstanceContext,
  dedicatedDaemonEnv,
  instancePaths,
  unixSocketPathMax,
  writeInstanceContext,
} from "../lib/herdr-instance.mjs";
import { profilePaths } from "../lib/herdr-profile.mjs";

const { root: ENV_REPO, skip: sourceSkip } = checkoutSource({ variable: "AIFY_ENV_REPO", files: ["lib/instance-context.mjs"] });

/** A fresh profile root per test, under the run's own temp root, with a prefix short enough for a Unix socket. */
function profile() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hp-"));
}

function minted({ platform = process.platform } = {}) {
  const profileRoot = profile();
  const invocation = randomUUID();
  const context = buildInstanceContext({ profileRoot, invocation, profileRef: "integrated", platform });
  // The reader locates the context file by rule, so the test derives it by the same rule
  // rather than reading a field back off the object under test.
  const contextFile = path.join(context.root, "instance.json");
  return { profileRoot, invocation, context, contextFile };
}

test("the layout is derived from the invocation, not configured", () => {
  const invocation = randomUUID();
  const paths = instancePaths({ profileRoot: "/srv/p", invocation, platform: "linux" });
  assert.equal(path.basename(paths.root), invocation);
  assert.equal(path.basename(path.dirname(paths.root)), "invocations");
  assert.equal(paths.contextFile, path.join(paths.root, "instance.json"));
  assert.equal(paths.processRecord, path.join(paths.root, "owned-processes.json"));
  assert.equal(paths.serviceRegistry, path.join(paths.root, "services.json"));
  assert.equal(paths.readinessEndpoint, path.join(paths.root, "ready.json"));
  assert.equal(paths.ownerEndpoint, path.join(paths.root, "owner.sock"));
  assert.equal(paths.herdrApiEndpoint, path.join(paths.root, "herdr.sock"));
});

test("windows endpoints are named pipes, and the names carry the invocation", () => {
  const invocation = randomUUID();
  // The ROOT must be absolute on the platform running the suite; the ENDPOINTS are Windows' whatever runs it.
  const paths = instancePaths({ profileRoot: path.join(path.parse(process.cwd()).root, "p"), invocation, platform: "win32" });
  assert.equal(paths.ownerEndpoint, `\\\\.\\pipe\\aify-herdr-owner-${invocation}`);
  assert.equal(paths.herdrApiEndpoint, `\\\\.\\pipe\\aify-herdr-api-${invocation}`);
});

const rootWithSocketBytes = (leaf, invocation, bytes) => {
  const base = path.parse(process.cwd()).root;
  const overhead = Buffer.byteLength(path.join(base, "x", "invocations", invocation, leaf)) - 1;
  const padding = bytes - overhead;
  return path.join(base, "é".repeat(Math.floor(padding / 2)) + "x".repeat(padding % 2));
};

for (const [platform, max] of [["linux", 107], ["darwin", 103]]) {
  test(`${platform}: both derived context socket names fit exactly, and an extra UTF-8 byte is refused by name`, () => {
    const invocation = randomUUID();
    assert.equal(unixSocketPathMax(platform), max);
    const make = bytes => instancePaths({ profileRoot: rootWithSocketBytes("owner.sock", invocation, bytes), invocation, platform });
    const paths = make(max);
    assert.equal(Buffer.byteLength(paths.ownerEndpoint), max);
    assert.equal(Buffer.byteLength(paths.herdrApiEndpoint), max);
    assert.ok(paths.ownerEndpoint.length < max, "UTF-8 bytes must differ from character count");
    assert.throws(() => make(max + 1), error => /ownerEndpoint.*herdrApiEndpoint.*shorter profile root/.test(error.message));
    const pair = { ownerEndpoint: paths.ownerEndpoint, herdrApiEndpoint: paths.herdrApiEndpoint };
    const over = { ownerEndpoint: `${paths.ownerEndpoint}x`, herdrApiEndpoint: `${paths.herdrApiEndpoint}x` };
    for (const [name, endpoint] of Object.entries(over)) {
      assert.throws(() => assertSocketPathLengths({ ...pair, [name]: endpoint }, platform),
        error => error.message.includes(`${name} (`) && !Object.keys(over).some(other => other !== name && error.message.includes(`${other} (`)));
    }
  });

  test(`${platform}: the actual dedicated Herdr server socket has its own exact byte boundary`, () => {
    const invocation = randomUUID();
    const options = bytes => ({ profileRoot: rootWithSocketBytes("herdr-tui.sock", invocation, bytes), invocation, platform });
    assert.equal(Buffer.byteLength(profilePaths(options(max)).socketPath), max);
    assert.doesNotThrow(() => instancePaths(options(max + 1)), "the shorter context endpoints still fit");
    assert.throws(() => profilePaths(options(max + 1)), /herdr-tui\.sock.*shorter profile root/);
  });
}

test("the Unix path guard does not change Windows pipes or its Herdr filesystem socket", () => {
  const profileRoot = path.join(path.parse(process.cwd()).root, "d".repeat(200));
  const invocation = randomUUID();
  assert.doesNotThrow(() => instancePaths({ profileRoot, invocation, platform: "win32" }));
  assert.doesNotThrow(() => profilePaths({ profileRoot, invocation, platform: "win32" }));
});

test("an invocation that is not a v4 uuid, and a relative root, are refused", () => {
  assert.throws(() => instancePaths({ profileRoot: "/p", invocation: "not-a-uuid" }), /v4 uuid/);
  assert.throws(() => instancePaths({ profileRoot: "relative/p", invocation: randomUUID() }), /absolute/);
  assert.throws(
    () => buildInstanceContext({ profileRoot: "/p", invocation: randomUUID(), profileRef: "has space" }),
    /profileRef/,
  );
});

test("the policy fields are constants: a dedicated instance never takes over and never recovers", () => {
  const { context } = minted();
  assert.equal(context.version, CONTEXT_VERSION);
  assert.equal(context.takeover, "refuse");
  assert.equal(context.recovery, "none");
  assert.equal(context.scope, `herdr-${context.invocation}`);
  assert.ok(Object.isFrozen(context));
});

test("writing a context creates the two files the daemon reads, and NONE of the three it publishes", () => {
  const { context, contextFile } = minted();
  // SEALED. A host registry is named explicitly, so this never reads the operator's live
  // `~/.aify/services.json` -- which the default would, making the assertion depend on whatever this
  // machine happens to have installed.
  const hostRegistry = path.join(os.tmpdir(), `aify-host-${Date.now()}.json`);
  fs.writeFileSync(hostRegistry, JSON.stringify({ services: { "aify-comms": { endpoint: "http://127.0.0.1:8800" } } }));
  const file = writeInstanceContext(context, { hostRegistry });
  assert.equal(file, contextFile);
  // Positive: the two that must exist.
  assert.ok(fs.existsSync(contextFile), "instance.json was not written");
  // THE INSTANCE SEES THE HOST'S SERVICES. An empty registry here is what left the operator with a
  // picker answering 503 and an environment that could start nothing.
  assert.deepEqual(
    JSON.parse(fs.readFileSync(context.serviceRegistry, "utf8")),
    { version: 1, services: { "aify-comms": { endpoint: "http://127.0.0.1:8800" } } },
  );
  // NEGATIVE CONTROL: a host with nothing installed still yields a registry the daemon accepts.
  const bare = minted();
  writeInstanceContext(bare.context, { hostRegistry: path.join(os.tmpdir(), "absent-registry.json") });
  assert.deepEqual(JSON.parse(fs.readFileSync(bare.context.serviceRegistry, "utf8")), EMPTY_SERVICE_REGISTRY);
  // Negative: the three whose prior existence means "this invocation is already used". If the
  // launcher ever pre-created one, every launch would be refused as a reused invocation.
  for (const name of ["owned-processes.json", "ready.json", "claimed.json"]) {
    assert.equal(fs.existsSync(path.join(context.root, name)), false, `${name} must be the daemon's to publish`);
  }
});

test("an invocation directory cannot be minted twice", () => {
  const { context } = minted();
  writeInstanceContext(context);
  assert.throws(() => writeInstanceContext(context), /EEXIST/);
});

test("the daemon environment leaves advertising to the host, and the agent's own profile alone", () => {
  const { context } = minted();
  const base = { PATH: "/usr/bin", HOME: "/home/steven", APPDATA: "C:/Users/x/AppData/Roaming" };
  const env = dedicatedDaemonEnv(base, context);
  // ADVERTISING IS THE HOST'S SETTING NOW. Forcing it off made the instance describe no runtimes and
  // no terminal, so the service saw a host that could run nothing and the dashboard showed no
  // environment online. The instance context binds a lifetime; it does not decide this.
  assert.equal("AIFY_ADVERTISE" in env, false, "the instance still overrides the host's advertising");
  assert.equal(env.AIFY_HERDR_INVOCATION, context.invocation);
  // Redirecting these would reach every shell, wrapper and agent started under this Herdr.
  assert.equal(env.HOME, base.HOME);
  assert.equal(env.APPDATA, base.APPDATA);
});

// ── The agreement, against aify-env's real reader ────────────────────────────────────────────────

const envReader = await (async () => {
  const file = path.join(ENV_REPO, "lib", "instance-context.mjs");
  if (sourceSkip) return null;
  return import(pathToFileURL(file).href);
})();

test("aify-env's REAL reader accepts the context this repo mints", { skip: sourceSkip }, () => {
  const { context, contextFile } = minted();
  writeInstanceContext(context);
  const read = envReader.readInstanceContext(contextFile);
  assert.deepEqual({ ...read }, { ...context }, "the daemon read back something other than what we wrote");
});

test("and refuses each thing it is supposed to be watching", { skip: sourceSkip }, () => {
  const refusals = {
    // Drive each control by breaking exactly what it guards.
    "an extra field": c => ({ ...c, extra: 1 }),
    "a missing field": c => { const { profileRef, ...rest } = c; return rest; },
    "a future version": c => ({ ...c, version: 2 }),
    "a scope that does not match the invocation": c => ({ ...c, scope: "herdr-somebody-else" }),
    "takeover that is not a refusal": c => ({ ...c, takeover: "allow" }),
    "recovery that is not none": c => ({ ...c, recovery: "restore" }),
    "a shared process record": c => ({ ...c, processRecord: path.join(c.root, "..", "..", "env-processes.json") }),
    "an endpoint this platform does not spell that way": c => ({ ...c, ownerEndpoint: "/tmp/somebody-elses.sock" }),
  };
  for (const [what, break_] of Object.entries(refusals)) {
    const { context, contextFile } = minted();
    fs.mkdirSync(context.root, { recursive: true });
    fs.writeFileSync(context.serviceRegistry, JSON.stringify(EMPTY_SERVICE_REGISTRY));
    fs.writeFileSync(contextFile, JSON.stringify(break_(context)));
    assert.throws(
      () => envReader.readInstanceContext(contextFile),
      /instance_context:/,
      `the daemon accepted ${what}`,
    );
  }
});

test("an invocation the daemon has already used cannot be handed back to it", { skip: sourceSkip }, () => {
  const { context, contextFile } = minted();
  writeInstanceContext(context);
  // Positive control first: this exact context is good right now.
  assert.ok(envReader.readInstanceContext(contextFile));
  // A readiness receipt is what the daemon publishes when it boots. Its presence is how a second
  // boot in the same invocation is refused — the no-resurrection rule, enforced by the filesystem.
  fs.writeFileSync(context.readinessEndpoint, "{}\n");
  assert.throws(() => envReader.readInstanceContext(contextFile), /already used/);
});
