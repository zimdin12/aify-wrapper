// One `herdr-aify` invocation: an isolated Herdr, a dedicated aify-env in its first space, and a
// teardown that ends all of it. Since 0.8.6 leaving the session detaches; the teardown runs on a failed
// start, a signal before the instance is up, and when the server is gone. A detached instance is ended by
// `herdr-aify env --stop` (lib/herdr-stop.mjs), which asks its server to stop but has no backstop kill: the
// server's pid is this launcher's to know, and a pid read back later may name another process.
//
// THE PROMISE IS THE TEARDOWN, so that is what this class is built around. The operator's ruling:
// "Ending herdr-aify ends that Herdr instance, its env, and its workers. A new invocation starts
// without resurrecting the previous workers."
//
// HOW THE TEARDOWN ACTUALLY REACHES THE WORKERS, and it is not a process-tree walk. The dedicated
// aify-env runs in a PANE of this Herdr and its workers are its own children, so stopping this
// Herdr server ends the panes, which ends the env, which ends the workers. The tree kill below is a
// BACKSTOP for a server that will not stop, not the mechanism.
//
// IT IS NOT A WINDOWS JOB OBJECT. A real kill-on-close Job needs a native addon, and this package
// has no native dependency; that is a deliberate limit and it is stated rather than implied. What it
// buys instead is the no-resurrection guarantee, which is enforced by the filesystem: a fresh UUID
// per invocation, and a daemon that refuses a context whose receipts already exist. So a hard kill
// of this launcher can leave processes behind -- but it can never let the NEXT invocation adopt
// them, which is the half the operator asked for.
//
// EVERY PROCESS OPERATION IS INJECTED, so the sequence and the teardown can be judged by tests
// without starting a Herdr, a daemon, or an agent.

import fs from "node:fs";
import path from "node:path";

import { buildInstanceContext, dedicatedDaemonEnv, instancePaths, writeInstanceContext } from "./herdr-instance.mjs";
import { dedicatedEnvArgv, dedicatedHerdrConfig, herdrServerEnv, profilePaths } from "./herdr-profile.mjs";
import { serverAnswer } from "./herdr-cli.mjs";
import { replayCommand } from "./herdr-replay.mjs";
import { resolveOnPath } from "./path-lookup.mjs";

/** How long to wait for the dedicated Herdr to answer on its own socket before giving up. */
export const READY_TIMEOUT_MS = 20000;

/** How long the dedicated daemon gets to publish its readiness receipt. */
export const DAEMON_TIMEOUT_MS = 30000;
const POLL_MS = 250;

/** The phases, in order, so a failure can say which one it died in rather than just that it died. */
export const PHASES = Object.freeze(["mint", "serve", "ready", "space", "env", "daemon"]);

export class HerdrAifyInstance {
  #profileRoot;
  #invocation;
  #platform;
  #processes;
  #clock;
  #context;
  #lookup;
  #paths;
  #profile;
  #server = null;
  #serving = false;
  #stopped = false;

  /**
   * @param processes  { spawn, run, kill } — starting the server, calling the herdr CLI, last resort.
   * @param clock      { now, sleep } — so a readiness wait is a test that finishes, not one that waits.
   * @param lookup     resolves a command name on a given PATH, injected so no test depends on what
   *                   happens to be installed on the machine running it.
   */
  constructor({ profileRoot, invocation, platform = process.platform, processes, clock, lookup = resolveOnPath }) {
    this.#lookup = lookup;
    this.#profileRoot = profileRoot;
    this.#invocation = invocation;
    this.#platform = platform;
    this.#processes = processes;
    this.#clock = clock;
    this.#profile = profilePaths({ profileRoot, invocation, platform });
    this.#paths = instancePaths({ profileRoot, invocation, platform });
    this.#context = buildInstanceContext({ profileRoot, invocation, profileRef: "integrated", platform });
  }

  get invocation() {
    return this.#invocation;
  }

  get context() {
    return this.#context;
  }

  get profile() {
    return this.#profile;
  }

  get contextFile() {
    return path.join(this.#context.root, "instance.json");
  }

  /**
   * Resolves when the dedicated Herdr server goes away.
   *
   * AN ATTACHED LAUNCHER ENDS WHEN ITS SERVER DOES. Leaving the session detaches and leaves the server
   * running (0.8.6); ending the server -- `herdr-aify env --stop` from another shell, or a crash --
   * once left the launcher sitting on a promise that never resolves, in front of nothing.
   */
  whenServerExits() {
    const child = this.#server?.child;
    if (!child) return new Promise(() => {});
    if (this.#server.exited) return Promise.resolve();
    return new Promise(resolve => child.once("exit", () => resolve()));
  }

  /**
   * Put the Herdr TUI in the operator's terminal, attached to THIS instance.
   *
   * WITHOUT THIS THE COMMAND HAS NO FACE. `herdr server` is a headless daemon; the thing an operator
   * calls "Herdr" is the client that attaches to it, which is what a bare `herdr` runs. The first
   * version started the server, put aify-env in its first space, printed three lines and then waited
   * in front of a terminal where nothing had opened and nothing could be typed. It was doing exactly
   * what it was built to do, and what it was built to do was not the feature.
   *
   * THE CLIENT GETS THE SERVER'S OWN ENVIRONMENT, because that is what points it at this instance's
   * socket and XDG roots. A client resolving the default socket would attach to the operator's
   * ORDINARY Herdr -- the one thing this command must never touch.
   */
  attachTui({ env = {}, herdrBin = "herdr" } = {}) {
    return this.#processes.attach(herdrBin, [], { env: herdrServerEnv(env, this.#profile) });
  }

  /**
   * Bring the instance up, in the only order that is safe.
   *
   * MINT BEFORE SERVE. The context file is what makes the invocation single-use; writing it after
   * the server existed would leave a window in which a second launcher could mint the same one.
   *
   * SPACE BEFORE ENV. The env must land in a pane of THIS Herdr, so the pane has to exist first —
   * and if it cannot be made, nothing has been started that would need collecting.
   */
  async start({ env = {}, herdrBin = "herdr", envBin = "aify-env", io = fs, withEnv = true, pluginDir = null } = {}) {
    writeInstanceContext(this.#context, { io });

    // SEED THE PROFILE BEFORE THE SERVER READS IT. A fresh profile means Herdr's first-launch flow —
    // two pages needing a keypress each — stood between the operator and the thing they ran. Writing
    // Herdr's own one-line state first skips it, and a failure here must never fail a launch: an
    // unexpected onboarding screen is an annoyance, and refusing to start is not.
    try {
      const config = dedicatedHerdrConfig(this.#profile);
      io.mkdirSync(path.dirname(config.file), { recursive: true });
      io.writeFileSync(config.file, config.contents, { flag: "wx" });
    } catch {
      // Already there, or unwritable. Either way the instance still starts.
    }

    // THE DAEMON'S ENVIRONMENT GOES ON THE SERVER, NOT ON THE CLI CALL. `pane run` TYPES a command
    // into a shell that already exists, so environment handed to the `herdr` process never reaches
    // it. Measured: the dedicated aify-env refused with `instance_context: advertisement must be
    // explicitly disabled` because AIFY_ADVERTISE=0 was set on the CLI invocation and not on the
    // pane. A dedicated Herdr's whole subtree should never advertise anyway, so this is where it
    // belonged.
    const serverEnv = dedicatedDaemonEnv(herdrServerEnv(env, this.#profile), this.#context);
    // INDEPENDENT, as the resident's server is: leaving the session detaches (0.8.6), so this server must outlive
    // the launcher and its console. On Windows a plain child shares the console and dies when the terminal closes.
    this.#server = this.#processes.spawn(herdrBin, ["server"], { env: serverEnv, independent: true });

    // WAITED FOR, NOT READ SYNCHRONOUSLY. `child.on("error")` fires on a LATER tick, so reading a
    // `failed` flag straight after spawn always saw false — and for a missing binary the child emits
    // `error` and `close` but never `exit`, so the readiness loop's own early-out never fired either.
    // A missing `herdr` was therefore reported as "not ready within 20000ms", twenty seconds after
    // the fact, when the truth was that it is not installed.
    const launched = await this.#settled(this.#server);
    if (!launched.ok) return this.#failed("serve", launched.error);
    this.#serving = true;

    const ready = await this.#waitForReady({ herdrBin, serverEnv });
    if (!ready.ok) return this.#failed("ready", ready.error);

    // THE WRAPPER PLUGIN, LINKED INTO THIS PROFILE RATHER THAN THE OPERATOR'S. The plugin an operator
    // links once with `aify-herdr-pane install` lives in their ORDINARY Herdr's config root, and this
    // instance deliberately has its own — so without this, a `claude-aify` started in here claims no
    // pane and is restored by nothing. Best-effort: an instance that came up is worth having even if
    // the plugin did not link, and the failure is reported rather than fatal.
    if (pluginDir) {
      const linked = this.#processes.run(herdrBin, ["plugin", "link", pluginDir], { env: serverEnv });
      this.pluginLinked = Boolean(linked.ok);
      this.pluginError = linked.ok ? "" : String(linked.error || "plugin link refused");
    }

    // WITHOUT AN ENV, THIS IS DONE. The operator's split: `herdr-aify` on its own is an isolated Herdr
    // with wrapper support, for RESIDENT sessions -- a place `claude-aify` runs and is restored --
    // and `herdr-aify env` is the one that also runs a dedicated aify-env for managed work. Starting
    // a daemon nobody asked for is not a smaller mistake than failing to start one.
    if (!withEnv) return Object.freeze({ ok: true, phase: null, error: null, paneId: null, withEnv: false });

    const space = this.#processes.run(herdrBin, ["workspace", "create", "--label", "aify-env"], { env: serverEnv });
    if (!space.ok) return this.#failed("space", space.error || "could not create the first space");

    // The daemon gets the ISOLATED env's advertisement rules: it is Herdr's own child and is meant
    // to live and die with this instance.
    // THE BINARY IS LOOKED FOR BEFORE THE PANE IS TOLD TO RUN IT, on the PATH the pane will use.
    // `pane run` types a command into a shell and answers ok whether or not that command exists, so
    // an `aify-env` that is not installed, or whose global package link points at a directory this
    // host no longer has, was indistinguishable from a healthy start until the receipt failed to
    // arrive thirty seconds later — and the message then had to offer three reasons because nothing
    // had told them apart. MEASURED 2026-09-16: that is exactly how a host looked after a restart
    // moved the directory its global link named.
    const onPath = this.#lookup(envBin, { env: serverEnv, platform: this.#platform, io });
    if (!onPath.ok) return this.#failed("env", onPath.why);

    // `pane run` TYPES ITS WORDS INTO THE PANE'S SHELL, joined by spaces, so the context path must arrive
    // quoted: it lies under the user's home, and a home can have a space. No backslash survives every shell a
    // pane may run, and Windows accepts the same path with forward slashes.
    const context = this.#platform === "win32" ? this.contextFile.replaceAll("\\", "/") : this.contextFile;
    const typed = replayCommand([envBin, ...dedicatedEnvArgv(context)]);
    if (!typed.ok) return this.#failed("env", `the command cannot be typed into a pane: ${typed.why}`);

    const started = this.#processes.run(
      herdrBin,
      ["pane", "run", space.paneId, typed.text],
      { env: serverEnv },
    );
    if (!started.ok) return this.#failed("env", started.error || "could not start the dedicated aify-env");

    // THE DAEMON'S OWN RECEIPT, because `pane run` only says a command was TYPED into a pane. It
    // returns ok when `aify-env` is not on PATH, when the daemon refuses the context, and when the
    // owner challenge fails — and the launcher then told the operator the env was running and blocked
    // for ever in front of an empty pane. `ready.json` is published by the daemon at readiness and is
    // the only thing that means it actually booted.
    const booted = await this.#waitForDaemon({ io });
    if (!booted.ok) return this.#failed("daemon", booted.error);

    return Object.freeze({ ok: true, phase: null, error: null, paneId: space.paneId, withEnv: true });
  }

  /**
   * Take the whole tree down, and say what it actually managed to do.
   *
   * IDEMPOTENT, because both a signal handler and an ordinary exit reach it, and a second teardown
   * that killed "whatever is there now" would be reaching for processes this instance never owned.
   */
  async stop({ env = {}, herdrBin = "herdr" } = {}) {
    // A SIGNAL CAN LAND BETWEEN THE SPAWN AND ITS `spawn` EVENT, before `start` has marked the server serving. The
    // server is spawned independent, so it would outlive this launcher with nothing to stop it: wait for the spawn to
    // settle, and a server that did start is stopped like any other (review of 0.8.6).
    if (!this.#stopped && !this.#serving && this.#server && (await this.#settled(this.#server)).ok) this.#serving = true;
    if (this.#stopped) return Object.freeze({ stopped: true, already: true, everServed: this.#serving, alreadyGone: false, serverStopped: false, killed: false, confirmedGone: true });
    // NOTHING TO TEAR DOWN is its own answer, not a failed stop. A server that never started reported
    // "did not stop, confirmed gone" -- two clauses that contradict each other, in front of an
    // operator whose real problem was one line above.
    if (!this.#serving) {
      this.#stopped = true;
      return Object.freeze({ stopped: true, already: false, everServed: false, alreadyGone: false, serverStopped: false, killed: false, confirmedGone: true });
    }
    // THE SERVER MAY HAVE GONE FIRST, and that is the ORDINARY case rather than an edge: a
    // `herdr-aify --stop` from another shell ends the server, the launcher wakes BECAUSE its child
    // exited, and then asks a socket nobody is listening on to stop. The request fails because there
    // is nothing to ask, and the line printed "server did not stop, confirmed gone" -- two clauses
    // contradicting each other, describing a teardown that went exactly to plan.
    //
    // It also reached for the backstop kill with the pid of a process that has already exited, which
    // on Windows is a recycled-pid hazard: nothing about that pid is ours any more.
    if (this.#server?.exited) {
      this.#stopped = true;
      return Object.freeze({ stopped: true, already: false, everServed: true, alreadyGone: true, serverStopped: false, killed: false, confirmedGone: true });
    }
    this.#stopped = true;
    const serverEnv = herdrServerEnv(env, this.#profile);

    // THE MECHANISM: stopping this Herdr ends its panes, which ends the env, which ends its workers.
    const stopped = this.#processes.run(herdrBin, ["server", "stop"], { env: serverEnv });

    // THE BACKSTOP, and only if the mechanism did not work. Killing unconditionally would race a
    // clean shutdown that was already collecting the workers properly.
    let killed = false;
    if (!stopped.ok && this.#server?.pid) {
      killed = Boolean(this.#processes.kill(this.#server.pid));
    }

    // VERIFIED, because `server stop` returning 0 says the REQUEST was accepted and nothing more.
    // The contract of a teardown is that it ends the Herdr, the dedicated env and its workers, and
    // the line that reported on that contract measured none of it.
    const gone = serverAnswer(this.#processes.run(herdrBin, ["pane", "list"], { env: serverEnv }));
    return Object.freeze({
      stopped: true,
      already: false,
      everServed: true,
      alreadyGone: false,
      serverStopped: Boolean(stopped.ok),
      killed,
      // ONLY HERDR'S OWN "NOTHING IS RUNNING HERE" CONFIRMS IT. This read `!gone.ok`, which a timeout
      // or a busy server satisfies as well as a stopped one. See `serverAnswer`.
      confirmedGone: gone === "not-running",
      goneUnknown: gone === "unknown",
    });
  }

  /**
   * Whether a spawned child actually started, waited out rather than sampled.
   *
   * The handle may carry a `started` promise (the real implementation resolves it on Node's `spawn`
   * event and rejects it on `error`). A handle without one falls back to its flags, so a test double
   * stays simple.
   */
  async #settled(handle) {
    if (!handle) return { ok: false, error: "herdr server did not start" };
    if (handle.started && typeof handle.started.then === "function") {
      try {
        await handle.started;
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    }
    if (handle.failed) return { ok: false, error: handle.error || "herdr server did not start" };
    return { ok: true, error: null };
  }

  /** Poll for the receipt the dedicated daemon publishes when it is genuinely up. */
  async #waitForDaemon({ io }) {
    const deadline = this.#clock.now() + DAEMON_TIMEOUT_MS;
    while (this.#clock.now() < deadline) {
      try {
        if (io.existsSync(this.#paths.readinessEndpoint)) return { ok: true, error: null };
      } catch {
        // An unreadable path is not a receipt; keep waiting until the deadline says otherwise.
      }
      await this.#clock.sleep(POLL_MS);
    }
    return {
      ok: false,
      error: `the dedicated aify-env published no readiness receipt within ${DAEMON_TIMEOUT_MS}ms ` +
        `(${this.#paths.readinessEndpoint}); it may not be on PATH, or it refused the instance context`,
    };
  }

  async #waitForReady({ herdrBin, serverEnv }) {
    const deadline = this.#clock.now() + READY_TIMEOUT_MS;
    let last = "never answered";
    while (this.#clock.now() < deadline) {
      const probe = this.#processes.run(herdrBin, ["pane", "list"], { env: serverEnv });
      if (probe.ok) return { ok: true, error: null };
      last = probe.error || "not ready";
      // A server that has already exited will never become ready, so waiting out the clock would
      // turn a fast, explainable failure into a twenty-second one.
      if (this.#server?.exited) return { ok: false, error: `herdr server exited before it was ready: ${last}` };
      await this.#clock.sleep(POLL_MS);
    }
    return { ok: false, error: `herdr server was not ready within ${READY_TIMEOUT_MS}ms: ${last}` };
  }

  #failed(phase, error) {
    return Object.freeze({ ok: false, phase, error: String(error), paneId: null });
  }
}
