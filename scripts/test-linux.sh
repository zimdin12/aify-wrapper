#!/usr/bin/env bash
# One full run before a wrapper pin or tag, from Windows Git Bash.
#   scripts/test-linux.sh [--log FILE]
#   scripts/test-linux.sh [--worktree] [--log FILE] tests/<file>.test.js ...
#   scripts/test-linux.sh --packed-only [--worktree] [--log FILE]
# The full run qualifies one packed tarball on native Windows and in the Linux container.
# Targeted runs and --worktree are development checks, not full release receipts.
# --packed-only needs no sibling checkouts; it exercises just the two packed-key legs.
set -euo pipefail

IMAGE="node:22.20.0-bookworm"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$HERE/scripts/qualification-dispatch.sh"
worktree=false
packed_only=false
log=""
files=()
while [ $# -gt 0 ]; do
  case "$1" in
    --worktree) worktree=true ;;
    --packed-only) packed_only=true ;;
    --log) log="${2:?--log needs a file}"; shift ;;
    -h|--help) sed -n '2,8p' "${BASH_SOURCE[0]}"; exit 0 ;;
    tests/*.test.js) files+=("$1") ;;
    *) echo "test-linux: unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

qualify=false
if $packed_only; then
  [ "${#files[@]}" -eq 0 ] || { echo 'test-linux: --packed-only takes no test selectors' >&2; exit 2; }
  IMAGE="${AIFY_TEST_PACKED_IMAGE:-$IMAGE}"
  qualify=true
elif ! $worktree && [ "${#files[@]}" -eq 0 ]; then
  qualify=true
fi

not_run() { printf '%s\n' "NOT_RUN: $*" >&2; return 2; }
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf %s "$1"; fi; }

stage="$(mktemp -d "${TMPDIR:-/tmp}/aify-wrapper-linux-XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
mount="$(native "$stage")"
wrapper_commit="$(git -C "$HERE" rev-parse HEAD)"
wrapper_sha="$wrapper_commit"
if $worktree; then
  wrapper_sha="$wrapper_sha + working tree"
  tar -C "$HERE" --exclude=.git --exclude=node_modules --exclude=./.check-output -cf "$stage/wrapper.tar" .
else
  git -C "$HERE" archive -o "$stage/wrapper.tar" "$wrapper_sha"
fi

prepare_packed() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || { not_run 'the packed qualification needs Node and npm'; return 2; }
  [ "$(node -p process.platform)" = win32 ] || { not_run 'the required native Windows ACL leg must run from Windows Git Bash'; return 2; }
  docker image inspect "$IMAGE" >/dev/null 2>&1 || { not_run "required Docker image is not cached: $IMAGE (no pull attempted)"; return 2; }
  mkdir -p "$stage/wrapper" "$stage/npm-cache" || return 2
  if [[ -n ${AIFY_TEST_NPM_CACHE_SEED:-} ]]; then
    cp -R "$AIFY_TEST_NPM_CACHE_SEED/." "$stage/npm-cache/" || { not_run 'could not seed the private npm cache'; return 2; }
  fi
  tar -xf "$stage/wrapper.tar" -C "$stage/wrapper" || return 2
  local source="$mount/wrapper" artifact="$mount/wrapper-candidate.tgz"
  PACKED_DIGEST="$(node "$source/scripts/pack-wrapper-candidate.mjs" "$source" "$artifact")" || return 2
  [[ "$PACKED_DIGEST" =~ ^[a-f0-9]{64}$ ]] || { not_run 'packer returned no candidate SHA-256'; return 2; }
  printf '%s\n' "wrapper candidate SHA-256 $PACKED_DIGEST"
  (
    cd "$stage/wrapper" || exit 2
    export NPM_CONFIG_CACHE="$mount/npm-cache"
    npm ci --global=false --omit=optional --ignore-scripts --no-audit --no-fund >/dev/null || { not_run 'Windows npm ci could not provision the locked dependency'; exit 2; }
    export AIFY_REQUIRE_PACKED_WRAPPER=1 AIFY_PACKED_WRAPPER_TARBALL="$artifact" AIFY_PACKED_WRAPPER_SHA256="$PACKED_DIGEST"
    env -u AIFY_AGENT_ID -u AIFY_AGENT_LEASE -u AIFY_ENV_INSTANCE -u AIFY_LIFETIME npm test -- tests/packed-session-key.test.js
  )
}

archive_wrapper_history() {
  git -C "$HERE" bundle create "$stage/wrapper-history.bundle" HEAD \
    || { not_run 'wrapper history could not be bundled'; return 2; }
  local bundled
  bundled="$(git bundle list-heads "$stage/wrapper-history.bundle" HEAD)" \
    || { not_run 'wrapper history bundle could not be read'; return 2; }
  [ "$bundled" = "$wrapper_commit HEAD" ] \
    || { not_run 'wrapper history HEAD differs from the selected commit'; return 2; }
}

archive_peers() {
  local comms="${AIFY_COMMS_REPO:-$HERE/../aify-comms}" env_repo="${AIFY_ENV_REPO:-$HERE/../aify-env}" comms_sha env_sha
  env_sha="$(git -C "$env_repo" rev-parse --verify -q HEAD)" || { not_run 'aify-env checkout unavailable (set AIFY_ENV_REPO)'; return 2; }
  if $qualify && [[ $env_sha != "${AIFY_TEST_ENV_COMMIT:-}" ]]; then
    not_run "aify-env expected ${AIFY_TEST_ENV_COMMIT:-<unset>}, found $env_sha"
    return 2
  fi
  git -C "$env_repo" archive -o "$stage/env.tar" "$env_sha" || return $?
  printf 'AIFY_ENV_REPO=aify-env %s\n' "$env_sha"
  if ! $qualify; then
    comms_sha="$(git -C "$comms" rev-parse --verify -q HEAD)" || { not_run 'aify-comms checkout unavailable (set AIFY_COMMS_REPO)'; return 2; }
    git -C "$comms" archive -o "$stage/comms.tar" "$comms_sha" || return $?
    printf 'AIFY_COMMS_REPO=comms %s\n' "$comms_sha"
  fi
}

linux_leg() {
  local container="${stage##*/}"
  local -a docker_args=(--rm --name "$container" --user node -v "$mount:/in:ro")
  printf '%s\n' "test container $container (--rm)"
  if $qualify; then
    docker_args+=(--pull=never -e AIFY_REQUIRE_PACKED_WRAPPER=1 -e AIFY_PACKED_WRAPPER_TARBALL=/in/wrapper-candidate.tgz -e AIFY_PACKED_WRAPPER_SHA256="$PACKED_DIGEST")
  fi
  if $packed_only; then docker_args+=(--network=none); fi
  MSYS_NO_PATHCONV=1 docker run "${docker_args[@]}" "$IMAGE" bash -c '
    set -e; mkdir -p /tmp/work/wrapper
    cd /tmp/work/wrapper
    packed_only=$1; wrapper_commit=$2; qualify=$3; shift 3
    tar -xf /in/wrapper.tar
    export NPM_CONFIG_CACHE=/tmp/work/npm-cache
    if [ "$packed_only" = true ]; then
      cp -R /in/npm-cache "$NPM_CONFIG_CACHE"
      npm test -- tests/packed-session-key.test.js
    else
      bash scripts/restore-qualification-history.sh /in/wrapper-history.bundle "$wrapper_commit"
      export AIFY_ENV_REPO=/tmp/work/aify-env
      mkdir -p "$AIFY_ENV_REPO"
      tar -xf /in/env.tar -C "$AIFY_ENV_REPO"
      if [ "$qualify" = true ]; then
        git diff --quiet HEAD -- || { echo "NOT_RUN: Docker wrapper archive differs from committed source" >&2; exit 2; }
        [ -f tests/packed-session-key.test.js ] || { echo "NOT_RUN: required packed test is missing" >&2; exit 2; }
        cp -R /in/npm-cache "$NPM_CONFIG_CACHE"
        npm ci --offline --omit=optional --ignore-scripts --no-audit --no-fund >/dev/null
        npm test -- --leg=core
      else
        export AIFY_COMMS_REPO=/tmp/work/comms
        mkdir -p "$AIFY_COMMS_REPO"
        tar -xf /in/comms.tar -C "$AIFY_COMMS_REPO"
        npm ci --no-audit --no-fund >/dev/null
        npm test -- "$@"
      fi
    fi' test-linux "$packed_only" "$wrapper_commit" "$qualify" ${files[@]+"${files[@]}"}
}

windows_test() (
  cd "$stage/wrapper" || exit 2
  export NPM_CONFIG_CACHE="$mount/npm-cache"
  export AIFY_REQUIRE_PACKED_WRAPPER=1 AIFY_PACKED_WRAPPER_TARBALL="$mount/wrapper-candidate.tgz" AIFY_PACKED_WRAPPER_SHA256="$PACKED_DIGEST"
  env -u AIFY_AGENT_ID -u AIFY_AGENT_LEASE -u AIFY_ENV_INSTANCE -u AIFY_LIFETIME npm test -- "$@"
)

windows_leg() {
  local tests
  (
    cd "$stage/wrapper" || exit 2
    bash scripts/restore-qualification-history.sh "$mount/wrapper-history.bundle" "$wrapper_commit" || exit $?
    git diff --quiet HEAD -- || { not_run 'Windows wrapper archive differs from committed source'; exit 2; }
  ) || return $?
  tests=$(node "$mount/wrapper/scripts/windows-only-tests.mjs") || return 2
  [[ -n $tests ]] || { not_run 'Windows-only test selection is empty'; return 2; }
  local -a selected
  mapfile -t selected <<< "$tests"
  windows_test "${selected[@]}"
}

comms_leg() { windows_test --leg=comms-producer; }

dashboard_leg() {
  local -a distro=()
  if [[ -n ${AIFY_TEST_WSL_DISTRO:-} ]]; then distro=(--distribution "$AIFY_TEST_WSL_DISTRO"); fi
  MSYS_NO_PATHCONV=1 wsl.exe "${distro[@]}" --exec bash -c '
    mount=$(wslpath -a "$1") || exit 2
    exec bash "$mount/wrapper/scripts/test-dashboard-wsl.sh" "$@"
  ' test-dashboard-wsl "$mount" "$wrapper_commit" "$AIFY_TEST_WSL_DASHBOARD_REPO" "$AIFY_TEST_DASHBOARD_COMMIT"
}

qualification_inputs() {
  local name
  for name in AIFY_COMMS_REPO AIFY_COMMS_TEST_PYTHON AIFY_TEST_WSL_DASHBOARD_REPO; do
    [[ -n ${!name:-} ]] || { not_run "full qualification needs $name"; return 2; }
  done
  for name in AIFY_TEST_ENV_COMMIT AIFY_TEST_COMMS_COMMIT AIFY_TEST_DASHBOARD_COMMIT; do
    [[ ${!name:-} =~ ^[0-9a-f]{40}$ ]] || { not_run "full qualification needs an exact $name"; return 2; }
  done
  [[ -f $AIFY_COMMS_TEST_PYTHON ]] || { not_run 'the requested FastAPI interpreter is not a file'; return 2; }
  [[ $AIFY_TEST_WSL_DASHBOARD_REPO = /* ]] || { not_run 'the Dashboard checkout must be an absolute WSL path'; return 2; }
  command -v wsl.exe >/dev/null || { not_run 'native WSL unavailable'; return 2; }
}

run() {
  printf '%s\n' "wrapper $wrapper_sha; image $IMAGE; started $(date -u +%FT%TZ)"
  local status=0
  command -v docker >/dev/null 2>&1 || { not_run 'docker unavailable' || status=$?; }
  if [ "$status" -eq 0 ] && $qualify && ! $packed_only; then qualification_inputs || status=$?; fi
  if [ "$status" -eq 0 ] && ! $packed_only; then archive_wrapper_history || status=$?; fi
  if [ "$status" -eq 0 ] && ! $packed_only; then archive_peers || status=$?; fi
  if [ "$status" -eq 0 ]; then
    if $qualify && ! $packed_only; then
      qualification_dispatch || status=$?
    else
      if $packed_only; then prepare_packed || status=$?; fi
      if [ "$status" -eq 0 ]; then linux_leg || status=$?; fi
    fi
  fi
  printf '%s\n' "ACTUAL_EXIT=$status finished $(date -u +%FT%TZ)"
  return "$status"
}

if [ -n "$log" ]; then
  run > "$log" 2>&1 || { status=$?; tail -n 12 "$log"; exit "$status"; }
  tail -n 12 "$log"
else
  run
fi
