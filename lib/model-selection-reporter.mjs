// One launch's explicit-choice producer. Cursor metadata is not a retry queue or a definition writer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { idProblems } from "./agent-definition-schema.mjs";
import { AgentLease, leaseDirectory } from "./agent-lease.mjs";
import { FileLock } from "./file-lock.mjs";
import { sessionFolder, sessionsRoot, writeSessionFileSync } from "./session-folder.mjs";
import * as processes from "./process-identity.mjs";
import { TranscriptCursor } from "./model-transcript-cursor.mjs";
import { modelEnvelopeValid, postModelSelection } from "./model-selection-post.mjs";
import { resolvePicks, switchEvent } from "./model-selection.mjs";
import { ClaudeTranscripts } from "./claude-sessions.mjs";
import { lookUntil } from "./look-until.mjs";

const STATE = "model-selection.json";
const TRIGGERS = new Set(["SessionStart", "PostModelSwitch", "SessionEnd"]);
// Claude Code writes a switch's record while the switch hook runs: usually about 100 ms in, 747 ms at most in 12 live picks,
// and later than 1.5 s in a 13th. The hook has 5 s. The next prompt finds the rest.
export const MODEL_RECORD_WAIT_MS = 2000;
// Events whose record has not been read. Each is dropped with its record; the cap is for records that never come.
const MOST_SWITCHES = 8;
// A hook starts no process, and asking the OS when a lock's holder started takes one. A holder that is alive is waited for,
// so a lock whose dead holder's pid was reused holds the hooks off until the launch or the EXIT drain, which do ask.
const NO_PROCESS = { ...processes, startTimes: () => null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PURE. Forwarded settings can replace the native hook carrier; never override or merge them here. */
export function hasForwardedSettings(argv = []) {
  return argv.some((arg) => arg === "--settings" || arg.startsWith("--settings="));
}

/** PURE. Original explicit launch choice only, never a definition/default the wrapper added afterwards. */
export function explicitLaunchModel(argv) {
  let value = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--model") { const next = argv[++i]; value = typeof next === "string" && !next.startsWith("-") ? next : null; }
    else if (argv[i].startsWith("--model=")) value = argv[i].slice("--model=".length);
  }
  return value;
}

// Resolve existing ancestors without creating directories. A later symlink/path change cannot rebind this target.
function canonicalTarget(file) {
  try { return fs.realpathSync(file); }
  catch (error) {
    const parent = path.dirname(file);
    if (error.code !== "ENOENT" || parent === file) throw error;
    return path.join(canonicalTarget(parent), path.basename(file));
  }
}

export class ModelSelectionReporter {
  constructor(options = {}) {
    this.env = { ...(options.env || process.env) };
    this.home = options.home || (process.platform === "win32" ? this.env.USERPROFILE : this.env.HOME) || os.homedir();
    this.agent = this.env.AIFY_AGENT_ID || "";
    this.instance = this.env.AIFY_ENV_INSTANCE || "";
    this.lifetime = this.env.AIFY_LIFETIME || "";
    this.pid = Number(this.env.AIFY_AGENT_LEASE);
    this.dir = path.join(sessionsRoot(this.home), this.agent);
    this.file = path.join(this.dir, STATE);
    this.owns = options.owns || (() => new AgentLease({ agentId: this.agent, directory: leaseDirectory({ env: this.env, home: this.home }) }).holds(this.pid));
    this.folder = options.folder || (() => sessionFolder({ agentId: this.agent, launcherPid: this.pid, home: this.home, env: this.env }));
    this.log = options.log || ((line) => process.stderr.write(`[claude-aify] ${line}\n`));
    // Claude Code hides a successful hook's stderr, so a line for the operator leaves a hook as its systemMessage.
    this.tell = options.tell || ((line) => fs.writeSync(1, JSON.stringify({ systemMessage: `[claude-aify] ${line}` }) + "\n"));
    this.fetchImpl = options.fetchImpl || fetch;
    this.recordWaitMs = options.recordWaitMs ?? MODEL_RECORD_WAIT_MS;
  }

  #admitted() {
    return idProblems(this.agent).length === 0 && Number.isSafeInteger(this.pid) && this.pid > 0
      && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(this.instance) && UUID.test(this.lifetime) && this.owns();
  }
  #belongs(state) {
    return state?.version === 1 && state.agent === this.agent && state.instance === this.instance && state.lifetime === this.lifetime && state.pid === this.pid;
  }
  #read() {
    try { if (!fs.lstatSync(this.file).isFile()) return null; return JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch { return null; }
  }
  /** What a scan ended mid-write leaves behind: its lock and its temporary file, both named by this process. */
  get leftovers() { return { lock: `${this.file}.lock`, temp: path.join(this.dir, `.${STATE}.${process.pid}.tmp`) }; }
  #locked(work, probe = NO_PROCESS) {
    return new FileLock({ path: `${this.file}.lock`, waitMs: 300, staleMs: Infinity, unreadableMs: Infinity, probe }).hold(work);
  }
  #write(state, stillHeld) {
    if (!stillHeld() || !this.#admitted()) throw new Error("model cursor ownership changed before write");
    writeSessionFileSync(this.dir, STATE, JSON.stringify(state) + "\n");
  }
  #envelope(source, position, value) {
    return { instance: this.instance, lifetime: this.lifetime, harness: "claude", source, ...position, value };
  }
  /** True, false or null as `postModelSelection` says; `unanswered` is what becomes of a report no Env answered. */
  async #post(body, unanswered = "not queued or replayed") {
    if (!this.#admitted()) return false;
    const posted = await postModelSelection(this.agent, body, { env: this.env, home: this.home, fetchImpl: this.fetchImpl });
    if (!posted) this.log(`model selection ${body.source} report failed; ${posted === null ? unanswered : "not queued or replayed"}`);
    return posted;
  }
  #transcripts() { return new ClaudeTranscripts({ env: this.env, home: this.home }); }
  #projects() { return this.#transcripts().projects; }
  #resumeFile(session) { return UUID.test(session) ? this.#transcripts().find(session) : null; }
  #nativePath(payload) {
    if (!UUID.test(payload.session_id || "") || typeof payload.transcript_path !== "string") return null;
    try {
      const supplied = path.resolve(payload.transcript_path);
      try { if (!fs.lstatSync(supplied).isFile()) return null; }
      catch (error) { if (error.code !== "ENOENT") return null; }
      const file = canonicalTarget(supplied), root = canonicalTarget(this.#projects());
      const relative = path.relative(root, file);
      return relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        && path.basename(file) === `${payload.session_id}.jsonl` ? file : null;
    } catch { return null; }
  }

  /**
   * The cursor this event is about, or null when it is another session's. The path alone does not say so: a session that
   * enters a git worktree takes its transcript along to that folder's project, and the first event after a resume there
   * still names the folder the agent was started in, where there is no transcript.
   */
  #cursorFor(cursor, session, file) {
    if (!file || session !== cursor.session) return null;
    const was = canonicalTarget(cursor.file), fold = (name) => process.platform === "win32" ? name.toLowerCase() : name;
    if (fold(file) === fold(was) || !fs.existsSync(file)) return cursor;
    return fs.existsSync(cursor.file) ? null : TranscriptCursor.moved(cursor, file, was);
  }

  async initialize({ claimedAgent, resumeId = "", argv = [] }) {
    if (claimedAgent !== this.agent || !this.#admitted()) return { ready: false, problem: "no matching claimed launch" };
    const folder = await this.folder();
    if (!folder.ok || path.resolve(folder.dir) !== path.resolve(this.dir)) return { ready: false, problem: folder.problem || "unexpected model cursor folder" };
    let disabled = hasForwardedSettings(argv) ? "forwarded --settings can replace our hooks" : argv.includes("--fork-session") ? "it was started with --fork-session" : "";
    let cursor = null;
    if (!disabled && resumeId) {
      const file = this.#resumeFile(resumeId);
      const captured = file ? TranscriptCursor.capture({ file, session: resumeId }) : { problem: "the transcript it resumes was not found at launch" };
      if (captured.problem) disabled = captured.problem;
      else cursor = captured.state;
    }
    const fresh = !resumeId && !argv.some((arg) => /^(?:--(?:resume|continue|session-id|fork-session)(?:=|$)|-[rc])/.test(arg));
    const state = { version: 1, agent: this.agent, instance: this.instance, lifetime: this.lifetime, pid: this.pid,
      disabled, blocked: false, fresh, cursor, switches: {}, active: null };
    const body = this.#envelope("launch", { session: "", transcriptIdentity: null, endOffset: null, recordUuid: null }, explicitLaunchModel(argv));
    try {
      this.#locked((stillHeld) => this.#write(state, stillHeld), processes);
      if (disabled && !hasForwardedSettings(argv)) this.log(`model-command reporting disabled: ${disabled}; explicit launch report retained`);
      await this.#post(body);
      return { ready: true, problem: "" };
    } catch (error) { return { ready: false, problem: error.code || error.message }; }
  }

  /**
   * One trigger. A switch waits for its own record, without the cursor lock, and takes the model from its own event. The
   * folder's custody is checked once, at launch: judging it takes a process per folder. A pick without a model is consumed
   * and the operator is told, once.
   */
  async hook(payload, { draining = false } = {}) {
    const name = payload?.hook_event_name;
    if (!TRIGGERS.has(name)) return { posted: false };
    const known = this.#watching();
    if (!known) { if (name === "SessionStart" && ["startup", "resume"].includes(payload.source)) this.#tellOff(); return { posted: false }; }
    try {
      const switched = name === "PostModelSwitch", event = switched ? switchEvent(payload) : null;
      // Claude Code discards what a SessionEnd hook prints. The launcher's EXIT drain follows it and can be read.
      const options = { event, switched, leave: name === "SessionEnd" && !draining, probe: draining ? processes : NO_PROCESS };
      let scan = null;
      const look = () => { scan = this.#scan(payload, { ...options, first: !scan }); return !scan.waiting; };
      const named = this.#nativePath(payload), written = named && fs.existsSync(named) ? named : known.cursor?.file;
      if (switched && known.cursor) await lookUntil(written, look, { limitMs: this.recordWaitMs });
      else look();
      const say = draining ? this.log : this.tell;
      if (scan.off) say(scan.off);
      if (scan.unresolved) say(scan.unresolved);
      const posted = scan.body ? await this.#post(scan.body) : false;
      if (scan.picked && !posted && !draining && this.#admitted()) this.tell(this.#lost(scan.picked, posted));
      return { posted };
    } catch (error) {
      this.log(`model-command scan refused: ${error.code || error.message}`);
      return { posted: false, problem: error.code || error.message };
    }
  }

  /**
   * The turn-start hook's look, for the pick no event announces (saving the model already active) and for a switch whose
   * record came too late for its hook. It returns the line for the operator, or "". The pick is consumed only after its
   * report, so a prompt that is cut short, or finds no Env, loses nothing: the next one reports the same position again,
   * which Env takes as a repeat. The first prompt to meet a pick without a model only notes it, so a switch hook that has
   * not stored its event yet has that whole turn, and the next one tells the operator.
   */
  async prompt(payload) {
    if (payload?.hook_event_name !== "UserPromptSubmit" || !this.#watching()) return "";
    const scan = this.#scan(payload, { hold: true });
    if (!scan.held) return scan.off;
    const posted = await this.#post(scan.body, "the next prompt sends it again");
    // An unresolved pick has no value to save, so it is taken now, or every prompt would tell the operator again.
    if (posted === null && !scan.unresolved) return "";
    this.#consume(scan.held);
    return scan.unresolved || (posted ? "" : this.#lost(scan.picked, posted));
  }

  /** This launch's stored state while picks are reported for it, or null. */
  #watching() {
    if (!this.#admitted()) return null;
    const known = this.#read();
    return this.#belongs(known) && !known.disabled && !known.blocked ? known : null;
  }
  #off(why) { return `model picks made in this session will not be saved for ${this.agent}: ${why}`; }
  #lost(display, posted) { return `the model pick "${display}" was not saved for ${this.agent}: aify-env ${posted === null ? "did not answer" : "refused it"}. Pick it again`; }
  /** A session that starts with reporting off says so then, and not only when a pick is lost. */
  #tellOff() {
    if (!this.#admitted()) return;
    const state = this.#read(), ours = this.#belongs(state);
    if (!ours) this.tell(this.#off("the launch could not prepare it. Restart the agent"));
    else if (state.disabled) this.tell(this.#off(state.disabled));
  }

  /** The stored state once `outcomes` are consumed: the events that named them are done with. */
  #taken(state, { cursor, active, outcomes }) {
    const read = new Set(outcomes.map((outcome) => outcome.promptId));
    return { ...state, cursor, active, switches: Object.fromEntries(Object.entries(state.switches || {}).filter(([id]) => !read.has(id))) };
  }
  /** Move the cursor past a held pick, unless another hook has moved it since. */
  #consume({ from, next }) {
    this.#locked((stillHeld) => {
      const state = this.#read();
      if (this.#belongs(state) && !state.blocked && state.cursor?.offset === from) this.#write(this.#taken(state, next), stillHeld);
    });
  }

  /**
   * Scan once under the cursor lock. It returns the report to send, the label of the pick it saves (`picked`), the
   * operator's line for a pick without a model (`unresolved`) or for a session whose reporting this scan turned off
   * (`off`), and `waiting` when the outcome of this switch is not written yet. A switch's `first` look stores what its
   * event named before anything else, so the next prompt knows it even when this hook does not live to read the record.
   * Nothing is consumed while waiting, nor with `leave` when a pick has no model. With `hold` a pick is left unconsumed
   * and `held` is what `#consume` needs to take it; one without a model is held only once an earlier scan has noted it.
   */
  #scan(payload, { event = null, switched = false, first = false, hold = false, leave = false, probe } = {}) {
    const result = { body: null, picked: "", unresolved: "", held: null, waiting: false, off: "" };
    this.#locked((stillHeld) => {
      const stored = this.#read();
      if (!this.#belongs(stored) || stored.disabled || stored.blocked || !this.#admitted()) return;
      // A pathless startup cannot attest a scan or contradict the prelaunch file. Keep its exact fence.
      const bound = stored.cursor;
      if (payload.hook_event_name === "SessionStart" && ["startup", "resume"].includes(payload.source)
          && stored.fresh === false && bound?.identity && bound.offset === bound.fence && payload.session_id === bound.session
          && (payload.transcript_path == null || payload.transcript_path === "")) return;
      const file = this.#nativePath(payload);
      const cursor = bound && this.#cursorFor(bound, payload.session_id, file), state = { ...stored, cursor };
      if (!file || (bound && !cursor)) {
        this.#write({ ...stored, blocked: true }, stillHeld);
        result.off = this.#off("it is no longer the session the agent was launched with. Restart the agent"); return;
      }
      if (!cursor) {
        if (payload.hook_event_name !== "SessionStart" || !["startup", "resume"].includes(payload.source)) return;
        const captured = TranscriptCursor.capture({ file, session: payload.session_id, allowMissing: state.fresh === true && payload.source === "startup" });
        if (captured.problem) throw new Error(captured.problem);
        this.#write({ ...state, cursor: captured.state }, stillHeld); return;
      }
      const switches = { ...state.switches, ...(event ? { [event.promptId]: event.named } : {}) };
      const scanned = new TranscriptCursor(cursor).scan({ until: event?.promptId });
      if (scanned.problem) throw new Error(scanned.problem);
      const { outcomes } = scanned;
      if (switched && !(event ? outcomes.some((outcome) => outcome.promptId === event.promptId) : outcomes.length)) {
        result.waiting = true;
        if (event && first) this.#write({ ...state, switches: Object.fromEntries(Object.entries(switches).slice(-MOST_SWITCHES)) }, stillHeld);
        return;
      }
      const { last, active } = resolvePicks(outcomes, switches, state.active || null), next = { cursor: scanned.state, active, outcomes };
      if (last?.problem) result.unresolved = `the model pick "${last.outcome.display}" was not saved for ${this.agent}: ${last.problem}`;
      if (hold && last?.problem && state.noted !== last.outcome.recordUuid) {
        result.unresolved = ""; this.#write({ ...state, noted: last.outcome.recordUuid }, stillHeld); return;
      }
      if (leave && last?.problem) { result.unresolved = ""; return; }
      if (hold && last) result.held = { from: cursor.offset, next };
      else if (outcomes.length || scanned.state.offset !== cursor.offset || scanned.state.identity !== cursor.identity) this.#write(this.#taken(state, next), stillHeld);
      if (scanned.skipped) this.log(`model-command scan read only the transcript's tail; ${scanned.skipped} earlier bytes were not scanned`);
      if (last) {
        const { session, transcriptIdentity, endOffset, recordUuid } = last.outcome;
        result.body = this.#envelope("model-command", { session, transcriptIdentity, endOffset, recordUuid }, last.problem ? null : last.model);
        if (!last.problem) result.picked = last.outcome.display;
        if (!modelEnvelopeValid(result.body)) throw new Error("native completion produced an invalid report");
      }
    }, probe);
    return result;
  }

  async finish() {
    if (!this.#admitted()) return { posted: false };
    const state = this.#read();
    if (!this.#belongs(state) || !state.cursor) return { posted: false };
    return this.hook({ hook_event_name: "SessionEnd", session_id: state.cursor.session, transcript_path: state.cursor.file }, { draining: true });
  }
}
