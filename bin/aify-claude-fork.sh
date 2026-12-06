# Sourced only for a host-composed fork, after inherited-session cleanup and argv parsing.
# The native resume selector is NOT the identity this launcher registers or reaps.
aify_prepare_claude_fork() {
  local source="$1" reader="$2"
  if [[ "$CLAUDE_AIFY_AGENT_FROM_ARG" != true || "$CLAUDE_AIFY_AGENT_ID" != "${AIFY_AGENT_ID:-}" ||
    "$CLAUDE_AIFY_SESSION_MODE" != managed || "${AIFY_MANAGED_VIA_WRAPPER:-}" != 1 ||
    "${AIFY_START_INTENT:-}" != start || -n "${AIFY_LEASE_INTENT_ARG:-}" ||
    -z "${AIFY_ENV_INSTANCE:-}" || -z "${AIFY_LIFETIME:-}" ||
    -z "${AIFY_DEFINITION_INCARNATION:-}" || -z "${AIFY_DEFINITION_REVISION:-}" ||
    -z "$AIFY_PRIVATE_LAUNCH_READY_TOKEN" || "$CLAUDE_NEW_SESSION" == true ||
    "$CLAUDE_AIFY_SHARED" == true || "$CLAUDE_SESSION_SELECTOR" == true ||
    "${CLAUDE_SESSION_ID:-}" != "${AIFY_SESSION_HANDLE:-}" ]]; then return 1; fi
  node "$reader" fork "$source" "${AIFY_SESSION_HANDLE:-}" </dev/null >/dev/null 2>&1 || return 1
  CLAUDE_SESSION_SELECTOR=true
  CLAUDE_RESUME_ID="$AIFY_SESSION_HANDLE"
  CLAUDE_ARGS+=(--resume "$source" --fork-session --session-id "$CLAUDE_RESUME_ID")
  _aify_forked=1
}
