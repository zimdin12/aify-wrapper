// A launch-fenced native transcript stream. A discontinuity never resets/replays old choices.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { modelCommandStep } from "./model-selection.mjs";

const ANCHOR_BYTES = 256;
const MAX_APPEND_BYTES = 64 * 1024 * 1024;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readBytes(fd, from, length) {
  const bytes = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = fs.readSync(fd, bytes, done, length - done, from + done);
    if (!count) throw new Error("transcript became shorter while reading");
    done += count;
  }
  return bytes;
}
function anchor(fd, offset) {
  const length = Math.min(offset, ANCHOR_BYTES);
  return digest(readBytes(fd, offset - length, length));
}
/** `boundAs` is the path a moved transcript was first read at: its identity stays the one Env holds for this launch. */
function openTranscript(file, session, boundAs) {
  if (typeof file !== "string" || !session || path.basename(file) !== `${session}.jsonl` || !fs.lstatSync(file).isFile()) throw new Error("not a regular native-session transcript");
  const canonical = boundAs ?? fs.realpathSync(file);
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const linked = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || !linked.isFile() || stat.dev !== linked.dev || stat.ino !== linked.ino || !stat.ino) throw new Error("native file identity cannot be established");
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("unsafe transcript size");
    const identity = digest(JSON.stringify([canonical, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]));
    return { fd, size, identity };
  } catch (error) { fs.closeSync(fd); throw error; }
}
const failed = (state, error) => ({ state, outcomes: [], problem: `transcript continuity refused (${error.code || error.message})` });

export class TranscriptCursor {
  constructor(state) { this.state = structuredClone(state); }

  /** Capture before resume, or in synchronous native SessionStart before the first operator command. */
  static capture({ file, session, allowMissing = false }) {
    let opened;
    try {
      opened = openTranscript(file, session);
      const { fd, size, identity } = opened;
      return { problem: "", state: { file: path.resolve(file), session, identity, fence: size, offset: size,
        anchor: anchor(fd, size), skipPartial: size > 0 && readBytes(fd, size - 1, 1)[0] !== 10, pending: null } };
    } catch (error) {
      if (allowMissing && error.code === "ENOENT") return { problem: "", state: { file: path.resolve(file), session, identity: null, fence: 0, offset: 0,
        anchor: digest(Buffer.alloc(0)), skipPartial: false, pending: null, awaitingCreation: true } };
      return { state: null, problem: failed(null, error).problem };
    }
    finally { if (opened) fs.closeSync(opened.fd); }
  }

  /**
   * The state to go on with when this session's transcript is at `file` now, or null when that is another file. Claude
   * moves the transcript when a session enters or leaves a git worktree. `was` is the canonical path it had before. One
   * that no scan has read yet has no identity to compare.
   */
  static moved(state, file, was) {
    if (state.awaitingCreation) return { ...state, file: path.resolve(file) };
    const next = { ...state, file: path.resolve(file), boundAs: state.boundAs ?? was };
    let opened;
    try { opened = openTranscript(next.file, next.session, next.boundAs); return opened.identity === state.identity ? next : null; }
    catch { return null; }
    finally { if (opened) fs.closeSync(opened.fd); }
  }

  /**
   * Returns new cursor state explicitly; no caller state mutation and no network effects under a file lock.
   * A gap over `maxBytes` is read only at its tail, after the old position's identity and anchor are checked. Nothing
   * pending before the skipped bytes survives them, and a window holding no complete line leaves the cursor where it was.
   * `outcomes` are the /model outcomes it read, in order, each at its byte END offset. With `until`, it stops after that
   * prompt's outcome, and leaves what follows for the next scan.
   */
  scan({ until = "", maxBytes = MAX_APPEND_BYTES } = {}) {
    const state = this.state;
    let opened;
    try {
      if (!state || !Number.isSafeInteger(state.offset) || !Number.isSafeInteger(state.fence) || state.offset < state.fence || state.fence < 0) throw new Error("invalid cursor");
      opened = openTranscript(state.file, state.session, state.boundAs);
      const { fd, size, identity } = opened;
      const waiting = state.awaitingCreation === true && state.identity === null && state.fence === 0 && state.offset === 0;
      if ((!waiting && identity !== state.identity) || size < state.offset || anchor(fd, state.offset) !== state.anchor) throw new Error("native file replaced, truncated or rewritten");
      const from = Math.max(state.offset, size - maxBytes), skipped = from - state.offset;
      const bytes = readBytes(fd, from, size - from);
      let start = 0, consumed = 0; const outcomes = [];
      let pending = skipped ? null : state.pending, skipPartial = skipped ? readBytes(fd, from - 1, 1)[0] !== 10 : state.skipPartial;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        consumed = end + 1;
        if (skipPartial) { skipPartial = false; pending = null; }
        else {
          let record;
          try { record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, end))); }
          catch { pending = null; start = consumed; continue; }
          const step = modelCommandStep(pending, record, { session: state.session });
          pending = step.pending;
          if (step.outcome) {
            outcomes.push({ ...step.outcome, transcriptIdentity: identity, endOffset: from + consumed });
            if (until && step.outcome.promptId === until) break;
          }
        }
        start = consumed;
      }
      if (skipped && !consumed) return { problem: "", outcomes, skipped: 0, state };
      const offset = from + consumed;
      // Check the original read boundary as well as the last consumed line before publishing a new cursor.
      if (fs.fstatSync(fd).size < size || anchor(fd, state.offset) !== state.anchor) throw new Error("transcript changed while scanning");
      return { problem: "", outcomes, skipped, state: { ...state, identity, awaitingCreation: false, offset, anchor: anchor(fd, offset), pending, skipPartial } };
    } catch (error) {
      if (state?.awaitingCreation === true && state.identity === null && state.fence === 0 && state.offset === 0 && error.code === "ENOENT") return { problem: "", outcomes: [], skipped: 0, state };
      return failed(state, error);
    }
    finally { if (opened) fs.closeSync(opened.fd); }
  }
}
