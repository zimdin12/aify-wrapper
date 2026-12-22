// A hermes gateway is ready only when its socket opens, and a start that cannot serve says why at once (0.9.10: the
// start moved here from the comms bridge). Driven against a fake hermes: spawn and socket are stand-ins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { bootFailure, ownerEnv, startGateway } from '../lib/hermes-gateway-start.mjs';

const TOKEN = 'tok-123';
// Nothing listens: the gateway and its socket are fakes; the port is only what the start is told.
const PORT = 9341;

/**
 * A fake hermes. `serves` is when its socket starts answering (false: never), `accepts` the token it takes: the preset
 * HERMES_DASHBOARD_SESSION_TOKEN, as hermes does, unless named; `anyToken` takes every one. A refusal ends as `refusal`
 * says; `holds` answers nothing.
 */
function fakeHermes(t, { serves = 0, accepts = null, anyToken = false, refusal = 'error', holds = false, onProbe = () => {}, writes = '', exitWith = null } = {}) {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aify-gateway-'));
  t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));
  const calls = [], sockets = [];
  let started = null;
  let preset = null;
  const spawn = (cmd, args, options) => {
    preset = options.env.HERMES_DASHBOARD_SESSION_TOKEN;
    calls.push({ cmd, args, options });
    if (writes) fs.writeSync(options.stdio[2], writes);
    const child = new EventEmitter();
    child.pid = 4242;
    child.unref = () => {};
    started = Date.now();
    if (exitWith !== null) setImmediate(() => child.emit('exit', exitWith, null));
    return child;
  };
  class WebSocketImpl {
    #listeners = {};
    constructor(url) {
      onProbe();
      const serving = serves !== false && started !== null && Date.now() - started >= serves;
      const takes = serving && (anyToken || url === `ws://127.0.0.1:${PORT}/api/ws?token=${accepts ?? preset}`);
      this.token = new URL(url).searchParams.get('token');
      sockets.push(this);
      if (!holds) setImmediate(() => this.say(takes ? 'open' : refusal));
    }
    say(name) { this.#listeners[name]?.(); }
    addEventListener(name, listener) { this.#listeners[name] = listener; }
    close() { this.closed = true; }
  }
  return { logDir, calls, sockets, spawn, WebSocketImpl };
}

for (const platform of ['linux', 'win32']) test(`READY WHEN THE SOCKET OPENS (${platform}): the start answers the socket url, tied to the agent and not to this process`, async (t) => {
  const h = fakeHermes(t, { serves: 30 });
  const spawned = [];
  // The agent's aify-env binding rides through whole, with no allowlist: hermes' plugins in the gateway post its
  // turns to aify-env with it (moved from comms' agent-state-event test, G5).
  const binding = { AIFY_ENV_URL: 'http://127.0.0.1:9', AIFY_ENV_INSTANCE: 'test', AIFY_LIFETIME: 'L', AIFY_AGENT_ID: 'pc-other-agent' };
  const ready = await startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, env: { PATH: 'x', HERMES_PARENT_NONCE: 'inherited', ...binding },
    platform, token: TOKEN, onSpawn: (pid) => spawned.push(pid), spawn: h.spawn, WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 });
  assert.deepEqual(ready, { port: PORT, token: TOKEN, wsUrl: `ws://127.0.0.1:${PORT}/api/ws?token=${TOKEN}`, pid: 4242 });
  const [{ cmd, args, options }] = h.calls;
  const gateway = ['hermes', 'dashboard', '--port', String(PORT), '--host', '127.0.0.1', '--no-open', '--skip-build'];
  if (platform === 'linux') assert.deepEqual([cmd, ...args], gateway);
  else {
    // aify-env and its doctor know a gateway by `hermes`, `dashboard` and the port in its command line.
    assert.deepEqual([cmd, path.basename(args[0]), ...args.slice(1)], [process.execPath, 'aify-hidden-console.mjs', ...gateway]);
    assert.ok(fs.existsSync(args[0]), 'the keeper is where the start says');
  }
  assert.equal(options.detached, true, 'an aify-env restart must not end it');
  assert.equal(options.env.HERMES_PARENT_PID, '777', "hermes' watchdog ends it with its agent");
  assert.equal(options.env.HERMES_PARENT_NONCE, '', 'an inherited nonce describes some other parent');
  assert.equal(options.env.HERMES_YOLO_MODE, '1');
  for (const [name, value] of Object.entries({ PATH: 'x', ...binding })) assert.equal(options.env[name], value, name);
  assert.equal(options.env.HERMES_DASHBOARD_SESSION_TOKEN, TOKEN, 'hermes serves the token the launcher minted');
  assert.equal(options.env.AIFY_HERMES_GATEWAY_URL, ready.wsUrl, "the gateway's MCP servers read its address from its own environment");
  assert.equal(options.env.AIFY_HERMES_GATEWAY_TOKEN, TOKEN);
  assert.deepEqual(spawned, [4242]);
});

test('A GATEWAY THAT REFUSES OUR TOKEN IS NEVER READY, however its refusal ends: its MCP servers would hold a wrong address', async (t) => {
  for (const refusal of ['error', 'close']) {
    const h = fakeHermes(t, { accepts: 'not-the-preset', refusal, writes: 'serving\n' });
    await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
      WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 60, intervalMs: 5 }), (error) => {
      assert.match(error.message, /did not serve within 60 ms: \/api\/ws on port 9341 did not open with the token .*; it last wrote: serving/, refusal);
      assert.doesNotMatch(error.message, /token=/);
      return true;
    });
    assert.ok(h.sockets.length > 1, `${refusal}: it was asked again until the deadline`);
  }
});

test('A LONG WAIT SAYS ONCE WHAT IT WAITS FOR, without the token', async (t) => {
  const h = fakeHermes(t, { accepts: 'not-the-preset', writes: 'serving on ?token=s3cret\n' }), notes = [];
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn, token: TOKEN, WebSocketImpl: h.WebSocketImpl,
    readyTimeoutMs: 1500, intervalMs: 1, note: (line) => notes.push(line) }), /did not serve/);
  assert.ok(h.sockets.length > 25, `control: only ${h.sockets.length} attempts were made`);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /still waiting for the hermes gateway on port 9341, .*\/api\/ws on port 9341 did not open with the token this gateway was started with; it last wrote: serving on \?token=<redacted>/);
});

test('A PROGRAM THAT TAKES ANY TOKEN IS REFUSED AT ONCE: it is not the gateway this launch started', async (t) => {
  const h = fakeHermes(t, { anyToken: true });
  const started = Date.now();
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn, token: TOKEN, readyTimeoutMs: 20_000,
    WebSocketImpl: h.WebSocketImpl, intervalMs: 5 }), /another program answers on port 9341: it opens \/api\/ws for any token/);
  assert.ok(Date.now() - started < 5000, 'the deadline was not waited out');
  // CONTROL: a real gateway is asked the same two questions, and every probe socket is closed.
  const real = fakeHermes(t);
  await startGateway({ port: PORT, ownerPid: 777, logDir: real.logDir, spawn: real.spawn, token: TOKEN, WebSocketImpl: real.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 });
  assert.equal(real.sockets.length, 2);
  assert.equal(real.sockets[0].token, TOKEN);
  assert.notEqual(real.sockets[1].token, TOKEN);
  assert.ok(real.sockets.every((socket) => socket.closed), 'a probe never lingers as a session');
});

test('A MINTED TOKEN is fresh per start and safe in a url', async (t) => {
  const h = fakeHermes(t);
  const run = () => startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
    WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 });
  const [a, b] = [await run(), await run()];
  assert.notEqual(a.token, b.token);
  assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
});

test('A SLOW BOOT IS WAITED FOR: a gateway that serves after two minutes is ready; a set limit still refuses it', async (t) => {
  // Boots took 57.6-71.9 s in the field, and a first one can install hermes' TUI dependencies; a 60 s readiness
  // timer once failed every one of them (moved from comms' a-batch-keeps-waiting-for-slow-gateways). The clock is
  // simulated: each probe costs ten seconds of it.
  let clock = 0;
  t.mock.method(Date, 'now', () => clock);
  const slow = { serves: 130_000, onProbe: () => { clock += 10_000; } };
  const h = fakeHermes(t, slow), notes = [];
  const ready = await startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
    WebSocketImpl: h.WebSocketImpl, note: (line) => notes.push(line), intervalMs: 0 });
  assert.equal(ready.port, PORT);
  assert.deepEqual(notes, [], 'a gateway that needs a few attempts says nothing');
  clock = 0;
  const limited = fakeHermes(t, slow);
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: limited.logDir, spawn: limited.spawn,
    WebSocketImpl: limited.WebSocketImpl, readyTimeoutMs: 60_000, intervalMs: 0 }),
  /did not serve within 60000 ms/, 'CONTROL: the same boot under a 60 s limit');
});

test('A SOCKET THAT NEVER ANSWERS ENDS AT THE DEADLINE, and one that opens after it is not ready', async (t) => {
  // Checked only between attempts, the deadline never fired while a probe was pending: a gateway that accepted the
  // request and never answered held the launcher (review of da073ab, A3).
  const h = fakeHermes(t, { holds: true });
  const started = Date.now();
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn, token: TOKEN,
    WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 50, intervalMs: 5 }), /did not serve within 50 ms/);
  assert.ok(Date.now() - started < 4000, "ended near its deadline, before the probe's own limit");
  h.sockets[0].say('open'); // the late answer lands on a start that already refused, and changes nothing
  assert.equal(h.sockets[0].closed, true, 'and its socket is closed, so it never lingers as a session');
});

test('AN EXIT BEFORE SERVING refuses at once with its last line, and its token never leaves', async (t) => {
  const h = fakeHermes(t, { serves: false, exitWith: 1, writes: 'starting on token=s3cret\nOSError: [Errno 98] address in use token=s3cret\n' });
  const started = Date.now();
  const spawned = [];
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
    onSpawn: (pid) => spawned.push(pid), WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 }), (error) => {
    assert.match(error.message, /exited before it served: exit 1; it last wrote: OSError: \[Errno 98\] address in use token=<redacted>/);
    assert.doesNotMatch(error.message, /s3cret/);
    return true;
  });
  assert.ok(Date.now() - started < 5000, 'the ten-minute deadline was not waited out');
  assert.deepEqual(spawned, [4242], 'a gateway that never served joined the lease all the same');
});

test("A PREVIOUS BOOT'S FAILURE does not end this one: the log is started fresh", async (t) => {
  // An appended log let a prior failure's signature end a fixed relaunch at once (comms #237).
  const h = fakeHermes(t, { serves: 30 });
  fs.writeFileSync(path.join(h.logDir, `hermes-gateway-${PORT}.log`), 'Installing TUI dependencies...\nnpm error Missing script: "build"\n');
  const ready = await startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
    WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 });
  assert.equal(ready.port, PORT);
});

test('THE KNOWN BOOT FAILURE refuses at once, before the deadline', async (t) => {
  const h = fakeHermes(t, { serves: false, writes: 'Installing TUI dependencies...\nnpm error Missing script: "build"\n' });
  await assert.rejects(startGateway({ port: PORT, ownerPid: 777, logDir: h.logDir, spawn: h.spawn,
    WebSocketImpl: h.WebSocketImpl, readyTimeoutMs: 10_000, intervalMs: 5 }), /TUI dependency build failed/);
  assert.equal(bootFailure('dashboard listening on 127.0.0.1:9341'), '', 'CONTROL: an ordinary boot line is no failure');
});

test('NO LAUNCHER PID, NO OWNER: nothing is set rather than a wrong parent', () => {
  for (const pid of [undefined, 0, -1, 'x', 1.5]) assert.deepEqual(ownerEnv(pid), {}, String(pid));
  assert.deepEqual(ownerEnv(12), { HERMES_PARENT_PID: '12', HERMES_PARENT_START_MARKER: '', HERMES_PARENT_NONCE: '' });
});
