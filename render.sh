#!/bin/bash
# Render one wrapper template into a runnable launcher.
#
# A template is ordinary bash with two additions: `@@TOKEN@@` placeholders that a host substitutes at
# install time, and `#|` lines that document the template and are stripped from the output. Everything
# else is copied byte for byte.
#
#   render.sh <template-name> <output-path> [KEY=VALUE ...]
#
# The KEY=VALUE pairs are the host's; `KEY=x` replaces `@@KEY@@`. Substitution is bash parameter
# expansion rather than sed, deliberately: the values are filesystem paths and URLs, and a `|` or `/`
# in one of them silently produces a broken launcher when sed is doing the work.

set -euo pipefail

# Canonical category data, read by the builtin installer helper and the JS reader too.
# Literal only: this file must still work when copied alone beside a template.
_aify_registry_pair_categories='
# AIFY_REGISTRY_PAIR_CATEGORIES_BEGIN
REGISTRY_FINGERPRINT recomputed
STRICT_EXTRA_MCP_B64 recomputed
SESSION_MCP_B64 recomputed
SESSION_HTTP_B64 recomputed
ENDPOINT_OVERRIDE_FRAME recomputed
CLAUDE_CHANNEL_PLAN_B64 recomputed
SESSION_MCP_CODEX_B64 client-specific
MCP_TRANSPORT service-override
# AIFY_REGISTRY_PAIR_CATEGORIES_END
'

# AN & IN A VALUE IS A LITERAL &, NOT THE MATCHED TEXT (R9-M12, external review 2026-09-06).
#
# bash 5.2 added `patsub_replacement`, ON BY DEFAULT, which makes an unquoted `&` in the replacement
# half of `${var//pat/repl}` expand to whatever the pattern matched. So rendering an endpoint that
# carries a query string -- `http://host/p?a=1&b=2` -- produced `http://host/p?a=1@@ENDPOINT@@b=2`.
# The placeholder was still there afterwards, so the unsubstituted-placeholder check below fired and
# exited 78 blaming the TEMPLATE for a value the renderer had mangled. That message sends the reader
# to the wrong file.
#
# Turned off rather than escaped at each site: escaping is a rule every future substitution has to
# remember, and this shell option is the thing that made a plain value special in the first place.
# Guarded because bash 5.1 and earlier do not know the option and `shopt -u` on an unknown name is
# an error under `set -e`.
shopt -u patsub_replacement 2>/dev/null || true

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Self-contained: external installers copy this file alone beside wrappers/<template>.
_aify_input_has_control() {
  local LC_ALL=C
  case "$1" in *[[:cntrl:]]*|*$'\302'[$'\200'-$'\237']*) return 0 ;; esac
  return 1
}
_aify_input_refused() {
  printf '%s: %s contains unsupported %s; input refused.\n' "${0##*/}" "$1" "$2" >&2
  return 78
}
aify_render_key_safe() {
  local LC_ALL=C
  if [ "$#" -ne 1 ] || [[ ! "$1" =~ ^[A-Z0-9_]+$ ]]; then
    printf '%s: invalid render key (expected A-Z, digits and underscore).\n' "${0##*/}" >&2
    return 78
  fi
}
aify_render_value_safe() {
  [ "$#" -eq 2 ] || return 78
  local key="$1" value="$2"
  if _aify_input_has_control "$value"; then _aify_input_refused "$key" 'control characters'; return 78; fi
  case "$value" in
    *\"*|*\$*|*\`*|*\}*) _aify_input_refused "$key" 'shell-source characters'; return 78 ;;
  esac
  if [ "$key" = SERVICE_NAME ]; then
    # Providing an empty pair explicitly selects Claude's registry-only path. An omitted pair is still missing.
    if [ -z "$value" ] && [ "${template##*/}" = claude-aify.sh.in ]; then return 0; fi
    case "$value" in ''|*[!A-Za-z0-9_-]*) _aify_input_refused "$key" 'service-name characters'; return 78 ;; esac
  fi
  return 0
}

if [ "$#" -lt 2 ]; then
  echo "usage: render.sh <template-name> <output-path> [KEY=VALUE ...]" >&2
  exit 78
fi

template="$HERE/wrappers/$1"
target="$2"
shift 2

if [ ! -f "$template" ]; then
  echo "render.sh: no such template: $template" >&2
  echo "available: $(cd "$HERE/wrappers" && ls *.sh.in | tr '\n' ' ')" >&2
  exit 78
fi

# `#|` lines are documentation for whoever edits the template. They never reach the launcher.
text="$(grep -v "^#|" "$template")"

_aify_owner_raw=unavailable
_aify_owner_seen=false
unset _aify_service _aify_channel
for pair in "$@"; do
  case "$pair" in *=*) ;; *) echo "render.sh: expected KEY=VALUE input" >&2; exit 78 ;; esac
  key="${pair%%=*}"; value="${pair#*=}"
  aify_render_key_safe "$key" || exit 78
  case "$key" in HARNESS_TEMPLATE_*) echo "render.sh: $key is reserved for generated provenance." >&2; exit 78 ;; esac
  aify_render_value_safe "$key" "$value" || exit 78
  if [ "$key" = WRAPPER_DIR ] && [ "$_aify_owner_seen" = false ]; then
    _aify_owner_raw="$value"
    _aify_owner_seen=true
  fi
  # THE WRAPPER ROOT IS BAKED IN ABSOLUTE OR NOT AT ALL. The launcher finds its own helpers there from whatever
  # directory it is started in, so a relative root works only in the cwd it was rendered from (review of 0.9.7).
  # Refused here as well as resolved by install.sh, because a host can render without install.sh. A path, not a
  # directory, is checked: a host may render before it puts the package in place.
  case "$pair" in
    WRAPPER_DIR=/*|WRAPPER_DIR=[A-Za-z]:/*|WRAPPER_DIR=[A-Za-z]:\\*) ;;
    WRAPPER_DIR=*)
      echo "render.sh: WRAPPER_DIR must be an absolute path, got '${pair#*=}'" >&2
      exit 78
      ;;
  esac
  case "$key" in
    SERVICE_NAME) _aify_service="${_aify_service-$value}" ;;
    CLAUDE_CHANNEL_PLAN_B64) _aify_channel="${_aify_channel-$value}" ;;
  esac
  # Every scalar slot is double-quoted (or a safe service-name word). Records keep the raw pair below.
  value="${value//\\/\\\\}"
  text="${text//@@${key}@@/$value}"
done

# Keep the copy-alone renderer: the planner validates content; an owned render requires its channel plan.
if [ "${template##*/}" = claude-aify.sh.in ] && [ -n "${_aify_service:-}" ] && [ -z "${_aify_channel:-}" ]; then
  printf "Service '%s' has no declared Claude channel. Re-register it with the updated service installer, then re-render the launcher.\n" "$_aify_service" >&2
  exit 78
fi

# Registry-only renders may have no channel, and a service need not declare override aliases.
text="${text//@@ENDPOINT_OVERRIDE_FRAME@@/}"
text="${text//@@CLAUDE_CHANNEL_PLAN_B64@@/}"

# A placeholder the host did not supply would reach the launcher as literal `@@NAME@@` and fail at
# launch, long after the install reported success. Refuse here instead.
leftover="$(printf '%s\n' "$text" | grep -o '@@[A-Z0-9_]*@@' | sort -u | tr '\n' ' ' || true)"
if [ -n "${leftover// /}" ]; then
  echo "render.sh: template still contains unsubstituted placeholders: $leftover" >&2
  echo "           supply them as KEY=VALUE arguments." >&2
  exit 78
fi

# Generated from the actual template, even for render-only and subset-copy callers. No sibling dependency.
sha_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | awk '{print $1}'
  else return 1
  fi
}
_aify_template_sha="$(sha_of < "$template")" || _aify_template_sha=unavailable
[[ "$_aify_template_sha" =~ ^[0-9a-f]{64}$ ]] || _aify_template_sha=unavailable
_aify_template_name="${template##*/}"
printf -v _aify_template_word '%q' "$_aify_template_name"
_aify_owner_native=unavailable
# The first pair filled the helper slot. A nested placeholder is not an owner declaration we can stamp.
if [ "$_aify_owner_seen" = true ] && [[ "$_aify_owner_raw" != *@@* ]]; then
  _aify_owner_native="$_aify_owner_raw"
  if command -v cygpath >/dev/null 2>&1; then
    _aify_owner_native="$(cygpath -m "$_aify_owner_raw" 2>/dev/null)" || _aify_owner_native=unavailable
  fi
fi
# IN DOUBLE QUOTES, not `printf %q`: with no locale set, which is how a container or a cmd window starts bash, %q spells
# every letter outside ASCII as octal, $'\303\266', and the reader of these lines refuses that. What double quotes would
# expand was refused above, except in what cygpath added.
case "$_aify_owner_native" in *[\"\$\`]*) _aify_owner_native=unavailable ;; esac
_aify_owner_word="\"${_aify_owner_native//\\/\\\\}\""
printf -v _aify_stamp 'HARNESS_TEMPLATE_NAME=%s\nHARNESS_TEMPLATE_SHA256="%s"\nHARNESS_TEMPLATE_OWNER_ROOT=%s' \
  "$_aify_template_word" "$_aify_template_sha" "$_aify_owner_word"
case "$text" in
  '#!'*$'\n'*) text="${text%%$'\n'*}"$'\n'"$_aify_stamp"$'\n'"${text#*$'\n'}" ;;
  '#!'*) text="$text"$'\n'"$_aify_stamp" ;;
  *) text="$_aify_stamp"$'\n'"$text" ;;
esac

mkdir -p "$(dirname "$target")"
# CREATED PRIVATE, THEN OPENED, rather than written at the umask's mercy and tightened afterwards.
# `chmod` runs after the bytes are on disk, so a launcher carrying a secret is world-readable for the
# window in between -- short, and on a shared host long enough. `umask` applies at creation.
#
# AND STAGED, THEN RENAMED INTO PLACE, never rewritten. bash reads a script while it runs it, and a launcher
# is still running for as long as its runtime is: when the runtime exits it reads on from its byte offset.
# Measured on Windows 2026-09-15: a script rewritten in place under a running bash executed the middle of
# the new file (`xxxx: command not found`), while a renamed one read on in its own text. The mode is set
# on the staged file, so the launcher never sits at its final path with the wrong one.
staged="$target.render.$$"
(
  umask 077
  printf '%s\n' "$text" > "$staged"
)

# Conservative privacy for embedded MCP fragments, not a claim that keyEnv is baked here. The registry
# parser refuses keyEnv with session injection; strictMcpSecretProblem refuses an exported strict-mode
# key before rendering. HTTP credentials are resolved into private session files at launch. This content
# check also covers direct render callers, whose supplied fragment need not have come from the registry.
#
# The check is on the CONTENT, not on a flag the caller passes, because the caller that bakes the
# secret and the caller that sets the mode would otherwise be two places to keep in step. A rendered
# launcher with no baked credential keeps 0755: these are meant to be runnable, and tightening every
# one of them would break a genuinely shared install for a risk it does not carry.
# MEASURED against a real render rather than guessed. The placeholder is substituted INLINE, so the
# variable name is gone from the output: an ordinary launcher carries `printf '%s' "" | base64 -d`
# and one with servers to splice in carries the blob in that position. The name-based check written
# first would have matched neither, and would have reported every launcher as secret-free.
if grep -qE '[A-Za-z0-9+/=]{8,}" \| base64 -d' "$staged" 2>/dev/null; then
  chmod 700 "$staged"
else
  # 755, SAID RATHER THAN IMPLIED. This was `chmod +x`, which only ADDS the execute bit to whatever
  # the file was created with -- 0600 from the writer, so the result was 0711, not the 0755 the
  # comment above promises. External review, Round 8 M2, measured against the prior commit.
  #
  # 0711 is worse than it looks for a SHELL SCRIPT: other users may execute it and not READ it, and
  # an interpreter has to read a script to run it. So "executable by everyone" was true of the bits
  # and false of the behaviour, which is the shape a mode check catches only if it reads the whole
  # mode. The test beside this one checked `mode & 0o100` -- the OWNER's bit -- and passed on 0711.
  chmod 755 "$staged"
fi
_aify_launcher_sha="$(sha_of < "$staged")" || _aify_launcher_sha=""
mv -f "$staged" "$target"

# WHAT THIS LAUNCHER WAS RENDERED FROM, so `aify-wrapper-connect` can re-render it after the registry changes
# without guessing the values another installer chose (a bridge dir, hermes' extras). Written ONLY when the caller
# names a place for it in RENDER_RECORD_DIR -- install.sh names `launchers/` beside the registry -- so a launcher
# directory on PATH never gains a file, and a render that did not ask leaves nothing anywhere. One file per launcher,
# named for its path: the template's sha256, its name, TARGET=<the launcher>, then every KEY=VALUE pair,
# NUL-terminated so no value needs escaping. Registry-derived pairs are left out: connect recomputes them.
# A host with no sha256 tool writes no record, and connect then reports the launcher stale.
#
# TWO FACTS ABOUT THE LAUNCHER ITSELF go with the pairs: its sha256, so a later change by hand is seen, and the native
# spelling of WRAPPER_DIR. A re-render by an older package hands them back as pairs; they are never taken from there.
#
# THE TARGET IS RECORDED NATIVE. connect reads it in Node, and under git-bash the path an installer passes is
# spelled the way that shell spells it: `/c/Users/...`, or a mount such as `/tmp/...`. Node reads either as a path
# under the current drive's root, so the record named no file and every launcher read stale (2026-10-21). `cygpath -m`
# knows the mounts; off Windows there is no cygpath and the path is already native. The record's name hashes the same
# native form, so a re-render, which passes the recorded target back, rewrites this record rather than adding one.
record_render() {
  local sha name record pair native="$target"
  [ -n "${RENDER_RECORD_DIR:-}" ] || return 0
  if command -v cygpath >/dev/null 2>&1; then native="$(cygpath -m "$target")" || return 0; fi
  [ "$_aify_template_sha" != unavailable ] || return 0
  sha="$_aify_template_sha"
  name="$(printf '%s' "$native" | sha_of)" || return 0
  [ -n "$sha" ] && [ -n "$name" ] || return 0
  record="$RENDER_RECORD_DIR/${name:0:24}.args"
  mkdir -p "$RENDER_RECORD_DIR" || return 0
  (
    umask 077
    {
      printf '%s\0' "$sha" "$_aify_template_name" "TARGET=$native"
      [ -z "$_aify_launcher_sha" ] || printf '%s\0' "LAUNCHER_SHA256=$_aify_launcher_sha"
      [ "$_aify_owner_native" = unavailable ] || printf '%s\0' "LAUNCHER_OWNER_ROOT=$_aify_owner_native"
      for pair in "$@"; do
        case "$pair" in LAUNCHER_*) continue ;; esac
        # Recomputed/client-specific values are rebuilt; a transport override stays recorded.
        case "$_aify_registry_pair_categories" in
          *$'\n'"${pair%%=*} recomputed"$'\n'*|*$'\n'"${pair%%=*} client-specific"$'\n'*) ;;
          *) printf '%s\0' "$pair" ;;
        esac
      done
    } > "$record.$$"
  ) && mv -f "$record.$$" "$record"
}
# Best effort: a launcher that rendered is not failed by its record.
record_render "$@" || true
