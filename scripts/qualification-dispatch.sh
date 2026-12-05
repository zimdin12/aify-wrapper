# Sourced by test-linux.sh; the caller owns the isolated sources and each test leg.
qualification_dispatch() {
  local leg status
  local -a required=(prepare_packed linux_leg windows_leg comms_leg dashboard_leg)
  for leg in "${required[@]}"; do
    declare -F "$leg" >/dev/null || { printf 'NOT_RUN: required qualification leg %s unavailable\n' "$leg" >&2; return 2; }
  done
  for leg in "${required[@]}"; do
    status=0
    "$leg" || status=$?
    printf 'QUALIFICATION_LEG=%s EXIT=%s\n' "$leg" "$status"
    [[ $status = 0 ]] || return "$status"
  done
}
