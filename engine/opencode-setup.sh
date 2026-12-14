#!/usr/bin/env bash
# Prepare the isolated OpenCode home the auditor runs in, and refuse a model or effort the pinned
# OpenCode would silently mishandle. Runs once per job, before run-auditor.sh.
#
# Why validate here: OpenCode ships its model catalog inside the binary (models fetch is disabled for
# reproducibility). A slug missing from that catalog fails every attempt with an opaque
# "UnknownError", and an effort the model does not declare as a variant is DROPPED without a word:
# the run goes ahead with no reasoning at all. Both are config errors, so they fail the step here
# instead of surfacing as an "inconclusive" audit.
#
# Env contract:
#   AUDITOR_MODEL       (required)  OpenRouter model slug, e.g. z-ai/glm-5.3-flash
#   AUDITOR_EFFORT      (optional)  OpenCode variant (reasoning effort); empty = the model's default
#   OPENCODE_HOME       (optional)  default $RUNNER_TEMP/opencode
#   OPENCODE_BIN        (optional)  default `opencode`
#   OPENROUTER_BASE_URL (optional)  override the OpenRouter endpoint (tests and the bench's proxy)
#   RUNNER_TEMP         (optional)  default /tmp
#
# Never needs the API key: the catalog lookup is offline.
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=engine/opencode-env.sh
. "$ENGINE_DIR/opencode-env.sh"

: "${AUDITOR_MODEL:?AUDITOR_MODEL (OpenRouter model slug) not set}"
AUDITOR_EFFORT="${AUDITOR_EFFORT:-}"
export OPENCODE_HOME="${OPENCODE_HOME:-${RUNNER_TEMP:-/tmp}/opencode}"
OPENROUTER_BASE_URL="${OPENROUTER_BASE_URL:-}"

err() { echo "::error::$1" >&2; exit 1; }

# Character whitelists: these values end up in argv, JSON and $GITHUB_ENV, so a newline or quote has
# no business in them.
if ! [[ "$AUDITOR_MODEL" =~ ^[A-Za-z0-9._~:-]+/[A-Za-z0-9._~:/-]+$ ]]; then
  err "model must be an OpenRouter slug like 'z-ai/glm-5.3-flash' (got '$AUDITOR_MODEL')."
fi
if ! [[ "$AUDITOR_EFFORT" =~ ^[a-z0-9_-]*$ ]]; then
  err "effort must be a plain variant name like 'high' (got '$AUDITOR_EFFORT')."
fi

if [ -e "$OPENCODE_HOME" ]; then chmod -R u+w "$OPENCODE_HOME"; fi
rm -rf "$OPENCODE_HOME"
mkdir -p "$OPENCODE_HOME"/{home,config,data,cache,state}

# OpenCode 1.19.x reads the V1 config schema; a V2 config is rejected outright.
#   - model AND small_model are pinned: otherwise background calls go to a default model.
#   - bash stays denied: `git diff --output=<path>` alone is a file-write primitive that would bypass
#     the guardrail. Web access, subagents, skills, todo lists, other directories and the question
#     tool (which would block a headless run) are denied as well.
#   - read and edit/write are allowed in the working tree but denied under any .git, which may hold
#     credentials and from which git reads executable settings (core.fsmonitor, filter drivers,
#     hooks). These rules match the path as given, not a symlink's target, so run-auditor.sh refuses
#     to start when a link leaves the tree or enters .git, and checks .git independently. OpenCode 1.19.x cannot switch `write` (file creation) off without also switching
#     off `edit`, so it stays: it shares edit's rules, and guardrail.sh rejects any created file.
#   - formatter and lsp are off: both run programs chosen by the audited repo's own config.
jq -n \
  --argjson nogit '{"*": "allow", ".git": "deny", ".git/*": "deny", "*/.git": "deny", "*/.git/*": "deny"}' \
  --arg model "openrouter/$AUDITOR_MODEL" \
  --arg base "$OPENROUTER_BASE_URL" \
  '{
    "$schema": "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    snapshot: false,
    formatter: false,
    lsp: false,
    model: $model,
    small_model: $model,
    permission: {
      read: $nogit, glob: "allow", grep: "allow", list: "allow",
      edit: $nogit,
      bash: "deny", webfetch: "deny", websearch: "deny", task: "deny", skill: "deny",
      todowrite: "deny", question: "deny", lsp: "deny",
      external_directory: "deny", doom_loop: "deny"
    },
    tools: {
      bash: false, webfetch: false, websearch: false, task: false,
      todowrite: false, skill: false, question: false
    }
  }
  + (if $base == "" then {} else {provider: {openrouter: {options: {baseURL: $base}}}} end)' \
  > "$OPENCODE_HOME/opencode.json"

# Nothing after setup may change the config, and OpenCode reads it at every start, retries included.
chmod a-w "$OPENCODE_HOME/opencode.json"

# The catalog lists one "<provider>/<id>" header line followed by that model's JSON. A placeholder key
# makes OpenRouter visible to the listing; nothing here talks to the network.
CATALOG="$OPENCODE_HOME/catalog.txt"
if ! OPENROUTER_API_KEY="catalog-lookup" run_opencode models openrouter --verbose > "$CATALOG" 2> "$CATALOG.err"; then
  err "could not list OpenCode's model catalog: $(head -c 300 "$CATALOG.err" | tr '\n' ' ')"
fi

ENTRY=$(awk -v h="openrouter/$AUDITOR_MODEL" '
  $0 == h { inb = 1; next }
  inb && /^openrouter\// { exit }
  inb { print }' "$CATALOG")

if [ -z "$ENTRY" ] || ! VARIANTS=$(printf '%s' "$ENTRY" | jq -r '(.variants // {}) | keys | join(", ")' 2>/dev/null); then
  VER=$(run_opencode --version 2>/dev/null || echo "?")
  err "model '$AUDITOR_MODEL' is not in the model catalog of the pinned OpenCode ($VER). Pick a model OpenCode knows, or raise opencode-version."
fi

if [ -n "$AUDITOR_EFFORT" ]; then
  if ! printf '%s' "$ENTRY" | jq -e --arg v "$AUDITOR_EFFORT" '(.variants // {}) | has($v)' > /dev/null; then
    if [ -z "$VARIANTS" ]; then
      err "effort '$AUDITOR_EFFORT' is not available: '$AUDITOR_MODEL' declares no effort variants. Set effort: ''."
    fi
    err "effort '$AUDITOR_EFFORT' is not a variant of '$AUDITOR_MODEL'. Valid: $VARIANTS (or '' for the model default). OpenCode would silently ignore it."
  fi
fi

echo "OpenCode configured: model=$AUDITOR_MODEL effort=${AUDITOR_EFFORT:-<model default>} home=$OPENCODE_HOME"
