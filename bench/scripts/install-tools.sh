#!/usr/bin/env bash
# Install the pinned harnesses into bench/.tools (never globally). Versions live in config/harnesses.json.
set -euo pipefail
cd "$(dirname "$0")/.."
PREFIX="$PWD/.tools"
mkdir -p "$PREFIX"
pkgs=$(jq -r '.[] | select(.npm) | "\(.npm)@\(.version)"' config/harnesses.json)
# shellcheck disable=SC2086
npm install -g --prefix "$PREFIX" $pkgs >/dev/null
for b in claude opencode pi; do printf '%s: ' "$b"; "$PREFIX/bin/$b" --version 2>/dev/null | head -1 || echo missing; done
