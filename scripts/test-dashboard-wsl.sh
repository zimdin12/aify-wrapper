#!/usr/bin/env bash
# Invoked by the release runner inside the selected WSL distro.
set -euo pipefail
mount=$(wslpath -a "$1")
wrapper_commit=$2
export AIFY_DASHBOARD_REPO=$3 AIFY_TEST_DASHBOARD_COMMIT=$4
work=$(mktemp -d "${TMPDIR:-/tmp}/aify-wrapper-dashboard-leg-XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
tar -xf "$mount/wrapper.tar"
bash scripts/restore-qualification-history.sh "$mount/wrapper-history.bundle" "$wrapper_commit"
git diff --quiet HEAD -- || { printf '%s\n' 'NOT_RUN: WSL wrapper archive differs from committed source' >&2; exit 2; }
export NPM_CONFIG_CACHE="$work/npm-cache"
cp -R "$mount/npm-cache" "$NPM_CONFIG_CACHE"
unset AIFY_ENV_REPO AIFY_COMMS_REPO AIFY_ENV_SCHEMA_REPO
npm ci --offline --omit=optional --ignore-scripts --no-audit --no-fund >/dev/null
env -u AIFY_AGENT_ID -u AIFY_AGENT_LEASE -u AIFY_ENV_INSTANCE -u AIFY_LIFETIME npm test -- --leg=dashboard-wsl
