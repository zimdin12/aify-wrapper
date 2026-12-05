#!/usr/bin/env bash
# Attach exact history to the archive already unpacked in this scratch directory.
set -euo pipefail
bundle=$1
commit=$2
if ! git init -q || ! git fetch -q --no-tags "$bundle" HEAD ||
   [[ $(git rev-parse --verify FETCH_HEAD) != "$commit" ]] ||
   ! git update-ref --no-deref HEAD "$commit" || ! git read-tree HEAD; then
  printf '%s\n' 'NOT_RUN: exact wrapper history could not be restored' >&2
  exit 2
fi
printf 'wrapper history restored at %s\n' "$commit"
