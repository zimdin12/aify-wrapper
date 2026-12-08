# Shared literal-input boundaries. Sourced in-process; never evaluates input or prints its value.
_aify_input_has_control() {
  local LC_ALL=C
  case "$1" in *[[:cntrl:]]*|*$'\302'[$'\200'-$'\237']*) return 0 ;; esac
  return 1
}
_aify_input_refused() {
  printf '%s: %s contains unsupported %s; input refused.\n' "${0##*/}" "$1" "$2" >&2
  return 78
}
aify_json_scalar_safe() {
  [ "$#" -eq 2 ] || return 78
  local name="$1" value="$2"
  if _aify_input_has_control "$value"; then _aify_input_refused "$name" 'control characters'; return 78; fi
  case "$value" in *\"*|*\\*) _aify_input_refused "$name" 'JSON-scalar characters'; return 78 ;; esac
  return 0
}

# Resolve once before checking or starting; registry-only mode has no owned launch facts.
aify_owned_launch() {
  unset AIFY_LAUNCH_SERVICE AIFY_LAUNCH_ENDPOINT AIFY_LAUNCH_MCP_TRANSPORT
  export -n HARNESS_BAKED_ENDPOINT
  if [ -z "$2" ]; then HARNESS_ENDPOINT=""; return 0; fi
  aify_resolve_endpoint_override "$1" "${4:--|-}" "$5" || return 78
  aify_json_scalar_safe HARNESS_ENDPOINT "$HARNESS_ENDPOINT" || return 78
  case "$3" in http|stdio) ;; *) _aify_input_refused 'MCP transport' 'value'; return 78 ;; esac
  export AIFY_LAUNCH_SERVICE="$2" AIFY_LAUNCH_ENDPOINT="$HARNESS_ENDPOINT" AIFY_LAUNCH_MCP_TRANSPORT="$3"
}

# A declared ordered list is literal data. An explicitly set endpoint, including empty, always wins.
aify_resolve_endpoint_override() {
  [ "${HARNESS_ENDPOINT+x}" != x ] || return 0
  local _aify_ep_list _aify_ep_name _aify_ep_value _aify_ep_authority
  local -a _aify_ep_names=()
  [[ "$2" == *'|'* ]] || { _aify_input_refused 'endpoint override' 'alias data'; return 78; }
  case "$1" in hermes) _aify_ep_list="${2#*|}" ;; *) _aify_ep_list="${2%%|*}" ;; esac
  if [ "$_aify_ep_list" != - ]; then
    IFS=' ' read -r -a _aify_ep_names <<< "$_aify_ep_list"
    for _aify_ep_name in "${_aify_ep_names[@]}"; do
      [[ "$_aify_ep_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ && "$_aify_ep_name" != _aify_ep_* ]] || {
        _aify_input_refused 'endpoint override' 'alias names'; return 78;
      }
      _aify_ep_value="${!_aify_ep_name-}"
      [ -n "$_aify_ep_value" ] || continue
      case "$_aify_ep_value" in
        [Hh][Tt][Tt][Pp]://?*|[Hh][Tt][Tt][Pp][Ss]://?*) ;;
        *) _aify_input_refused 'endpoint override' 'URL'; return 78 ;;
      esac
      _aify_ep_authority="${_aify_ep_value#*://}"
      _aify_ep_authority="${_aify_ep_authority%%/*}"
      case "$_aify_ep_authority" in ''|*@*) _aify_input_refused 'endpoint override' 'URL authority'; return 78 ;; esac
      case "$_aify_ep_value" in *[[:space:]]*|*\?*|*\#*) _aify_input_refused 'endpoint override' 'URL characters'; return 78 ;; esac
      aify_json_scalar_safe 'endpoint override' "$_aify_ep_value" || return 78
      HARNESS_ENDPOINT="$_aify_ep_value"
      return 0
    done
  fi
  HARNESS_ENDPOINT="$3"
}
