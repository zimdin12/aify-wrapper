# The Node that runs aify's own programs in an agent's session, sourced by every launcher. Bash.
#
# aify-env's install keeps a Node of its own and names it in `aify-commands.paths` beside the commands (aify-env
# docs/STACK-INSTALL-v1.md). A launcher in that folder takes it, so that a session starts whatever version the user's
# version manager has active. It is read at each start: after an update the next start has the new Node.
#
# AIFY_NODE CARRIES IT, NEVER PATH. The agent's own `node` and `npm` stay the version the user chose for the project.
# With AIFY_NODE set, `node` in this shell is the function below; a word that starts a program itself, such as `exec`,
# `env` or `nohup`, does not see a function and needs "${AIFY_NODE:-node}" (tests/agents-run-on-the-stacks-node.test.js).
#
# WITHOUT THAT FILE nothing changes: AIFY_NODE is unset, also when it was inherited, and `node` is PATH's.

aify_stack_node() { # <the launcher's own file>
  local self="$1" to dir key value found=""
  unset AIFY_NODE; unset -f node
  AIFY_HOOK_NODE=node # what a hook's JSON text starts with
  while [ -h "$self" ]; do
    to="$(readlink "$self")"; case "$to" in /*|?:*) self="$to" ;; *) self="${self%/*}/$to" ;; esac
  done
  dir="${self%/*}"; [ "$dir" != "$self" ] || dir=.
  [ -r "$dir/aify-commands.paths" ] || return 0
  while IFS='=' read -r key value || [ -n "$key" ]; do
    if [ "$key" = node ]; then found="${value%$'\r'}"; fi
  done < "$dir/aify-commands.paths"
  dir="$(cd "$dir" && pwd -P)" || return 78
  # Native, because Claude, Python and Node start it too; and in Git Bash `..` from a mount such as /tmp is another folder.
  if command -v cygpath >/dev/null 2>&1; then dir="$(cygpath -m "$dir")" || return 78; fi
  case "$found" in ''|/*|?:*) ;; *) found="$dir/$found" ;; esac
  if [ -z "$found" ] || [ ! -x "$found" ]; then
    echo "[${1##*/}] the Node that aify-env's install recorded is not there${found:+: $found}. Run aify-env's install again." >&2
    return 78
  fi
  export AIFY_NODE="$found"
  AIFY_HOOK_NODE="\\\"$found\\\""
  node() { "$AIFY_NODE" "$@"; }
}

# After a program of ours failed: says so when the reason is Node itself, and fails when it is not.
aify_node_is_the_reason() {
  local version
  if ! version="$(node -p process.versions.node 2>/dev/null)"; then
    echo "[${0##*/}] Node is missing: \`node\` is not on PATH. Install Node 22.20 or later, then start again. Nothing was started." >&2
  elif [ "${version%%.*}" -lt 22 ] 2>/dev/null; then
    echo "[${0##*/}] Node $version is active, and aify needs 22.20 or later. Switch to one, then start again. Nothing was started." >&2
  else
    return 1
  fi
}
