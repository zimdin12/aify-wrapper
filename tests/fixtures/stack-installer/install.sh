#!/usr/bin/env bash
# A stand-in for aify-env's install.sh: it writes aify-env's docs/STACK-INSTALL-v1.md and nothing else.
exec node "$(cd "$(dirname "$0")" && pwd -P)/write.mjs" "$@"
