# aify-wrapper

Launchers for coding-agent CLIs. A wrapper resolves the runtime, exports an identity environment,
points the runtime at an MCP bridge, and execs it with your arguments forwarded.

Four are here: `claude-aify`, `codex-aify`, `hermes-aify`, `pi-aify` (with `omp-aify` as an alias).

Each is a template rendered at install. Claude's launcher can be installed without the aify-comms service; the others need it.
aify-comms consumes this package pinned to a commit, the one copy of the templates.

The third repo is [aify-env](https://github.com/zimdin12/aify-env), which owns processes and terminals
on a host. It runs launchers rendered from these templates, and decides whether it may run one by
reading the `HARNESS_WRAPPER_VERSION` marker out of the file — the same marker `--check` reports.

## Install

```bash
./install.sh --all --service aify-comms --endpoint http://127.0.0.1:8800
```

`--all` installs a launcher for every harness runtime found on PATH, and nothing for the ones that are
absent. That is the point of this package: one command on a new host, however many harnesses it happens
to have. Use `--client <name>` instead when you want exactly one.

Detection reads the template's static runtime default without starting it: Pi needs `omp`, not an
unrelated `pi` executable. An unsupported or ambiguous runtime declaration is reported invalid and
skipped. Installer-time `AIFY_PI_COMMAND`/`PI_COMMAND` overrides do not redefine the default being
probed; those remain launcher-time choices.

```bash
./install.sh --client claude --service aify-comms --endpoint http://127.0.0.1:8800
```

Either writes into `~/.local/bin` (override with `--dest`). Run `./install.sh --help` for the rest.

On Windows each installed launcher and alias has a `.cmd` beside it for cmd and PowerShell. It runs Git Bash
by its full path. Reinstalling or re-rendering leaves an existing matching command untouched and refuses an
unrelated file. `--render-only` still exports just the Bash launchers. An installer that calls `render.sh`
directly uses `node lib/launcher-cmd.mjs check <absolute-launcher-path>` before rendering, `install` after a
successful render and `remove` when removing the launcher. `check` prints each launcher whose `.cmd` has to be
written, so without output `install` can be skipped. The helper manages only the `.cmd`.

Use `./install.sh --client claude --no-own-service` to install Claude without an own service.
Do not pass an endpoint, service or bridge options. The launcher adds opted-in registry tools without
adding a service bridge, channel or service hooks of its own. Claude's user and project settings
still apply. The wrapper's strict MCP mode, `HARNESS_MCP_COMMAND` and `--shared` require an own service.
The installer never selects this mode automatically; use the flag again when reinstalling. The guided
aify-env installer renders this Claude launcher when aify-comms is not connected, and skips the others with the reason.
On Windows run it from Git Bash: from PowerShell or cmd a bare `bash` is WSL's, and installs into WSL instead.

A source checkout fetches its pinned aify-env dependency into the checkout's `node_modules` on
first install or when the local version or revision differs from the lock. This step needs npm
and network access if the package is not cached. It omits optional dependencies and runs no
build scripts. With the exact dependency already installed, the installer does not call npm.
A failed bootstrap leaves the existing launchers and render records untouched.

The launchers find this package's own `bin/` and `lib/` in the directory the installer runs from (override
with `--wrapper-dir`), never through a service's bridge, so the order of the two installs does not matter. The
claude, codex and hermes launchers read a named agent's definition with `bin/aify-definition.mjs` there, and the
installer refuses (78) to write them when `--wrapper-dir` names a directory without it. pi's launcher reads no
definition and is not held.

### The registry

```bash
./install.sh --all --service aify-comms --endpoint http://127.0.0.1:8800 --registry ~/.aify/services.json
```

`--registry` names the service registry a launcher is built against; it defaults to
`~/.aify/services.json`, which is where each installed service writes its own entry. The launcher bakes
in a FINGERPRINT of what it was built from, so `aify-wrapper-check` can tell you later that the registry
has moved on and the launcher has not. An owned install requires `--service`. For Claude, that
service must also declare its channel in the registry. Run the service's installer to register it
before installing the owned Claude launcher.

The entry schema every service's installer writes, and the rules this package refuses a registry by,
are the contract in [docs/REGISTRY.md](docs/REGISTRY.md). Since 0.8 an entry with
`"sessionInject": {"mcp": true}` puts its MCP servers into every claude (default mode) and codex session.

Then, before you trust a launcher you just installed:

```bash
claude-aify --check
```

**Only on one you just installed.** A launcher predating the contract does not know `--check` and will
forward it to the runtime, which launches the harness instead of answering. That is why
`aify-wrapper-check` exists: it READS the launchers rather than running them, so it is safe to point at
whatever a host already has.

`--check` resolves the whole configuration, prints it, and **starts nothing**. That is not politeness.
The rule behind it was learned the expensive way: running a launcher to see whether it worked once
superseded a live environment bridge and reaped every managed worker under it. A launcher needs a way
to be asked without being run.

The report names the **wrapper-selected permissions** and winning source: the unattended bypass
default, or the last permission switch that the existing parser recognized. Claude/Codex report
bypass/omitted; Hermes/Pi name the selected flag (Hermes' default TUI path only). `--safe`/`--no-auto`
omit the wrapper's bypass flag; passthrough arguments, runtime settings and external policy may still
bypass approvals. This is not a claim about final runtime permissions.

`claude-aify` refuses its bypass default when the actual POSIX uid is 0. Non-root use is recommended;
`--safe` omits wrapper bypass. In a deliberately isolated sandbox only, explicit `AIFY_ROOT_SANDBOX=1`
allows the root bypass path and exports native `IS_SANDBOX=1`. Inherited `IS_SANDBOX` alone does not
permit it, and root/container detection never enables the exemption automatically.

Forwarding native `--settings` to `claude-aify` may replace the wrapper's hooks, including status and
file activity. The wrapper warns once and leaves the operator's settings unchanged; it does not merge
or reorder them. Last-settings-wins is modeled by the regression fixture, not newly qualified against
the native CLI by this warning change.

| Option | Meaning |
|---|---|
| `--client` | `claude`, `codex`, `hermes` or `pi` |
| `--endpoint` | the coordinating service, baked in as the fallback. Required: a wrapper will not guess one |
| `--dest` | where to install (default `~/.local/bin`) |
| `--bridge-dir` | directory holding the MCP bridge (default `~/.aify-comms/mcp/stdio`) |
| `--native-base` | the bridge's install root (default `~/.aify-comms`) |
| `--wrapper-dir` | where the launchers find this package's `bin/` and `lib/` (default: this package's own directory). Resolved to an absolute path before it is baked in; one that is not a directory is refused |
| `--host-repo` | your checkout, for hooks that run from source |
| `--set KEY=VALUE` | an extra placeholder, repeatable |
| `--render-only DIR` | render into `DIR` without installing launchers or writing render records; source dependency bootstrap still applies |

### Connecting a service: `aify-wrapper-connect`

Writing a service? Start with [the HTTP MCP integration guide](docs/SERVICE-INTEGRATION.md).

```bash
aify-wrapper-connect aify-comms http://127.0.0.1:8800 --key-file ~/comms.key --approve <digest>
```

It registers one service on this host from the spec the service serves at `/.well-known/aify-service`, so
nobody types an entry by hand. In order:

1. **Prepare.** It fetches the spec with no key and refuses a redirect, a non-JSON or non-200 answer ("serves
   no spec"), a spec naming another service, and any route off the service's origin. It also refuses a `fixed`
   that sets `endpoint`, `mcp` or a credential reference, an unknown field such as a `command`, and an artifact
   nobody approved. Nothing has read or written a credential yet.
2. **Stage.** Each new key goes into aify-env's store through `aify-env credential set`, under a fresh
   reference. A key travels on stdin (`--key-stdin`) or in a file (`--key-file`), never in argv.
3. **Probe.** It checks `/health`, then each probe a secret names: no key gives 401, a wrong key gives 401, and
   the key gives 200, with the real key sent last. A redirect at any point aborts.
4. **Validate and publish.** The candidate must pass the registry parser and `aify-env registry check`. It is
   then written under `<registry>.lock`, only if the file still holds what step 1 read, and read back.
5. **Settle.** Staged keys are removed only when nothing was committed. Old references are never removed; they
   are reported `cleanup-pending`. The launchers are re-rendered from their render records, and only after a
   commit.

The entry is the published one with the spec's fields over it, so `secretsCredentialRef`, `advertise` and any
other field the spec does not name survive. That includes a field an earlier spec's `fixed` set and this one does
not: connect cannot tell it from one the service's own installer wrote, so it reports it ("published, not in this
spec; not removed") and removes it only when asked, with `--drop <field>`. `--drop` takes only a field a spec's
`fixed` can set and this spec does not, and is refused before anything is staged otherwise.

For each new stdio server, connect records the absolute path of the stack's Node and the absolute path of the
entry file. Only when there is no `stack.json` does it record the Node running connect. A malformed record or a
missing recorded Node stops the connect before publication. Reconnect a service to update its existing entries.

An artifact is approved by the exact digest of its `{kind, source, sha256, entries}`: one listed in
`lib/artifact-catalogue.json` (empty for now), or one passed as `--approve`. A refusal prints the digest it
needs. A `file-set` must already be at its install root (`~/.<service>/mcp/stdio`, or `--file-set-root`). The service
serves its manifest at `manifest.path`: `sha256sum` lines, fetched with no key, whose bytes must hash to the
artifact's `sha256`. Every listed file must match its line, and every entry must be listed; files on disk the
manifest does not list (node_modules, untracked files) are reported, not failed.

A `package` from git is approved by `{kind, repo, entries}`, and its revision comes from the spec. That revision must
be a full 40-hex commit, and the artifact carries no `sha256`. After the probes pass, connect runs
`npm install --prefix ~/.aify/packages/<service>/<id>/<revision> --ignore-scripts=false --allow-git=all --omit=optional github:<repo>#<revision>`
(`--package-root` and `--npm-cli` override where it installs and which npm it runs). The flag asks npm to omit
optional dependencies from new bridge prefixes. Scripts stay on because a package can build in `prepare`, and
npm may still install optional build dependencies in its temporary Git checkout. Connect reuses a verified prefix
at the same revision, including any optionals already there. The install goes into its own prefix rather than `-g`,
one per service and revision. It touches no global npm state, a failed reconnect cannot touch the files the live
entry runs, and npm records the installed commit in that prefix's lockfile. Connect reads that commit back and refuses anything other
than the spec's revision. Every entry must be a bin the installed `package.json` declares and must exist on disk. The server
runs that bin's file with the absolute node. A Git package may instead set `entries: []`. Connect then requires
no declared bins and an `aifySkills` field in the installed `package.json` with just `directory`, naming an existing,
portable, package-relative directory. Connect refuses links along that directory path. The package still needs its
own approval and exact revision. It appears in the same `--report-file` record and supplies no MCP server. aify-env
checks the contents and places the skills. A `pending` artifact, and one the service serves, gets no MCP entry; the
report says why.

`install.sh` records what each launcher was rendered from in `launchers/` beside the registry
(`RENDER_RECORD_DIR`, which `render.sh` honours only when a caller sets it): the template's sha256, its name, the
launcher's path, the launcher's own sha256, the native path of its aify-wrapper, and its pairs without those the
registry decides. No render record is added to the launcher directory, which is on PATH. aify-comms records normal installations too; its `--emit-wrappers`, and this installer's
`--render-only`, do not. A launcher with no record, or one rendered from another template, is reported stale by connect and left alone,
never re-rendered from guessed values.

**After an update of the stack,** a launcher that runs a package folder the stack has replaced moves to the new one, also
when the template changed. The re-render does this only when it is the aify-wrapper that the stack's record names now
(`stack.json`, aify-env's `docs/STACK-INSTALL-v1.md`), so an older copy started by hand cannot take launchers back. A
launcher that was changed by hand is reported stale and left alone. When the new template cannot be rendered, the row
says `failed`, and the old launcher and its record stay as they are.

Exit codes: 0 published, 78 refused with nothing published, 75 the publish outcome is unknown (the staged keys
are kept, since the registry may name them).

### Updating

Re-run the installer. A launcher is generated text, so an update is a rewrite of that text -- there is
no in-place upgrade and nothing to migrate.

```bash
git pull && ./install.sh --all
```

`--endpoint` is required for a FIRST install and this refuses to guess one: an agent pointed at the
wrong service is a worse outcome than an install that stopped. On a reinstall it is optional, because
the endpoint is already baked into the launcher in `--dest` and gets read back out of the file. The
installer prints which one it reused; passing `--endpoint` overrides it.

Reading, not running. Asking a launcher for its endpoint by executing it would start a coding-agent
runtime, which is a large side effect for a question.

### Which transport the runtime uses for MCP

```bash
./install.sh --all --endpoint http://host:8800                     # stdio (default)
./install.sh --all --endpoint http://host:8800 --mcp-transport http # the service serves MCP
./install.sh --all --endpoint http://host:8800 --service my-service # launchers for another service
```

`stdio` spawns the service's own bridge from this host. That is the only reason a host carries a copy
of the service at all -- on aify-comms it is 92 MB under `~/.aify-comms`. `http` points the runtime at
`<endpoint>/mcp/http`, with the agent's id in a header.

Default is stdio, and a launcher rendered today is byte-identical to one rendered before the flag
existed. Repointing a live fleet's transport is the operator's call, not an upgrade side effect.

The URL is built from the endpoint the launcher RESOLVES at run time, not the install-time literal.
Baking it is a real bug this pattern already fixed once: a strict-mode session announced one endpoint
while its bridge talked to another.

## Which service the launchers are for

An owned install requires `--service <name>`; there is no default. The name lands in a JSON key and a
shell word, so only letters, digits, `_` and `-` are accepted. Start with the service's updated installer
to register it; an owned Claude launcher refuses an entry without a channel declaration. Use
`--no-own-service` for registry-only Claude.

The default native base is `~/.$SERVICE_NAME` for the supplied service. The bridge path comes from
`--bridge-dir` or the native base. Channel names and endpoint overrides come from the registry entry;
see [the owned service launch contract](docs/contracts/owned-service-launch.md).

## The channel without the development-channels prompt

`claude-aify` loads aify-comms' channel one of two ways:
- the development channel (`--dangerously-load-development-channels server:aify-comms-channel`), which
  shows a warning dialog at every start;
- the `aify-channel` plugin (`--channels plugin:aify-channel@aify-local`), which shows none. Claude Code
  admits a plugin channel without the dialog once managed settings list it in `allowedChannelPlugins`.

The plugin is rendered for this host's bridge (`lib/channel-plugin.mjs`). Its server runs aify-comms'
`claude-channel-plugin.mjs` with `node`, so Claude itself is the channel's parent.

```bash
node lib/channel-install.mjs install --bridge-dir <bridge>   # bridge checked, policy merged, plugin installed
node lib/channel-install.mjs check [--bridge-dir <bridge>]   # the route claude-aify would take, and why
node lib/channel-install.mjs remove                          # plugin, marketplace and our per-user policy entry removed
```

On Windows the policy is the per-user value `HKCU\SOFTWARE\Policies\ClaudeCode` → `Settings`.
Per-user does not mean writable without elevation. When Windows Policies permissions deny the write,
the install exits 78 and prints the exact command with absolute paths and PowerShell quoting.
Open **PowerShell as Administrator under the same Windows account**, then run that command once.
Using another account would write that account's HKCU instead. Return to the normal unelevated shell
afterward. Do not change the Policies ACLs or run the coding-agent runtime elevated.

The install **merges** into the value, because it is the user's whole per-user policy
and `allowedChannelPlugins` replaces Anthropic's default channel list. When an admin policy is in charge,
the install reports that and writes nothing. On Linux and macOS, a known root invocation prepares a genuinely
absent managed policy through the existing policy-only owner, rereads admission and installs the plugin in
root's selected HOME in the same call, with one warning recommending non-root use. A non-root invocation
still exits 78 with one policy-only `sudo` command when preparation is needed; the installer never runs sudo
itself. Paste that command and rerun as the same non-root user, or let a consenting install chain invoke the
policy action before connect and continue as that user. The helper creates only the absent canonical
`managed-settings.json` and leaves existing admin files and drop-ins untouched, including empty, malformed
or unreadable input. Existing policy needs its administrator.

Claude starts every configured channel server, so a session runs both the user-scope `aify-comms-channel`
server and the plugin's. The launcher exports `AIFY_CHANNEL_ROUTE`, and each server reads it to decide
whether it claims messages (aify-comms `channel-producer.mjs`); the other has no effect. The plugin route
is taken only when every channel server the session runs declares that gate
(`export const CHANNEL_PRODUCER_GATE = 1;`). That covers the plugin's entry and the `claude-channel.js`
beside it, plus the scripts in the user scope, the folder's local scope, its `.mcp.json` and the
launcher's session config. Anything less means the development channel, whose server the install never
removes. When neither route has a server, the launcher refuses to start and names the repair.

On the plugin route, channel events arrive as `<channel source="plugin:aify-channel:aify-comms-channel">`.
Evidence: `docs/evidence/2026-10-22-channel-plugin`.

## The contract

The current [launcher contract](docs/contracts/harness-wrapper.md) describes these six inputs, their
runtime-specific usage and legacy fallbacks. The original comms design is linked there as history.

| Input | Meaning | Required |
|---|---|---|
| `HARNESS_ENDPOINT` | base URL of the coordinating service | yes |
| `HARNESS_MCP_COMMAND` | command that starts the MCP bridge the runtime should load | no |
| `HARNESS_IDENTITY` | opaque id for this agent, exported to the runtime | no |
| `HARNESS_ROLE` | opaque role string | no |
| `HARNESS_CWD` | reported cwd hint; the host sets the actual process cwd, and the launcher does not chdir | no |
| `HARNESS_EXTRA_ENV` | `KEY=VALUE` lines exported before launch, except names beginning `AIFY_` or `HARNESS_` in any letter case, which are skipped with a line on stderr | no |

Precedence is **flag > `HARNESS_*` > legacy `AIFY_*` > the value baked in at install**. An explicit
argument beats ambient environment because that is what typing it means.

**Its agent's definition (0.8).** When the agent has a definition, `~/.aify/agent-definitions/<id>.json`
written by aify-env, the launcher reads its role, model and effort as defaults: below a flag and the
environment, above the built-in default. It reads the file and never writes it, for the id it resolved
(a resume handle that names the agent counts). A missing file is the old behaviour. An invalid file, or
one defining another harness, refuses the launch with 78 unless `--aify-ignore-definition`, because
starting without the definition the operator wrote would look like honouring it. A managed start takes
only the instructions from the file: aify-env hands it the rest, already checked. When it cannot read them,
it says so and starts without them.

**Named Claude conversations.** An explicitly named operator launch can resume its own persisted
service pin when the optional comms helper and selected-profile transcript are available; otherwise
it visibly starts fresh. Native selectors and matched managed-fresh intent win. `--new-session` is
the wrapper's explicit fresh escape. See [conversation precedence and the bridge contract](docs/CLAUDE-CONVERSATIONS.md);
the wrapper half does not install or implement the comms helper.

**Explicit Claude model choices.** Named, lease-owning Claude launches can report their original
`--model` argument and completed native `/model` selections to aify-env, which alone updates the
existing definition. This requires the environment's model-selection receiver; an unavailable receiver
logs the failed attempt without failing the launch or queuing a replay. See
[the producer/receiver contract and qualification limits](docs/MODEL-SELECTION.md).

**Its agent's instructions.** A claude definition's `agent.instructions` is written to
`~/.aify/sessions/<id>/instructions.txt` (a folder only its owner can open), and Claude gets it with
`--append-system-prompt-file` and `--system-prompt-snapshot off`, so a resumed conversation picks up today's
text rather than the text it started with. Empty instructions remove the file. A managed launch takes them
only from the revision aify-env admitted it at (`AIFY_DEFINITION_INCARNATION`, `AIFY_DEFINITION_REVISION`): a
definition edited, withdrawn or unreadable since then refuses the start with 78, and an aify-env that sets
neither starts it without them, saying so. Codex and hermes cannot
take instructions yet, so their definitions with instructions refuse with 78. **Instructions are no place for
secrets:** the text sits in a file on disk and in the model's context, where the agent can repeat it.

`HARNESS_ENDPOINT` uses `${HARNESS_ENDPOINT-...}`, not `${HARNESS_ENDPOINT:-...}`, and the difference
is deliberate: an explicitly **emptied** endpoint is a configuration error, not an unset one. A host
that cleared it gets exit 78 rather than an agent quietly talking to a service nobody named.

`HARNESS_MCP_COMMAND` is the input that makes these reusable. A wrapper otherwise knows where one
particular service keeps its bridge; with this it loads whatever the host names. Claude honours it.
Codex, hermes and pi accept it and **report it as unused** through `--check`, because their MCP servers
are registered at install time by the client's own tooling rather than by the launcher. A wrapper that
silently swallowed the input would be claiming a job it does not do. Codex additionally takes the
registry's opted-in session servers as `-c` words baked in at install ([docs/REGISTRY.md](docs/REGISTRY.md)),
which its `--check` reports on a `session` line of its own.

A service that opts into every session (`"sessionInject": {"mcp": true}` in `~/.aify/services.json`) reaches claude
and codex sessions through their launchers. **For hermes it reaches every hermes session on the host**, hermes-aify
or not: hermes has no per-session way in, so `install.sh` writes the server into the user's hermes config through
hermes' own `config set`, marked as ours, and never over an entry the operator wrote. While hermes runs, the change
waits for the first hermes-aify start that finds none, so a running agent never reloads mid-session; `aify-wrapper-check`
shows it pending. See docs/REGISTRY.md.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | the runtime exited normally, or `--check` passed |
| `75` | start refused: the agent already has a live instance on this host (see below) |
| `78` | configuration invalid: a required input is missing or empty, or the agent's definition cannot be used |
| `127` | the runtime CLI is not on PATH |

Any other code is the runtime's own, passed through unchanged. A runtime can also exit with one of the
codes above for its own reasons, so a `75` or `78` is the launcher's only when it printed why.

### One live instance per agent

Before the runtime starts, a launcher claims a lease for its agent id at `~/.aify/agents/<id>.json`
(directory overridable with `AIFY_AGENT_LEASE_DIR`). The code is `lib/agent-lease.mjs`, called through
`bin/aify-agent-lease.mjs` and `bin/aify-lease.sh`. A launch with no agent id, or a `--shared` launch
that hands the session to the host, does not claim; the host's own run of the launcher does.

**Start intent.** `start` or `replace`, decided in this order:

1. `AIFY_START_INTENT`, or the launcher argument `--aify-start-intent=start|replace`, which is consumed
   and never reaches the runtime. An invalid value means `start`.
2. A launch made from **inside a running agent session** (a session marker is set) means `start`. Only the
   word on its own command line replaces anything there: the environment's mode belongs to that session and
   is dropped, so nothing else left can tell a host's managed launch from a person at a terminal.
3. A managed launch (`AIFY_SESSION_MODE=managed`) means `start`.
4. A person who **names the agent on the command line** (`--aify-agent` or `--agent-id`) means `replace`.
5. Anything else means `start`: an identity taken from the environment (`AIFY_AGENT_ID`,
   `HARNESS_IDENTITY`) or recovered from a conversation (`--resume <id>`) is a guess about who is meant,
   and a guess never ends a live instance. On 2026-09-15 one came from a pane that had inherited another
   agent's session, and replaced that agent.

**A shell inside a running agent session hands a start none of that session.** When `AIFY_AGENT_LEASE` or
`CLAUDE_CODE_CHILD_SESSION` is set, the launcher first unsets the conversation that session holds
(`CLAUDE_SESSION_ID`, `CODEX_THREAD_ID`, `HERMES_SESSION_ID` and the rest) and its start intent. It also
unsets the session's agent id, role, cwd, mode, terminal and model, keeping them only for a command that names
the agent this environment belongs to -- or names one where the environment names nobody, which is a host that
composed the launch (an aify-env started inside a Claude Code session passes a marker on to its workers). So a
bare launch starts anonymous, and one agent's shell starting a DIFFERENT agent hands it none of this session's
values, which would otherwise have that agent reporting itself in the first one's terminal.
The lists are in `lib/inherited-session.mjs`, and the launcher prints one line naming what it dropped. An
intent given as `--aify-start-intent=` is the command's own and is kept. `herdr-aify` starts its Herdr server
without any of these, so no pane inherits the session it was run from.

**When the agent is already running on this host:**

- `start` is refused with exit 75 and a message naming the live process.
- `replace` stops the live instance and every process it attached (the codex app-server, the hermes
  delivery loop and gateway), then starts.
- A launch inside the agent's own live instance (it inherited that instance's `AIFY_AGENT_LEASE`, or the
  instance is its ancestor) is refused with 75 whatever its intent.
- If a recorded process is still running but the host cannot read its process table, the start is
  refused with 75. Retry.
- If another start of the same agent has held the lock for over a minute, this one gets 75.

Leftovers of a dead instance are always stopped, whatever the intent. A pid is stopped only when it is
provably the recorded process (by its start time, or because it was seen alive before that process
started). The claimer's own ancestry is never stopped, and another agent's leased processes are never
crossed into.

**Nothing that hosts another agent is stopped.** A process whose tree holds another agent's leased process
(a Herdr server or an aify-env started from this agent's shell, with agents inside it) is left running. A
replace of a live instance that hosts one is refused with 75 and says so, because ending it would end that
agent too. A dead instance's leftover that hosts one now belongs to that agent and stays. On Linux, processes
are signalled one by one, never as a process group, so another agent that shares the group is not reached.
A daemon started from the session that hosts no agent is still stopped with it.

**Start times survive a clock step on Linux.** A process's start is computed from the boot time, which the
kernel derives from the wall clock at each read. The first reader after boot keeps that boot time in
`/dev/shm/aify-boot-<uid>-<boot id>`, and later readers use it, so a clock step does not turn a live instance
into what looks like a reused pid. Those start times are then on the anchor's clock rather than the wall
clock, and the two drift apart (121 s on this machine's WSL, a day after the anchor was written), so anything
compared against a wall-clock moment -- a lock holder's, hermes' own record of when it started -- subtracts
that offset first (`anchorOffsetMs`). Everything the lease writes down is on one clock.

The launcher exports `AIFY_AGENT_LEASE` (its own pid) to the runtime so detached helpers can attach to
the instance.

**An agent that ends leaves nothing running, however it ends.**

- **A clean exit** stops every process the instance attached, then releases the record.
- **A killed launcher** (a closed terminal, `taskkill`, a host tier stopped hard) runs no exit path.
  So every claim also starts a **watch**: one small detached process outside the launcher's tree. When
  the instance ends, the watch stops what it attached and every process it left running, then exits.
  It also exits as soon as the record names another instance, or none.
- **Anything that will not stop**, or a process table that cannot be read, keeps the record. The next
  claim stops what is left.

`AIFY_AGENT_LEASE_WATCH=0` starts no watch; the suites set it where they judge the claim alone.

**Failure is open, except for the refusal.** A helper failure (a bad argument, an unwritable directory)
prints a warning and lets the launch through without the guarantee; a missing helper, or no `node` on
PATH, lets it through without a word. A failed claim exits 70, and the launcher then does not export
`AIFY_AGENT_LEASE` or act as the holder: only a claim that succeeded holds the lease. The launcher loads
the helper from its own wrapper directory, `@@WRAPPER_DIR@@/bin/aify-lease.sh`, and the helper finds its node
half beside itself.

**It heals itself.** A dead or reused recorded pid is handled by the next claim, and an abandoned lock is
taken over when its holder is gone or after 2 minutes. Reset by hand only when a refusal names a process
that really is gone: delete `~/.aify/agents/<id>.json` and `<id>.json.lock`.

Linux resident records identify the waiting launcher, not its runtime child; see
[resident process identity and reader compatibility](docs/RESIDENT-START-TOKEN.md).

## Templates

`wrappers/*.sh.in` are ordinary bash with two additions: `@@TOKEN@@` placeholders a host substitutes at
install time, and `#|` lines that document the template and are stripped from the output.
Render keys/values are validated before publication; runtime JSON scalars are checked at launch.
Windows backslash paths are encoded for their context rather than broadly banned. See [input boundaries and refusal behavior](docs/INPUT-BOUNDARIES.md).

The common extra-env filter and shared-host operations live in `bin/aify-launcher-common.sh`; its header
is the v1 positional call contract. Rendered launchers source the installed package's live helper, so
later helpers keep v1 or add v2 names. Cleanup stays in each launcher. A partial copy missing the helper
still answers `--check` and names it, but real extra-env/shared use refuses78; an earlier independent
missing-runtime refusal still wins. Normal installation rejects that partial wrapper directory;
`--render-only` remains available for deliberate rendering without a complete runtime helper tree.

| Placeholder | Supplied by |
|---|---|
| `@@ENDPOINT@@` | `--endpoint` |
| `@@WRAPPER_VERSION@@` | this repo's `VERSION`, so `--check` can report what it is |
| `@@BRIDGE_DIR@@` `@@NATIVE_BASE@@` `@@SCRIPT_DIR@@` | `--bridge-dir`, `--native-base`, `--host-repo` |
| `@@WRAPPER_DIR@@` | `--wrapper-dir`, defaulting to this package's directory. `render.sh` has no default: a host that renders through it names the directory |
| `@@HERMES_PLUGIN_PATH@@` `@@HERMES_STDIO_DIR@@` `@@HERMES_TUI_DIR@@` | `--set`, defaulted from the above |

A placeholder the host does not supply is refused at render with exit 78. Left alone it would reach
the launcher as literal `@@TOKEN@@` text and break at the moment somebody tried to start an agent,
long after the install reported success.

Hermes needs three the others do not, because they cannot be derived from a checkout: a plugin path
converted for a native-Windows runtime, a bridge directory in a form Git-Bash `node` can open, and a
prebuilt TUI bundle that is baked only when it exists. An empty TUI dir means "locate or build it as
before", which never breaks.

## Version skew

A launcher is generated **text**. Restarting it changes nothing; only reinstalling does. That is the
opposite of the bridge it points at, which is a running process that keeps whatever it loaded at boot.

`--check` reports the wrapper's own version so a host can tell what it has. Whether the installed
launchers are current is answered by `aify-wrapper-check` (below), which reads them without running
them and says REINSTALL, where aify-comms' `bridge-current` says RESTART. It checks registry drift and
template provenance against the launcher's own baked helper package, not the checker's package on PATH.
A generated template digest wins over version-only skew, so a version bump with unchanged template bytes
does not force reinstall. Without usable generated provenance a known owner-version mismatch is stale;
otherwise the result is unknown, even for equal versions. A surviving legacy render record is not proof
that its target still holds the recorded bytes. Re-run the owning package's installer to stamp provenance;
an older pinned producer may need upgrading first. Updating the global checker or restarting agents is
not that remedy. `--strict` fails unknown as well as stale. This check used to live in `aify-comms doctor`
as `wrapper-current` and has left it.

## Where the runtime is loaded from

Point `--bridge-dir` at a **fast local path**. Where aify-comms keeps its bridge on a 9p/WSL2 mount the
bridge takes about five seconds to load, and hermes' MCP discovery window is a hardcoded 0.75s: the
result is a hermes that starts perfectly and silently has no tools. A native copy loads in about 0.3s.
This is not a performance nicety.

## Tests

```bash
npm test
```

`npm test` runs the suite through `tests/run-in-a-temp-root.mjs`, which gives it one temporary root and
deletes it afterwards. `npm test -- tests/<file>.test.js ...` runs only those files, under the same root and
with the terminal's agent session stripped the same way.

Before sealing HOME, the runner resolves peer sources: explicit `AIFY_ENV_REPO`, `AIFY_COMMS_REPO` and
`AIFY_DASHBOARD_REPO`, then an adjacent named checkout, then the original home's `projects/` directory.
An invalid explicit path refuses instead of selecting another checkout. `AIFY_ENV_SCHEMA_REPO` is a
separate, fail-closed contract-source override. `AIFY_TEST_CHECKOUTS` prints resolved paths/source kinds
and Git HEADs, not credentials or proof that every listed peer was exercised. Source archives without
their own Git root report a null revision. Required integration prerequisites refuse as `NOT_RUN` with
a nonzero result; optional missing coverage is named separately. Unrelated selected unit tests do not
require every peer. The packed session-key test uses the published comms data fixture, not a comms
checkout. Codex registration and the managed Claude producer still require real comms source, and
WSL placement still requires real dashboard source. An env-only checkout is not a full-suite test environment.

**Before a pin or tag**, run the full qualification from Windows Git Bash. Have `node:22.20.0-bookworm`
locally in Docker. The run packs committed wrapper HEAD once and verifies that tarball's SHA-256 in both
required legs. Windows checks the actual ACL and restricted PATH; Linux checks real links and uses that
same artifact in the full suite. A missing leg, artifact or fixture refuses the run.

```bash
scripts/test-linux.sh --log qualification.log      # committed HEAD, both packed legs and the full Linux suite
scripts/test-linux.sh --worktree --packed-only     # both packed legs for development, no sibling archives
scripts/test-linux.sh --worktree tests/x.test.js   # chosen files only, not a release receipt
```

For the full suite, the script archives `AIFY_COMMS_REPO` and `AIFY_ENV_REPO` (or the adjacent checkouts)
alongside the wrapper. It reports the candidate hash, source revisions and actual exit status. The packed
check installs offline using the cache populated by `npm ci`. The qualification does not pull images and
removes its container and scratch files when it exits. Also run the other Windows-specific tests selected
from the files themselves:

```bash
npm test -- $(node scripts/windows-only-tests.mjs)
```

They render each launcher and run it, rather than reading the templates. A wrapper's failure mode is
silence, so a test that only reads text cannot see it.

## Herdr

Two commands and a plugin, so agents launched through these wrappers survive a machine restart as
themselves. Full design, the measurements behind it and the limits are in [HERDR.md](HERDR.md).

**Ordinary Herdr keeps aify agents.** Start `claude-aify` in a Herdr pane, reboot, and it comes back
as `claude-aify` rather than as a bare `claude`. Panes running a bare agent keep Herdr's own native
resume and are not touched.

```bash
aify-herdr-pane install          # link the plugin — once per machine, nothing restores without it
aify-herdr-pane status           # what is recorded, and which pane each record is in
aify-herdr-pane restore          # run the restore now instead of waiting for a restart
herdr plugin unlink aify.wrappers
```

The wrappers do the rest by themselves: each labels its own pane and records the exact command it was
started with, gated on `HERDR_ENV` so an ordinary terminal launch pays nothing. It can never fail a
launch, and its diagnostics go to `~/.aify/herdr/claim.log` rather than to nowhere.

**`herdr-aify` is a separate Herdr with two modes**, and the argument picks the LIFETIME:

```bash
herdr-aify                       # this host's persistent Herdr: resident sessions, no aify-env
herdr-aify env                   # an isolated instance with a dedicated aify-env in its first space
herdr-aify env --no-attach       # the same, headless: without a terminal, plain `env` refuses
herdr-aify --status              # what previous invocations left (spent = used, not dead); `current` and `serving` say which one runs
herdr-aify --stop                # end this host's resident herdr, from any shell
herdr-aify env --stop            # end the env instance: its herdr, aify-env and every managed worker
```

`env` is the isolated one: its own socket and config roots, a dedicated `aify-env` in its first
space. Since 0.8.6 leaving it DETACHES, as the plain one does: the env and its workers keep running, a
second `herdr-aify env` attaches to the same instance, and `herdr-aify env --stop` ends that Herdr, the
env and its workers. A new invocation, once the old one has ended, cannot adopt its processes. Plain
`herdr-aify` is ONE persistent Herdr with wrapper support, where leaving the session DETACHES and the
next launch comes back to the same spaces and the same agents. `herdr-aify --stop` ends that one, and
only that one.

It does not touch an ordinary Herdr on the same machine, and it does not need the plugin. It also
does not need `herdr` on your PATH — Herdr only puts itself on the PATH of the shells it starts, so
the launcher resolves the binary itself and names every place it looked if it cannot.

**`--stop` is for how Windows ends a command.** Only a console Ctrl-C or a window close delivers a
signal, so a launcher ended any other way leaves its Herdr and its dedicated env running with an
owner pointer nobody will clear. `--stop` reads that pointer and reports whether the server really
went.

**If a command here prints nothing, the package needs re-linking.** npm creates bin shims at install
time, so a command added since the last `npm link` has none — and both of these were installed and
INERT for a day because of it. `npm link` in this checkout, or reinstall the package.

## Checking what is installed

```bash
aify-wrapper-check            # registry and owning-template provenance, without starting anything
aify-wrapper-check --json
aify-wrapper-check --strict   # exit 1 when anything is stale, unknown or refused, or a stack command failed
```

**It reads. It never runs a launcher.** A wrapper built before the harness contract does not know
`--check` and forwards it to the runtime, so a checker that asks instead of reads starts an agent.
There is a test that plants a launcher which would leave a sentinel file if it ever ran, and requires
the sentinel not to exist.

Three states: **current**, **stale** (known registry, template, version or alias disagreement), and
**unknown** (unreadable or unavailable evidence, including legacy provenance). Text and JSON name the
source of disagreement; JSON's existing `installed`/`expected` fields stay registry fingerprints, with
additive typed `reasons` for other evidence. Aliases must agree with their primary. A host with no
launchers is not "fine"; nothing was verified. See the [staleness contract](docs/contracts/launcher-staleness.md)
for generated metadata, owning-package selection, strict exits and the unchanged `hermesConfigPending`
interface. Current is not a per-launch capability guarantee.

When aify-env installed the stack's own Node and commands (its `docs/STACK-INSTALL-v1.md`), the check also says which of
them would not start as installed: a changed or missing file, a command PATH does not find, or another file PATH finds first,
such as one in a version manager's folder. Each line names the step that repairs it.

The remedy for a launcher is **reinstall**, never restart. Relaunching an agent runs the same launcher text again, so
nothing about the launcher changes until the file does.

## Known issues

- **Per-launch files pile up in the session's temp when a launcher is killed.** aify-env stops a launcher with
  TerminateProcess, so its EXIT trap never runs, and claude-aify's `aify-mcp.*` (strict mode's config) and
  `aify-hooks.*` (its hook settings) stay behind: 59 and 49 of them on one host on 2026-10-28, against 7 live
  sessions. Neither carries a key. Files that do (the per-session MCP config with each service's `X-API-Key`) are
  written to the agent's owner-only `~/.aify/sessions/<agent id>/` instead, one per agent, so a kill leaves one
  owner-only file that the next launch replaces.
- **A hermes whose program is neither `hermes` nor a python, and whose command line cannot be read, is not seen.**
  The pending hermes config change applies only when no hermes runs, judged by each process's image name and
  argv (`lib/hermes-pending-config.mjs` `runsHermes`). A python or nameless process whose command line cannot be
  read counts as possibly hermes, and holds the change back. A process whose image is plainly another program does
  not, even unread: on Windows another user's processes all have unreadable command lines, and a gate that waited on
  them would never open. So a hermes started through some other executable name, by another user, is missed.
- **After a restart of every agent, the hermes config change can still be pending.** The first new hermes-aify start
  can scan while the old hermes processes are still exiting. It then sees hermes running and starts without the
  change. Nothing is lost: the change stays recorded, and the next hermes start of the same config that finds no hermes
  running applies it. Until then `aify-wrapper-check` prints `hermes config pending since ...`, and under `--json`
  `hermesConfigPending` is not null.
- **With no Node on `PATH`, or one older than 18, a Codex agent's turns start without what the services add to them,** such as the
  dashboard's note about the project. Codex runs its hooks in the thread's shell, which can be PowerShell, so their
  text says plain `node` and cannot name the Node that aify-env's install keeps. Nothing says so when it
  happens. Claude's hooks do not have this limit: they name that Node in full.
