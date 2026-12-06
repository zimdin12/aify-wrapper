import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { writeProfileOwner } from "../lib/herdr-owner.mjs";
import { socketProfileRoot } from "./herdr-socket-fixture.mjs";

const invocation = "11111111-1111-4111-8111-111111111111";
const entry = fileURLToPath(new URL("../bin/herdr-aify.mjs", import.meta.url));
const preload = `data:text/javascript,${encodeURIComponent(`
  import net from 'node:net';
  import cp from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  net.connect = () => { throw new Error('unexpected owner socket probe'); };
  cp.spawnSync = () => {
    process.stderr.write('HERDR_PROBE\\n');
    return { status: 1, stderr: '{"error":{"code":"server_not_running"}}' };
  };
  syncBuiltinESMExports();
`)}`;

function recordedInvocation({ overlong }) {
  const temp = socketProfileRoot();
  const home = overlong ? path.join(temp, "x".repeat(80)) : temp;
  const profileRoot = path.join(home, ".aify", "herdr");
  const dir = path.join(profileRoot, "invocations", invocation);
  fs.mkdirSync(dir, { recursive: true });
  const receipt = path.join(dir, "ready.json");
  fs.writeFileSync(receipt, "recorded receipt\n");
  const ownerFile = writeProfileOwner(profileRoot, {
    invocation, ownerEndpoint: path.join(dir, "owner.sock"), pid: 1,
  });
  return { home, dir, receipt, ownerFile };
}

function command(argv, home) {
  return spawnSync(process.execPath, ["--import", preload, entry, ...argv], {
    env: { HOME: home, USERPROFILE: home, HERDR_BIN_PATH: "herdr-test-never-runs" },
    encoding: "utf8", timeout: 5000,
  });
}

// Status and dedicated stop must use readProfileOwner without challenging the owner on disk.
for (const argv of [["--status"], ["--prune"], ["env", "--stop"]]) {
  test(`${argv.join(" ")} names the overlong record and says how to recover without probing`, {
    skip: process.platform === "win32",
  }, () => {
    const { home, dir, ownerFile, receipt } = recordedInvocation({ overlong: true });
    const before = [ownerFile, receipt].map(file => fs.readFileSync(file, "utf8"));
    const result = command(argv, home);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /unexpected owner socket probe|HERDR_PROBE/);
    const record = argv.includes("--prune") ? dir : ownerFile;
    assert.ok(result.stderr.includes(JSON.stringify(record)), result.stderr);
    assert.ok(result.stderr.includes(invocation), result.stderr);
    const bytes = Buffer.byteLength(path.join(dir, "herdr-tui.sock"));
    assert.ok(result.stderr.includes(`herdr-tui.sock, ${bytes} bytes`), result.stderr);
    assert.match(result.stderr, /Stop that Herdr from the shell that started it/);
    assert.match(result.stderr, /move the (?:record file|invocation directory) out of the profile only after confirming that Herdr is not running/);
    assert.deepEqual([ownerFile, receipt].map(file => fs.readFileSync(file, "utf8")), before);

    const control = recordedInvocation({ overlong: false });
    const valid = command(argv, control.home);
    assert.ifError(valid.error);
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stderr, /HERDR_PROBE/, "control: the probe detector did not see a valid path");
  });
}
