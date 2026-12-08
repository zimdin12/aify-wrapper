# Sourced by the launcher; starts nothing until it receives a rendered declaration.
aify_declared_claude_channel() {
  local _aify_declared_plan="$1" _aify_declared_own="$2" _aify_declared_base="$3" _aify_declared_cli="$4" _aify_declared_tools="$5"
  local _aify_declared_result _aify_declared_target _aify_declared_service _aify_declared_endpoint
  shift 5
  _aify_declared_result="$(AIFY_CHANNEL_DECLARED_PLAN="$_aify_declared_plan" AIFY_CHANNEL_SERVICE="$_aify_declared_own" \
    AIFY_CHANNEL_RESOLVED_BASE="$_aify_declared_base" AIFY_CHANNEL_SESSION_MCP="$_aify_declared_tools" \
    AIFY_CLAUDE_STRICT_MCP="${AIFY_CLAUDE_STRICT_MCP:-0}" node "$_aify_declared_cli" "$@")" || return "$HARNESS_EXIT_CONFIG"
  {
    IFS= read -r AIFY_CHANNEL_ROUTE
    IFS= read -r AIFY_CHANNEL_REASON
    IFS= read -r _aify_declared_target
    IFS= read -r _aify_declared_service
    IFS= read -r _aify_declared_endpoint
    IFS= read -r AIFY_DECLARED_STDIO_B64
    IFS= read -r AIFY_DECLARED_STRICT_JSON
    IFS= read -r AIFY_DECLARED_ENDPOINTS_JSON
  } <<< "$_aify_declared_result"
  case "$AIFY_CHANNEL_ROUTE:$_aify_declared_target" in
    plugin:plugin:?*)
      AIFY_CHANNEL_FLAGS=(--channels "$_aify_declared_target")
      export AIFY_CHANNEL_SERVICE="$_aify_declared_service" AIFY_CHANNEL_ENDPOINT="$_aify_declared_endpoint"
      ;;
    dev:server:?*) AIFY_CHANNEL_FLAGS=(--dangerously-load-development-channels "$_aify_declared_target") ;;
    *) printf '[claude-aify] declared channel refused: %s\n' "${AIFY_CHANNEL_REASON:-invalid route response}" >&2; return "$HARNESS_EXIT_CONFIG" ;;
  esac
  export AIFY_CHANNELS_ENABLED=1 AIFY_CHANNEL_ROUTE
}
