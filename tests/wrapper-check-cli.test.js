#!/usr/bin/env node
// The staleness check, run the way somebody runs it.
//
// The verdict logic is unit-tested next door. What is only reachable here is the wiring, and one
// property that is easy to lose in a refactor: THIS MUST NOT EXECUTE A LAUNCHER. A launcher built
// before the harness contract does not know `--check` and forwards it to the runtime, so a checker
// that asks instead of reads starts an agent — which is how a four-second probe once superseded a live
// environment bridge and reaped a managed fleet.
//
// So one test plants a launcher that would leave a sentinel file if it ever ran, and requires the
// sentinel not to exist afterwards.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.join(HERE, "..", "bin", "aify-wrapper-check.mjs");
const INSTALL = path.join(HERE, "..", "install.sh");
const NOWHERE = "http://127.0.0.2:1";

const registryFor = (services) => JSON.stringify({ version: 1, services });

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aify-check-"));
  const dest = path.join(dir, "bin");
  // Explicit rather than using mkdirSync's return value, which is the first directory it CREATED and
  // is undefined when the path already exists -- a cleverness that silently pointed this whole file at
  // the wrong directory and reported "no launchers found" for every case.
  fs.mkdirSync(dest, { recursive: true });
  return {
    dir,
    dest,
    registry: path.join(dir, "services.json"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const runCheck = (w, extra = []) => spawnSync(
  process.execPath,
  [CHECK, "--dest", w.dest, "--registry", w.registry, "--json", ...extra],
  { encoding: "utf8", timeout: 60_000 },
);

/** Render a real launcher against a given registry, which is what makes this end to end. */
function install(w, registryJson) {
  fs.writeFileSync(w.registry, registryJson);
  const res = spawnSync("bash", [
    INSTALL, "--client", "claude", "--no-own-service",
    "--render-only", w.dest, "--registry", w.registry,
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
}

test("a launcher installed against the CURRENT registry reads as current", () => {
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    const report = JSON.parse(runCheck(w).stdout);
    assert.equal(report.ok, true, report.summary);
    assert.deepEqual(report.current.map((r) => r.name), ["claude-aify"]);
  } finally {
    w.cleanup();
  }
});

test("registering another service afterwards makes the launcher STALE", () => {
  // The case the fingerprint exists for, end to end: install, then the world changes underneath.
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    fs.writeFileSync(w.registry, registryFor({
      "aify-comms": { endpoint: NOWHERE, mcp: [] },
      "aify-graph": { endpoint: "http://127.0.0.2:2", mcp: [] },
    }));

    const report = JSON.parse(runCheck(w).stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(report.stale.map((r) => r.name), ["claude-aify"]);
    assert.notEqual(report.stale[0].installed, report.stale[0].expected);
    assert.match(report.summary, /reinstall/i);
  } finally {
    w.cleanup();
  }
});

test("--strict exits 1 on a stale launcher, and 0 when everything is current", () => {
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    assert.equal(runCheck(w, ["--strict"]).status, 0);

    fs.writeFileSync(w.registry, registryFor({ other: { endpoint: NOWHERE, mcp: [] } }));
    assert.equal(runCheck(w, ["--strict"]).status, 1);
  } finally {
    w.cleanup();
  }
});

test("a stack record that is refused fails a host whose launchers are all current", () => {
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    const stack = path.join(w.dir, "stack");
    fs.mkdirSync(stack);
    fs.writeFileSync(path.join(stack, "stack.json"), "{");
    const res = runCheck(w, ["--strict", "--stack", stack]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.deepEqual([report.ok, report.current.map((r) => r.name)], [false, ["claude-aify"]]);
    assert.match(report.summary, /1 current; stack commands: 1 failed/);
  } finally {
    w.cleanup();
  }
});

test("this package's own command herdr-aify is not judged as a launcher", () => {
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    fs.writeFileSync(path.join(w.dest, "herdr-aify"), "#!/bin/sh\n");
    const report = JSON.parse(runCheck(w).stdout);
    assert.deepEqual([report.ok, report.unknown], [true, []], report.summary);
  } finally {
    w.cleanup();
  }
});

test("IT DOES NOT EXECUTE THE LAUNCHER", () => {
  // The property worth a test of its own. A pre-contract wrapper forwards --check to the runtime, so a
  // checker that asks instead of reads starts an agent.
  const w = workspace();
  try {
    const sentinel = path.join(w.dir, "IT-RAN");
    fs.writeFileSync(path.join(w.dest, "trap-aify"), [
      "#!/bin/bash",
      `touch "${sentinel.split(String.fromCharCode(92)).join("/")}"`,
      'HARNESS_REGISTRY_FINGERPRINT="whatever"',
      "",
    ].join(String.fromCharCode(10)));
    fs.chmodSync(path.join(w.dest, "trap-aify"), 0o755);
    fs.writeFileSync(w.registry, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));

    runCheck(w);
    assert.equal(fs.existsSync(sentinel), false, "the checker executed a launcher");
  } finally {
    w.cleanup();
  }
});

test("a host with NO launchers is not reported as fine", () => {
  // Nothing installed means nothing verified, and this family of checks exists to stop that reading as
  // a pass.
  const w = workspace();
  try {
    fs.writeFileSync(w.registry, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    const report = JSON.parse(runCheck(w).stdout);
    assert.equal(report.ok, false);
    assert.match(report.summary, /no launchers/i);
  } finally {
    w.cleanup();
  }
});

test("a launcher with no fingerprint is UNREADABLE, not current", () => {
  const w = workspace();
  try {
    fs.writeFileSync(path.join(w.dest, "old-aify"), '#!/bin/bash\nHARNESS_WRAPPER_VERSION="0.5.7"\n');
    fs.writeFileSync(w.registry, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    const report = JSON.parse(runCheck(w).stdout);
    assert.deepEqual(report.unknown.map((r) => r.name), ["old-aify"]);
    assert.equal(report.ok, false);
  } finally {
    w.cleanup();
  }
});

test("an UNUSABLE registry refuses rather than calling every launcher stale", () => {
  // Comparing against a guess would blame the launchers and hide the real problem, which is the file.
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    fs.writeFileSync(w.registry, "{not json");
    const res = runCheck(w, ["--strict"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /registry/i);
    assert.doesNotMatch(res.stdout, /STALE/, "it blamed the launchers for a broken registry");
  } finally {
    w.cleanup();
  }
});

test("--json answers in JSON when it refuses, too", () => {
  // A refusal used to go to stderr only, so a `--json` reader got an empty stdout and an exit of 0 and
  // could not tell a refusal from a crash. The exit contract is unchanged: only --strict exits 1.
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    fs.writeFileSync(w.registry, "{not json");
    for (const [extra, status] of [[[], 0], [["--strict"], 1]]) {
      const res = runCheck(w, extra);
      assert.equal(res.status, status, `${extra}: ${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.match(report.summary, /registry .* is not usable/);
      assert.ok(report.errors.some((e) => /not valid JSON/.test(e)), JSON.stringify(report.errors));
      assert.deepEqual([report.current, report.stale, report.unknown], [[], [], []]);
    }

    const missing = spawnSync(
      process.execPath,
      [CHECK, "--dest", path.join(w.dir, "absent"), "--registry", w.registry, "--json"],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(missing.status, 0, missing.stderr);
    const report = JSON.parse(missing.stdout);
    assert.equal(report.ok, false);
    assert.match(report.summary, /cannot read .*absent/);
  } finally {
    w.cleanup();
  }
});

/** 2000 services that are not objects: one error each, a report of about 100 KB. */
const registryWithManyErrors = () => registryFor(
  Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`s${String(i).padStart(4, "0")}`, 1])),
);

/**
 * Run the check with its stdout read through a pipe whose reader is held for a while before draining.
 *
 * The `data` listener is attached BEFORE the pause: a child's stream with no listener is drained and
 * discarded by Node when the child exits, which once made this helper report an empty stdout for any checker.
 * On Windows a child's stdout pipe is synchronous (node 22.20, measured: 20 MiB then process.exit(0), through
 * a reader held 500 ms, arrived whole), so here this is a healthy control; the asynchronous-stdout test below
 * is the one that fails an early exit on every platform.
 */
function runHeld(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHECK, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => { stdout += text; });
    child.stdout.pause();
    child.stderr.resume();
    setTimeout(() => child.stdout.resume(), 500);
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

test("a LARGE refusal arrives whole through a pipe held before draining, in both exit modes", async () => {
  const w = workspace();
  try {
    fs.writeFileSync(w.registry, registryWithManyErrors());
    for (const [extra, status] of [[[], 0], [["--strict"], 1]]) {
      const res = await runHeld(["--dest", w.dest, "--registry", w.registry, "--json", ...extra]);
      assert.equal(res.status, status, String(extra));
      const report = JSON.parse(res.stdout);
      assert.equal(report.errors.length, 2000, String(extra));
      assert.equal(report.ok, false);
    }
  } finally {
    w.cleanup();
  }
});

test("the report outlives an ASYNCHRONOUS stdout: refusal and result, in both exit modes", () => {
  // On POSIX a pipe is asynchronous, and process.exit() straight after the write cuts the report off.
  // Windows pipes are synchronous, so the preload makes stdout asynchronous on every platform; a
  // process.exit() after the write then loses the report here as it would on Linux (review of 87cf786).
  const w = workspace();
  try {
    install(w, registryFor({ "aify-comms": { endpoint: NOWHERE, mcp: [] } }));
    const preload = new URL("./async-stdout.mjs", import.meta.url).href;
    const run = (extra) => spawnSync(
      process.execPath,
      ["--import", preload, CHECK, "--dest", w.dest, "--registry", w.registry, "--json", ...extra],
      { encoding: "utf8", timeout: 60_000 },
    );

    for (const [extra, status] of [[[], 0], [["--strict"], 0]]) {
      const res = run(extra);
      assert.equal(res.status, status, `result ${extra}: ${res.stderr}`);
      assert.deepEqual(JSON.parse(res.stdout).current.map((r) => r.name), ["claude-aify"], `result ${extra}`);
    }

    fs.writeFileSync(w.registry, registryWithManyErrors());
    for (const [extra, status] of [[[], 0], [["--strict"], 1]]) {
      const res = run(extra);
      assert.equal(res.status, status, `refusal ${extra}: ${res.stderr.slice(0, 200)}`);
      assert.equal(JSON.parse(res.stdout).errors.length, 2000, `refusal ${extra}`);
    }
  } finally {
    w.cleanup();
  }
});

test("CONTRACT: the checker and the installer agree on where launchers go", () => {
  // The first version of this read the machine's real ~/.local/bin and failed on any host that had
  // never run an install -- a public repo whose suite only passes on the author's laptop is broken,
  // not covered. And it was proving the wrong thing: the other tests here already render real launchers
  // through install.sh and find them, so the discovery glob is covered.
  //
  // What is NOT covered by those is the DEFAULT. The checker looks in one place by default and the
  // installer writes to one place by default, and nothing made them agree -- so either could move and
  // every test here would stay green while the check reported "no launchers found" on a real host.
  const installer = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  const checker = readFileSync(new URL("../bin/aify-wrapper-check.mjs", import.meta.url), "utf8");

  // Both express it as HOME plus .local/bin; compare the parts rather than a rendered path, which
  // would just be this machine's home directory again.
  // Plain substring checks rather than regexes: both needles contain characters a regex would need
  // escaped, and an escaped backslash written through a shell has been eaten repeatedly in this work.
  assert.ok(
    installer.includes('DEST="$HOME/.local/bin"'),
    "install.sh no longer defaults to ~/.local/bin; the checker will look in the wrong place",
  );
  assert.ok(
    checker.includes('homedir(), ".local", "bin"'),
    "the checker no longer defaults to ~/.local/bin; it will miss what install.sh writes",
  );
});
