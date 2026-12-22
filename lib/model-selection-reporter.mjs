// One launch's explicit-choice producer. Cursor metadata is not a retry queue or a definition writer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { idProblems } from "./agent-definition-schema.mjs";
import { AgentLease, leaseDirectory } from "./agent-lease.mjs";
import { FileLock } from "./file-lock.mjs";
import { sessionFolder, sessionsRoot, writeSessionFileSync } from "./session-folder.mjs";
import { readModelCatalog, hasForwardedManaged, hasForwardedSettings } from "./model-catalog.mjs";
import * as processes from "./process-identity.mjs";
import { TranscriptCursor } from "./model-transcript-cursor.mjs";
import { modelEnvelopeValid, postModelSelection } from "./model-selection-post.mjs";
import { ClaudeTranscripts } from "./claude-sessions.mjs";
import { lookUntil } from "./look-until.mjs";

const STATE = "model-selection.json";
const TRIGGERS = new Set(["SessionStart", "PostModelSwitch", "SessionEnd"]);
// Claude Code writes a switch's record while the switch hook runs: usually about 100 ms in, 747 ms at most in 12 live picks,
// and later than 1.5 s in a 13th. The hook has 5 s, and may still read the picker again after this. The next prompt finds the rest.
export const MODEL_RECORD_WAIT_MS = 2000;
// A hook starts no process, and asking the OS when a lock's holder started takes one. A holder that is alive is waited for,
// so a lock whose dead holder's pid was reused holds the hooks off until the launch or the EXIT drain, which do ask.
const NO_PROCESS = { ...processes, startTimes: () => null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    this.catalogOptions = Object.hasOwn(options, "managed") ? { managed: options.managed } : {};
    this.readCatalog = options.readCatalog || readModelCatalog;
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
  /** The host's picker now, by the launch's own rules. It can take seconds: never call it under the cursor lock. */
  #currentCatalog({ picker }) {
    if (!picker) return { rows: [], problem: "this session started before its picker could be read again; restart the agent" };
    if (picker.fixed) return { rows: [], problem: "the picker given on the command line has no such entry" };
    return this.readCatalog({ ...this.catalogOptions, env: this.env, home: this.home, ownSettings: picker.ownSettings });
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

  async initialize({ claimedAgent, resumeId = "", ownSettings, argv = [] }) {
    if (claimedAgent !== this.agent || !this.#admitted()) return { ready: false, problem: "no matching claimed launch" };
    const folder = await this.folder();
    if (!folder.ok || path.resolve(folder.dir) !== path.resolve(this.dir)) return { ready: false, problem: folder.problem || "unexpected model cursor folder" };
    let disabled = hasForwardedSettings(argv) ? "forwarded --settings can replace our hooks" : argv.includes("--fork-session") ? "fork-session is not qualified" : "";
    const catalog = disabled ? { rows: [], problem: disabled } : this.readCatalog({ ...this.catalogOptions, env: this.env, home: this.home, ownSettings, argv });
    let cursor = null;
    if (!disabled && resumeId) {
      const file = this.#resumeFile(resumeId);
      const captured = file ? TranscriptCursor.capture({ file, session: resumeId }) : { problem: "resume transcript unavailable for prelaunch fence" };
      if (captured.problem) disabled = captured.problem;
      else cursor = captured.state;
    }
    const fresh = !resumeId && !argv.some((arg) => /^(?:--(?:resume|continue|session-id|fork-session)(?:=|$)|-[rc])/.test(arg));
    const state = { version: 1, agent: this.agent, instance: this.instance, lifetime: this.lifetime, pid: this.pid, catalog,
      picker: { ownSettings, fixed: hasForwardedManaged(argv) }, disabled, blocked: false, fresh, cursor };
    const body = this.#envelope("launch", { session: "", transcriptIdentity: null, endOffset: null, recordUuid: null }, explicitLaunchModel(argv));
    try {
      this.#locked((stillHeld) => this.#write(state, stillHeld), processes);
      if (disabled && !hasForwardedSettings(argv)) this.log(`model-command reporting disabled: ${disabled}; explicit launch report retained`);
      else if (!disabled && catalog.problem) this.log(`model-command values unresolved: ${catalog.problem}`);
      await this.#post(body);
      return { ready: true, problem: "" };
    } catch (error) { return { ready: false, problem: error.code || error.message }; }
  }

  /**
   * One trigger. A switch waits for its own record, without the cursor lock. The folder's custody is checked once, at launch: judging it takes a process per folder. A pick the stored catalog does not resolve leaves the cursor where it was, so the second scan, with the
   * picker as it is now, sees it again. That scan consumes it either way: it is saved, or the operator is told once.
   */
  async hook(payload, { draining = false } = {}) {
    if (!TRIGGERS.has(payload?.hook_event_name)) return { posted: false };
    const known = this.#watching();
    if (!known) return { posted: false };
    try {
      const probe = draining ? processes : NO_PROCESS;
      let scan, earlier = null;
      // A scan that still waits may have consumed an earlier pick: keep its report unless a later one replaces it.
      const look = () => { earlier = scan?.body || earlier; scan = this.#scan(payload, { probe }); return !scan.waiting; };
      if (payload.hook_event_name === "PostModelSwitch" && known.cursor) await lookUntil(known.cursor.file, look, { limitMs: this.recordWaitMs });
      else look();
      if (scan.unresolved) {
        // Claude Code discards what a SessionEnd hook prints. The launcher's EXIT drain follows it and can be read.
        if (payload.hook_event_name === "SessionEnd" && !draining) return { posted: false };
        const fresh = this.#currentCatalog(known);
        scan = this.#scan(payload, { fresh, probe });
        if (scan.unresolved) (draining ? this.log : this.tell)(this.#notSaved(scan.unresolved, fresh.problem || "the model picker has no such entry"));
      }
      const body = scan.body || earlier;
      return { posted: body ? await this.#post(body) : false };
    } catch (error) {
      this.log(`model-command scan refused: ${error.code || error.message}`);
      return { posted: false, problem: error.code || error.message };
    }
  }

  /**
   * The turn-start hook's look, for the pick no event announces: saving the model already active. It returns the line for
   * the operator, or "". The pick is consumed only after its report, so a prompt that is cut short, or finds no Env,
   * loses nothing: the next one reports the same position again, which Env takes as a repeat. It never reads the picker: the first prompt to
   * meet an unresolved pick only notes it, so the switch hook has that whole turn, and the next one tells the operator.
   */
  async prompt(payload) {
    if (payload?.hook_event_name !== "UserPromptSubmit" || !this.#watching()) return "";
    const scan = this.#scan(payload, { hold: true });
    if (!scan.held) return "";
    const answered = await this.#post(scan.body, "the next prompt sends it again") !== null;
    // An unresolved pick has no value to save, so it is taken now, or every prompt would tell the operator again.
    if (!answered && !scan.unresolved) return "";
    this.#consume(scan.held);
    return scan.unresolved && this.#notSaved(scan.unresolved, "it is not in the model picker this session knows. Switch to another model and pick it again, or restart the agent");
  }

  /** This launch's stored state while picks are reported for it, or null. */
  #watching() {
    if (!this.#admitted()) return null;
    const known = this.#read();
    return this.#belongs(known) && !known.disabled && !known.blocked ? known : null;
  }
  #notSaved(label, why) { return `the model pick "${label}" was not saved for ${this.agent}: ${why}`; }

  /** Move the cursor past a held pick, unless another hook has moved it since. */
  #consume({ from, next }) {
    this.#locked((stillHeld) => {
      const state = this.#read();
      if (this.#belongs(state) && !state.blocked && state.cursor?.offset === from) this.#write({ ...state, cursor: next }, stillHeld);
    });
  }

  /**
   * Scan once under the cursor lock, and return the report to send and the label of a pick that resolved to nothing.
   * `waiting` is true when the scan ran and the /model outcome of the payload's prompt was not in it.
   * Without `fresh`, such a pick is left unconsumed. With it, the pick is consumed, and a readable `fresh` is stored.
   * With `hold`, any pick is left unconsumed and `held` is what `#consume` needs to take it; an unresolved one is held
   * only once an earlier scan has noted it.
   */
  #scan(payload, { fresh = null, hold = false, probe } = {}) {
    const result = { body: null, unresolved: "", held: null, waiting: false };
    this.#locked((stillHeld) => {
      const state = this.#read();
      if (!this.#belongs(state) || state.disabled || state.blocked || !this.#admitted()) return;
      // A pathless startup cannot attest a scan or contradict the prelaunch file. Keep its exact fence.
      const cursor = state.cursor;
      if (payload.hook_event_name === "SessionStart" && ["startup", "resume"].includes(payload.source)
          && state.fresh === false && cursor?.identity && cursor.offset === cursor.fence && payload.session_id === cursor.session
          && (payload.transcript_path == null || payload.transcript_path === "")) return;
      const file = this.#nativePath(payload);
      const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
      if (!file || (state.cursor && (payload.session_id !== state.cursor.session || !samePath(file, canonicalTarget(state.cursor.file))))) {
        this.#write({ ...state, blocked: true }, stillHeld); return;
      }
      if (!state.cursor) {
        if (payload.hook_event_name !== "SessionStart" || !["startup", "resume"].includes(payload.source)) return;
        const captured = TranscriptCursor.capture({ file, session: payload.session_id, allowMissing: state.fresh === true && payload.source === "startup" });
        if (captured.problem) throw new Error(captured.problem);
        this.#write({ ...state, cursor: captured.state }, stillHeld); return;
      }
      const catalog = fresh && !fresh.problem ? fresh : state.catalog;
      const scanned = new TranscriptCursor(state.cursor).scan({ catalog });
      if (scanned.problem) throw new Error(scanned.problem);
      result.waiting = payload.prompt_id ? !scanned.ended?.includes(payload.prompt_id) : !scanned.ended?.length;
      if (scanned.selection?.value === null) result.unresolved = scanned.selection.display;
      if (hold && result.unresolved && state.noted !== scanned.selection.recordUuid) { this.#write({ ...state, noted: scanned.selection.recordUuid }, stillHeld); return; }
      if (hold && scanned.selection) result.held = { from: state.cursor.offset, next: scanned.state };
      else if (result.unresolved && !fresh) return;
      else if (scanned.selection || scanned.state.offset !== state.cursor.offset || scanned.state.identity !== state.cursor.identity) this.#write({ ...state, catalog, cursor: scanned.state }, stillHeld);
      if (scanned.skipped) this.log(`model-command scan read only the transcript's tail; ${scanned.skipped} earlier bytes were not scanned`);
      if (scanned.selection) {
        const { session, transcriptIdentity, endOffset, recordUuid, value } = scanned.selection;
        result.body = this.#envelope("model-command", { session, transcriptIdentity, endOffset, recordUuid }, value);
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
