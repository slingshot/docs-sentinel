#!/usr/bin/env bash
# Install the pinned harnesses into bench/.tools (never globally). Versions live in config/harnesses.json.
set -euo pipefail
cd "$(dirname "$0")/.."
PREFIX="$PWD/.tools"
mkdir -p "$PREFIX"

# Plain single-package harnesses.
pkgs=$(jq -r '.[] | select(.npm and .npm != "@opencode/cli") | "\(.npm)@\(.version)"' config/harnesses.json)
# shellcheck disable=SC2086
npm install -g --prefix "$PREFIX" $pkgs >/dev/null

# OpenCode 2.x's npm wrapper lists every platform package as an optionalDependency (x64/arm64,
# baseline/musl) and has no libc field, so a plain install pulls ~1 GB for four variants. Install
# only the wrapper + this host's platform package; the postinstall hardlinks the real binary over
# the placeholder wrapper, so its script must be allowed to run.
oc_ver=$(jq -r '.opencode.version' config/harnesses.json)
case "$(uname -s):$(uname -m)" in
  Darwin:arm64)              oc_plat="darwin-arm64" ;;
  Darwin:x86_64)             oc_plat="darwin-x64" ;;
  Linux:aarch64|Linux:arm64) oc_plat="linux-arm64" ;;
  Linux:x86_64|Linux:amd64)  oc_plat="linux-x64" ;;
  *) echo "unsupported platform for @opencode/cli: $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
npm install -g --prefix "$PREFIX" \
  --omit=optional --allow-scripts=@opencode/cli \
  "@opencode/cli@${oc_ver}" "@opencode/cli-${oc_plat}@${oc_ver}" >/dev/null

for b in claude opencode pi; do printf '%s: ' "$b"; "$PREFIX/bin/$b" --version 2>/dev/null | head -1 || echo missing; done
