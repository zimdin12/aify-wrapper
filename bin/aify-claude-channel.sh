# Sourced by claude-aify at the channel setup boundary. Defines a function, starts nothing.
# Usage: aify_claude_channel SERVICE BRIDGE ROUTE_CLI SESSION_MCP_B64 ENDPOINT DEV_TARGET [CLAUDE_ARG ...]
# Sets AIFY_CHANNEL_FLAGS and the channel environment in the calling shell.
# Refusals return the caller's HARNESS_EXIT_CONFIG, which claude-aify defines before sourcing this file.
aify_claude_channel() {
  local _aify_service="$1" _aify_bridge="$2" _aify_route_cli="$3" _aify_session_mcp="$4"
  local _aify_endpoint="$5" _aify_dev_target="$6" _aify_route_text
  shift 6
  if [ -z "$_aify_service" ]; then
    AIFY_CHANNEL_FLAGS=()
    unset AIFY_CHANNEL_ROUTE AIFY_CHANNELS_ENABLED
    return 0
  fi

  # Registration uses this flag to advertise resident-run. Each configured server reads the route
  # to decide whether it claims messages, so export it on both routes.
  export AIFY_CHANNELS_ENABLED="1"
  AIFY_CHANNEL_ROUTE=dev
  AIFY_CHANNEL_REASON=""
  if [ "${AIFY_CLAUDE_STRICT_MCP:-0}" != "1" ]; then
    _aify_route_text="$(AIFY_CHANNEL_SERVICE="$_aify_service" AIFY_BRIDGE_DIR="$_aify_bridge" AIFY_CHANNEL_SESSION_MCP="$_aify_session_mcp" \
      node "$_aify_route_cli" "$@" 2>/dev/null)" || _aify_route_text=dev
    AIFY_CHANNEL_ROUTE="$(printf '%s\n' "$_aify_route_text" | sed -n 1p)"
    AIFY_CHANNEL_REASON="$(printf '%s\n' "$_aify_route_text" | sed -n 2p)"
  elif [ ! -r "$_aify_bridge/claude-channel.js" ]; then
    # Strict mode writes its own channel server. If the bridge has no channel, refuse this launch.
    AIFY_CHANNEL_ROUTE=none
    AIFY_CHANNEL_REASON="strict mode runs $_aify_bridge/claude-channel.js, which is missing"
  fi
  case "$AIFY_CHANNEL_ROUTE" in
    plugin)
      AIFY_CHANNEL_FLAGS=(--channels plugin:aify-channel@aify-local)
      # The plugin's server has no env block of its own: it reads the endpoint from what Claude inherits.
      export AIFY_SERVER_URL="$_aify_endpoint" CLAUDE_MCP_SERVER_URL="$_aify_endpoint"
      ;;
    none)
      echo "[claude-aify] this session would start with no channel: $AIFY_CHANNEL_REASON" >&2
      echo "              Re-run the service's installer (install.sh --client claude) to configure its channel server." >&2
      return "$HARNESS_EXIT_CONFIG"
      ;;
    *)
      AIFY_CHANNEL_ROUTE=dev
      AIFY_CHANNEL_FLAGS=(--dangerously-load-development-channels "$_aify_dev_target")
      ;;
  esac
  export AIFY_CHANNEL_ROUTE
}

# Declared routes carry only scoped MCP data and the two fixed plugin bindings.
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
