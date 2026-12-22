// Starting one agent's hermes gateway host and proving it serves (0.9.10: moved here from the comms bridge's
// mcp/stdio/hermes-gateway.mjs `ensureGatewayHost`, whose incident history the comments below keep).
//
// THE LAUNCHER STARTS IT because the gateway is where the agent works: hermes runs the agent's tools in it, and the MCP
// servers it starts (comms' bridge among them) read the agent's id from its environment. So it starts from the
// launcher's environment and folder, here, and never from a daemon's.
//
// A gateway is `hermes dashboard` on the agent's port. It serves a `/api/ws` WebSocket that the agent's visible TUI and
// comms' delivery loop both attach to. It is READY when that socket opens with the token it was started with and
// refuses another: a socket that opens for any token is some other program's. Its index page is not asked. On 2026-06-04
// one served the page while `/api/ws` closed (4403), and since Hermes 1.0.1 the page carries no token, so a start that
// looked for one there waited out its ten minutes.
//
// THE GATEWAY BELONGS TO ITS AGENT, NOT TO THIS PROCESS. It is spawned detached with `HERMES_PARENT_PID` set to the
// agent's launcher, so hermes' own parent-death watchdog ends it with the agent and an aify-env restart leaves it
// alone (hermes_cli/web_server_lifecycle.py `_start_parent_death_watchdog`). `hermes update` also records that pid as
// the spawner, so it no longer stops and relaunches a gateway whose agent lives (2026-09-15, elevated). PID ONLY:
// hermes treats a start-marker mismatch as conclusive, so an inherited marker or nonce is blanked.
//
// THE LAUNCHER MINTS THE TOKEN, so the gateway's own environment already holds its address: hermes serves a preset
// HERMES_DASHBOARD_SESSION_TOKEN (hermes_cli/web_server.py), and the MCP servers it starts read AIFY_HERMES_GATEWAY_URL
// and AIFY_HERMES_GATEWAY_TOKEN through their `${VAR}` config, as they read AIFY_AGENT_ID. A gateway that refuses
// this token is never ready: it is another one, or its MCP servers would hold a wrong address. (comms wrote a marker
// file for this until 0.9.10.)
//
// ON WINDOWS a keeper stands between (lib/hidden-console.mjs), so that what hermes starts opens no window on the desktop.
// The pid recorded here is the keeper's: its command line holds the gateway's, hermes runs under it, and it ends with it.
//
// EXPLICIT INPUTS: spawn and WebSocket are injected, so the tests drive a fake hermes. Nothing here records,
// reaps or picks a port: aify-env does, on /agents/:id/gateway (bin/aify-hermes-gateway.mjs asks it).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { withHiddenConsole } from './hidden-console.mjs';

const WS_VERIFY_MS = 5000;
// Readiness follows the child while its exit can be seen, with a ceiling for a child that hangs; a first boot can
// install hermes' TUI dependencies, which takes minutes.
const READY_OBSERVED_MS = 10 * 60 * 1000;
// Failed attempts before the start says once what it is waiting for: about five seconds of them.
const SAY_AFTER = 20;

/** PURE. `text` with every `token=` value replaced: any gateway text quoted out of here can carry its token. */
function redactTokens(text) {
  return String(text || '').replace(/token=[^&\s]*/g, 'token=<redacted>');
}

/** PURE. The last line a gateway wrote to its stderr log, redacted: why it never served, when it says so. */
function lastLogLine(text) {
  return redactTokens(String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop() || '');
}

/**
 * PURE. A boot that can never serve: hermes' "Installing TUI dependencies" npm step runs outside `--skip-build` and,
 * on upstream drift, dies `npm error Missing script: "build"` (2026-07-03). Seen, the start fails at once with this
 * reason instead of at its deadline.
 */
export function bootFailure(text) {
  const s = String(text || '');
  const failed = /Missing script:\s*["']build["']/i.test(s) || /TUI build failed/i.test(s)
    || (/Installing TUI dependencies/i.test(s) && /npm (?:error|ERR!)/i.test(s));
  return failed ? `hermes' TUI dependency build failed at boot (npm: Missing script "build"); repair or pin the hermes TUI build, then relaunch: ${lastLogLine(s)}` : '';
}

/** PURE. What makes the gateway end with its agent: see the header. Nothing without a launcher pid. */
export function ownerEnv(ownerPid) {
  const pid = Number(ownerPid);
  if (!Number.isInteger(pid) || pid <= 0) return {};
  return { HERMES_PARENT_PID: String(pid), HERMES_PARENT_START_MARKER: '', HERMES_PARENT_NONCE: '' };
}

const wsUrlFor = (port, token) => `ws://127.0.0.1:${port}/api/ws?token=${token}`;

/**
 * Whether `/api/ws` opens with `token`; hermes refuses a wrong one before it opens. A socket that says nothing in time is
 * thrown. The socket is closed at once, so it never lingers as a session.
 */
function opensWith(port, token, WebSocketImpl, timeoutMs = WS_VERIFY_MS) {
  return new Promise((resolve, reject) => {
    let socket;
    const answered = (opens) => { clearTimeout(timer); try { socket.close(); } catch {} resolve(opens); };
    const timer = setTimeout(() => { try { socket?.close(); } catch {} reject(new Error(`/api/ws on port ${port} did not answer within ${timeoutMs} ms`)); }, timeoutMs);
    try { socket = new WebSocketImpl(wsUrlFor(port, token)); }
    catch (error) { clearTimeout(timer); reject(error); return; }
    socket.addEventListener('open', () => answered(true));
    // Either one: a refused handshake can end in a close alone. After `open` both change nothing.
    for (const ended of ['error', 'close']) socket.addEventListener(ended, () => answered(false));
  });
}

/**
 * Start the agent's gateway on `port` and wait until its socket opens. Refuses, with the gateway's own last words,
 * when it exits first, cannot spawn, hits the known boot failure, or passes its deadline, and at once when a program that
 * takes any token answers on the port.
 * `onSpawn(pid)` runs as soon as the process exists, so a gateway that never serves is still the agent's to end.
 * @param {{port: number, ownerPid: number, logDir: string, hermesCmd?: string, env?: object, spawn?: Function,
 *          onSpawn?: Function, token?: string, WebSocketImpl?: Function,
 *          readyTimeoutMs?: number, intervalMs?: number, platform?: string, note?: Function}} input
 * @returns {Promise<{port: number, token: string, wsUrl: string, pid: number}>}
 */
export async function startGateway({ port, ownerPid, logDir, hermesCmd = 'hermes', env = process.env, spawn = nodeSpawn,
  onSpawn = () => {}, token = crypto.randomBytes(32).toString('base64url'), WebSocketImpl = globalThis.WebSocket, readyTimeoutMs = READY_OBSERVED_MS, intervalMs = 250, platform = process.platform,
  note = (line) => process.stderr.write(`[aify-hermes-gateway] ${line}\n`) }) {
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `hermes-gateway-${port}.log`);
  // A fresh log per start: the boot-failure check reads its tail, and a previous boot's failure must not end this one.
  const logFd = fs.openSync(logPath, 'w');
  let child;
  try {
    const [command, words] = withHiddenConsole(hermesCmd, ['dashboard', '--port', String(port), '--host', '127.0.0.1', '--no-open', '--skip-build'], { platform });
    child = spawn(command, words, {
      stdio: ['ignore', 'ignore', logFd], detached: true, windowsHide: true,
      // Unattended turns need no approval prompts (hermes freezes YOLO at import from this variable), and on hermes
      // builds before cae6b5486 `/api/ws` is served only with HERMES_DASHBOARD_TUI.
      env: { ...env, HERMES_YOLO_MODE: '1', HERMES_DASHBOARD_TUI: '1', ...ownerEnv(ownerPid),
        HERMES_DASHBOARD_SESSION_TOKEN: token, AIFY_HERMES_GATEWAY_URL: wsUrlFor(port, token), AIFY_HERMES_GATEWAY_TOKEN: token },
    });
  } finally { fs.closeSync(logFd); }
  child.unref?.();
  if (Number.isInteger(child.pid) && child.pid > 0) onSpawn(child.pid);
  const tail = () => { try { return fs.readFileSync(logPath, 'utf8').slice(-8192); } catch { return ''; } };
  const abort = new AbortController();
  const stop = (message) => { if (!abort.signal.aborted) abort.abort(new Error(message)); };
  // A detached spawn reports a missing binary asynchronously; unheard, it would end this process.
  child.on?.('error', (error) => stop(`hermes could not start for port ${port}: ${error?.code || 'spawn error'}`));
  child.on?.('exit', (code, signal) => stop(`the gateway on port ${port} exited before it served: exit ${code ?? signal ?? 'unknown'}`
    + (lastLogLine(tail()) ? `; it last wrote: ${lastLogLine(tail())}` : '')));
  let lastError = null, failures = 0;
  const deadlineAt = Date.now() + readyTimeoutMs;
  const why = () => redactTokens(lastError?.message || 'no answer yet') + (lastLogLine(tail()) ? `; it last wrote: ${lastLogLine(tail())}` : '');
  const late = () => stop(`the gateway on port ${port} did not serve within ${readyTimeoutMs} ms: ${why()}`);
  // ONE DEADLINE, TWO WATCHERS: checked between attempts, and a timer whose abort every await below races, because a
  // gateway that accepted a request and never answered held the launcher past it (review of da073ab, A3).
  const deadline = setTimeout(late, readyTimeoutMs);
  const aborted = new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }));
  aborted.catch(() => {});
  const untilAborted = (pending) => Promise.race([pending, aborted]);
  try {
    while (!abort.signal.aborted) {
      try {
        if (!await untilAborted(opensWith(port, token, WebSocketImpl))) {
          throw new Error(`/api/ws on port ${port} did not open with the token this gateway was started with`);
        }
        if (await untilAborted(opensWith(port, crypto.randomBytes(32).toString('base64url'), WebSocketImpl))) {
          stop(`another program answers on port ${port}: it opens /api/ws for any token`);
        }
        if (abort.signal.aborted) break;
        return { port, token, wsUrl: wsUrlFor(port, token), pid: child.pid };
      } catch (error) { if (!abort.signal.aborted) lastError = error; }
      failures += 1;
      if (failures === SAY_AFTER) note(`still waiting for the hermes gateway on port ${port}, for up to ${Math.round(readyTimeoutMs / 60_000)} minutes: ${why()}`);
      const failed = bootFailure(tail());
      if (failed) stop(failed);
      else if (Date.now() > deadlineAt) late();
      else await untilAborted(sleep(intervalMs)).catch(() => {});
    }
  } finally { clearTimeout(deadline); }
  throw abort.signal.reason;
}
