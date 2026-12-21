// One launch's explicit-choice producer. Cursor metadata is not a retry queue or a definition writer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { idProblems } from "./agent-definition-schema.mjs";
import { AgentLease, leaseDirectory } from "./agent-lease.mjs";
import { FileLock } from "./file-lock.mjs";
import { sessionFolder, sessionsRoot, writeSessionFileSync } from "./session-folder.mjs";
import { readModelCatalog, hasForwardedManaged, hasForwardedSettings } from "./model-catalog.mjs";
import { TranscriptCursor } from "./model-transcript-cursor.mjs";
import { modelEnvelopeValid, postModelSelection } from "./model-selection-post.mjs";
import { ClaudeTranscripts } from "./claude-sessions.mjs";

const STATE = "model-selection.json";
const TRIGGERS = new Set(["SessionStart", "UserPromptSubmit", "Stop", "PostModelSwitch", "SessionEnd"]);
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
  #locked(work) {
    return new FileLock({ path: `${this.file}.lock`, waitMs: 300, staleMs: Infinity, unreadableMs: Infinity }).hold(work);
  }
  #write(state, stillHeld) {
    if (!stillHeld() || !this.#admitted()) throw new Error("model cursor ownership changed before write");
    writeSessionFileSync(this.dir, STATE, JSON.stringify(state) + "\n");
  }
  #envelope(source, position, value) {
    return { instance: this.instance, lifetime: this.lifetime, harness: "claude", source, ...position, value };
  }
  async #post(body) {
    if (!this.#admitted()) return false;
    const posted = await postModelSelection(this.agent, body, { env: this.env, home: this.home, fetchImpl: this.fetchImpl });
    if (!posted) this.log(`model selection ${body.source} report failed; not queued or replayed`);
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
      this.#locked((stillHeld) => this.#write(state, stillHeld));
      if (disabled && !hasForwardedSettings(argv)) this.log(`model-command reporting disabled: ${disabled}; explicit launch report retained`);
      else if (!disabled && catalog.problem) this.log(`model-command values unresolved: ${catalog.problem}`);
      await this.#post(body);
      return { ready: true, problem: "" };
    } catch (error) { return { ready: false, problem: error.code || error.message }; }
  }

  /**
   * One trigger. A pick the stored catalog does not resolve leaves the cursor where it was, so the second scan, with the
   * picker as it is now, sees it again. That scan consumes it either way: it is saved, or the operator is told once.
   */
  async hook(payload, { draining = false } = {}) {
    if (!TRIGGERS.has(payload?.hook_event_name) || !this.#admitted()) return { posted: false };
    const known = this.#read();
    if (!this.#belongs(known) || known.disabled || known.blocked) return { posted: false };
    const folder = await this.folder();
    if (!folder.ok || path.resolve(folder.dir) !== path.resolve(this.dir)) return { posted: false, problem: folder.problem || "unexpected model cursor folder" };
    try {
      let scan = this.#scan(payload);
      if (scan.unresolved) {
        // Claude Code discards what a SessionEnd hook prints. The launcher's EXIT drain follows it and can be read.
        if (payload.hook_event_name === "SessionEnd" && !draining) return { posted: false };
        const fresh = this.#currentCatalog(known);
        scan = this.#scan(payload, fresh);
        if (scan.unresolved) (draining ? this.log : this.tell)(`the model pick "${scan.unresolved}" was not saved for ${this.agent}: ${fresh.problem || "the model picker has no such entry"}`);
      }
      return { posted: scan.body ? await this.#post(scan.body) : false };
    } catch (error) {
      this.log(`model-command scan refused: ${error.code || error.message}`);
      return { posted: false, problem: error.code || error.message };
    }
  }

  /**
   * Scan once under the cursor lock, and return the report to send and the label of a pick that resolved to nothing.
   * Without `fresh`, such a pick is left unconsumed. With it, the pick is consumed, and a readable `fresh` is stored.
   */
  #scan(payload, fresh = null) {
    const result = { body: null, unresolved: "" };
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
      if (scanned.selection?.value === null) result.unresolved = scanned.selection.display;
      if (result.unresolved && !fresh) return;
      this.#write({ ...state, catalog, cursor: scanned.state }, stillHeld);
      if (scanned.skipped) this.log(`model-command scan read only the transcript's tail; ${scanned.skipped} earlier bytes were not scanned`);
      if (scanned.selection) {
        const { session, transcriptIdentity, endOffset, recordUuid, value } = scanned.selection;
        result.body = this.#envelope("model-command", { session, transcriptIdentity, endOffset, recordUuid }, value);
        if (!modelEnvelopeValid(result.body)) throw new Error("native completion produced an invalid report");
      }
    });
    return result;
  }

  async finish() {
    if (!this.#admitted()) return { posted: false };
    const state = this.#read();
    if (!this.#belongs(state) || !state.cursor) return { posted: false };
    return this.hook({ hook_event_name: "SessionEnd", session_id: state.cursor.session, transcript_path: state.cursor.file }, { draining: true });
  }
}
