# Explicit Claude model selections

The wrapper reports explicit launch arguments and completed native `/model` choices to aify-env. Env alone changes an existing definition's model through its model-only compare-and-swap path. This does not switch a running model.

**Qualification:** the producer is exercised through rendered launchers and isolated native-runtime fixtures. Current native-version picker, typed-command, fresh-file creation, transcript flush and exit delivery still require joint-switch qualification. A passing fixture is not a live rollout.

## Producer and launch boundary

`bin/aify-model-selection.sh` adds synchronous scan hooks to SessionStart, PostModelSwitch and SessionEnd without replacing session capture, turn-start, Herdr or activity hooks. It adds none to UserPromptSubmit or Stop. `bin/aify-model-selection.mjs` delegates to `ModelSelectionReporter`; initialization runs after the actual matching lease claim and lifetime admission, before the runtime. Its hooks work only from the state it stored for exactly this lifetime. The launch step has no overall time limit: each thing it waits for has its own, and cutting it short would leave the whole session without saved picks. `--check`, preliminary `--shared`, anonymous and unclaimed starts initialize no producer. Old installed launcher text does not activate a new helper by itself; new launchers tolerate a partial helper directory.

The owner-only session folder holds `model-selection.json`: current lifetime, exact native path/domain and cursor, the switch events whose record has not been read, and the label and model of the last switch. It contains no service credentials, definition copy, report queue or selection journal. The folder's custody is judged once, at initialization, because judging it takes a process. Existing file locking serializes cursor claims; HTTP runs after the lock releases. Stale lifetime/lease owners cannot update the current cursor.

## Native witness and fence

Hooks only trigger scans. The witness is an exact supported non-meta, non-sidechain user or system/local-command `/model` command/completion pair in the same native session. The backticked `Set model to` completion must have a native UUID and the expected pairing fields. It may carry one of two known second lines: that `ANTHROPIC_MODEL` is set, or that Claude Code does not recognize the model. Cancel, failure, quoted prose, assistant/request models and unsupported shapes do not identify selections.

- Known resume file: capture its byte length before the native process starts. Its old records and any partial line already at the fence are excluded.
- Fresh launch with no resume/continue/fork/session-id selector or computed handle: synchronous SessionStart binds its exact target. An existing file is fenced at its current length. An absent file is bound at zero; no file/directory is created by binding. When that same target appears, scanning starts at zero and fixes its native file identity.
- Resume/continue/explicit handle: an absent file cannot acquire a zero fence. Forks are disabled because their transcript can contain copied history.
- A session that enters or leaves a git worktree takes its transcript along to another project folder. The same session id and the same file (volume, file number and creation time) at the new path go on from the same position, and reports keep the identity they were first sent with. A fresh transcript nothing has read yet has no identity; it is followed by session id alone, once its first path is empty. The first event after a resume in a worktree names the folder the agent was started in, where there is no transcript; the launched file stays in use.
- Later native session changes, another file at a new path, replacement, truncation, rewritten boundary bytes or an unreadable identity refuse rather than resetting history. A file absent at fresh binding may remain absent until its first record; once identified it cannot be rebound.

SessionStart, PostModelSwitch, SessionEnd and the turn-start hook's prompt check use the same incremental whole-line scan, lock and cursor. Normal wrapper EXIT performs a final best-effort drain before releasing lifetime/lease ownership, preserving the runtime's exit status. Each scan selects the latest complete native record, identified and ordered by its newline-terminated byte END offset, never by callback time, displayed value or UUID sorting. Distinct same-value picks are not deduplicated.

### When a pick is reported

Claude Code starts the PostModelSwitch hook before it writes the pick's record to the transcript, usually by about 100 ms. The hook therefore watches the transcript's folder, looks, and looks again after each change (`lib/look-until.mjs`). It stops at the `/model` outcome that carries the event's own `prompt_id`, saved or not, or after 2 s. The cursor lock is free while it waits. A record later than that is left for the next prompt, and is lost if the agent is killed before one.

PostModelSwitch is sent only when the active model changes. Saving the model that is already active, for example after choosing it for the session only, sends nothing. A session-only pick and a saved one send the same event fields, so the transcript stays the only witness.

The turn-start hook (`bin/aify-turn-start.mjs`) therefore looks at each prompt, in a worker thread of the process it already is (`lib/model-prompt-scan.mjs`):

- The brief never depends on it. Once the brief is ready, the hook waits at most 150 ms for a scan still running, then exits; a scan that misses that runs again at the next prompt. Without that wait, services that answer at once would cut every scan short.
- It reports a pick first and consumes it after, so a scan cut short, or one that finds no Env to answer, loses nothing. The next one sends the same position, which the receiver takes as a repeat. A report Env refuses is consumed.
- The hook ends the thread before it exits and removes a lock that thread still held.
- The first prompt to meet a pick without a model only notes it, which leaves a PostModelSwitch hook that started late that whole turn to store what its event named. If the next prompt meets the same pick, it consumes it and tells the operator.

A pick made without a model change is lost if the agent is killed before its next prompt and before a normal exit. If the PostModelSwitch hook is killed, the next prompt or the exit reports the pick.

No hook starts a child process. A lock another process holds is waited for, never investigated: only the launch and the EXIT drain ask the OS whether its holder is the process that took it.

A session launched with an earlier version keeps its registrations and its stored state, and runs this code once the package it points at is updated. A model hook it registered on UserPromptSubmit or Stop ends without reading the transcript. Its next picks are saved even if its launch step was cut off; only its EXIT drain then stays off until a restart.

A session that cannot save picks says so when it starts, in one line: the launch could not prepare it, or it was started with `--fork-session`.

**Known limit: `/clear`, and `/resume` or `/branch` inside a session.** Each of them puts the agent in another session, and from then on its picks are not saved. The session says so in one line at that moment. Restarting the agent turns saving on again. Compaction, `--resume` at launch and a git worktree keep the same session, so they are not affected. What a fix would need is in [issue 51](https://github.com/zimdin12/aify-wrapper/issues/51).

## The model that is saved

The launch report uses only the original explicit `--model VALUE` or `--model=VALUE`, not a definition/default added by the launcher. Missing/option-shaped values are not choices.

A native completion does not name the model: the transcript holds only the label Claude displayed and what was typed. The PostModelSwitch event does, in `requested_model`: the exact model, or null for Default, which is saved as `""`. The hook stores that by the event's `prompt_id` before it looks for the record, so a later prompt knows it too. The record with the same `prompt_id` decides whether the pick was saved or for this session only. An event whose record never appears saves nothing. The model need not be in any picker list.

A pick that no event announced saves the model already active. If its label is exactly the one the last switch displayed, it is that switch's model. Otherwise it is Default when Claude displayed `… (default)` for it, or the name that was typed, unless that contains a space, which only a label does.

A name is saved only if it is a non-empty, well-formed string without control characters, which the definition store accepts. Shared `settings.model` and subsequent request models are not selection receipts.

Any operator-forwarded ordinary `--settings` disables model-command reporting with one visible launch line, retaining the explicit launch report. Native settings order and operator semantics remain unchanged; this does not repair the separate pre-existing hook-carrier displacement limitation. `/config`, fast mode, forks and later native-session switches produce no model-command update; an explicit launch argument is still reported.

A pick without a model is reported as null, changes no definition, and is told to the operator in one line, once per pick, with the command to type. In a hook that line is the `systemMessage`, because Claude Code hides the stderr of a hook that exits 0. Claude Code shows a PostModelSwitch line at the next prompt, and drops it if another switch comes first. It discards everything a SessionEnd hook prints, so such a pick is left for the EXIT drain, which writes the line to stderr.

## Environment request contract

`POST /agents/:id/model-selection` uses the current instance's local descriptor under the selected home, a bare HTTP IPv4 loopback origin, no service credentials, no redirect following and a two-second transport deadline. Exactly these fields leave the producer:

| Field | Launch | Native completion |
|---|---|---|
| instance | Current env instance or held residents role | Same |
| lifetime | Current lifetime UUID | Same |
| harness | `"claude"` | `"claude"` |
| source | `"launch"` | `"model-command"` |
| session | `""` | Native session UUID |
| transcriptIdentity | null | Stable opaque native-file identity (producer SHA-256) |
| endOffset | null | Positive safe-integer native byte END offset |
| recordUuid | null | Native completion UUID |
| value | Exact explicit argument, or null | The model, `""` for Default, or null when it is not known |

Env admits the current identity before ordering or writes. Launch is admitted at most once and never after an admitted completion. The first completion binds the session/file domain for the lifetime. Higher offsets are eligible; exact duplicates are idempotent; older or conflicting same-position events cannot write another value. Advance the in-memory high water before compare-and-swap, including unresolved values and failed newer writes. Every eligible resolved re-pick rereads the current definition, so repeated A reasserts A after an external edit to B. Missing/invalid definitions are never created. Only an actual model change emits a change warning.

The receiver's fence is memory-only and resets on restart. Domain binding does not independently attest native files; the producer owns parsing, launch fencing and continuity. See the environment repository's `docs/MODEL-SELECTION-v1.md` for the receiver-owned contract.

## Limits and checks

A failed POST logs locally once for that attempt. Claude Code hides that log, so a pick lost this way is also told to the operator in one line: that aify-env refused it or did not answer. From a hook the native position is consumed, with no queued retry or replay; from a prompt check a report no Env answered is left for the next prompt. Hard kills, transport loss and unsupported commands cannot guarantee final delivery. Reporting failure does not fail the useful native launch.

`tests/model-selection-launch.test.js` executes the real rendered launcher into a sealed runtime that fires the registered effective hook commands, including the exact hook registrations, absent fresh files, resumed history, Herdr/activity composition, forwarded settings, a model in no picker list, a launch step slower than a hook may be, a pick found at a prompt and EXIT-only delivery. Its runtime writes a switch's record after the hook has started, as Claude Code does. `tests/model-prompt-scan.test.js` runs the real hooks as processes: a scan that throws, hangs or finds its lock held, and a recorder that sees any process they start. The reporter, parser/cursor and transport test files cover the value, identity and continuity guards. These fixtures never run a real agent runtime or start an environment daemon.
