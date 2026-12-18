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
#   AUDITOR_PROVIDER  (optional)  openrouter (default) or vercel (Vercel AI Gateway)
#   AUDITOR_MODEL     (optional)  the provider's model slug; empty = DeepSeek V4.1 Flash 1214
#                                 (deepseek/deepseek-v4.1-flash-1214 on both providers)
#   AUDITOR_EFFORT    (optional)  OpenCode variant (reasoning effort); empty = the model's default
#   AUDITOR_BASE_URL  (optional)  override the provider's endpoint (tests and the bench's proxy)
#   OPENCODE_HOME     (optional)  default $RUNNER_TEMP/opencode
#   OPENCODE_BIN      (optional)  default `opencode`
#   RUNNER_TEMP       (optional)  default /tmp
#
# The provider and model end up in opencode.json, which is what opencode-auditor.sh runs with.
# Never needs the API key: the catalog lookup is offline.
#
# A model newer than the pinned OpenCode's catalog can still be used when engine/models.json defines
# it for the provider: that definition goes into opencode.json, and the catalog check below then sees
# it like any built-in model. The default model is one of these.
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=engine/opencode-env.sh
. "$ENGINE_DIR/opencode-env.sh"

err() { echo "::error::$1" >&2; exit 1; }

PROVIDER="${AUDITOR_PROVIDER:-openrouter}"
case "$PROVIDER" in
  openrouter | vercel) DEFAULT_MODEL="deepseek/deepseek-v4.1-flash-1214" ;;
  *) err "provider must be 'openrouter' or 'vercel' (got '$PROVIDER')." ;;
esac
KEY_VAR=$(provider_key_var "$PROVIDER")
AUDITOR_MODEL="${AUDITOR_MODEL:-$DEFAULT_MODEL}"
AUDITOR_EFFORT="${AUDITOR_EFFORT:-}"
AUDITOR_BASE_URL="${AUDITOR_BASE_URL:-}"
export OPENCODE_HOME="${OPENCODE_HOME:-${RUNNER_TEMP:-/tmp}/opencode}"

# Character whitelists: these values end up in argv, JSON and $GITHUB_ENV, so a newline or quote has
# no business in them.
if ! [[ "$AUDITOR_MODEL" =~ ^[A-Za-z0-9._~:-]+/[A-Za-z0-9._~:/-]+$ ]]; then
  err "model must be a $PROVIDER model slug like '$DEFAULT_MODEL' (got '$AUDITOR_MODEL')."
fi
if ! [[ "$AUDITOR_BASE_URL" =~ ^(https?://[A-Za-z0-9._~:/%-]+)?$ ]]; then
  err "base URL must be a plain http(s) URL (got '$AUDITOR_BASE_URL')."
fi
if ! [[ "$AUDITOR_EFFORT" =~ ^[a-z0-9_-]*$ ]]; then
  err "effort must be a plain variant name like 'high' (got '$AUDITOR_EFFORT')."
fi

MODEL_DEF=$(jq -c --arg p "$PROVIDER" --arg m "$AUDITOR_MODEL" '.[$p][$m] // {}' "$ENGINE_DIR/models.json")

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
#   - a model engine/models.json defines is added under provider.<id>.models.
#   - enabled_providers holds only the chosen provider, so no other key in the environment (a
#     runner's own, say) can route the audit, or the small model, anywhere else.
jq -n \
  --argjson nogit '{"*": "allow", ".git": "deny", ".git/*": "deny", "*/.git": "deny", "*/.git/*": "deny"}' \
  --arg provider "$PROVIDER" \
  --arg model "$PROVIDER/$AUDITOR_MODEL" \
  --arg base "$AUDITOR_BASE_URL" \
  --arg slug "$AUDITOR_MODEL" \
  --argjson def "$MODEL_DEF" \
  '{
    "$schema": "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    snapshot: false,
    formatter: false,
    lsp: false,
    enabled_providers: [$provider],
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
  + ({}
      + (if $base == "" then {} else {options: {baseURL: $base}} end)
      + (if $def == {} then {} else {models: {($slug): $def}} end)
     | if . == {} then {} else {provider: {($provider): .}} end)' \
  > "$OPENCODE_HOME/opencode.json"

# Nothing after setup may change the config, and OpenCode reads it at every start, retries included.
chmod a-w "$OPENCODE_HOME/opencode.json"

# The catalog lists one "<provider>/<id>" header line followed by that model's JSON. A placeholder key
# makes the provider visible to the listing; nothing here talks to the network.
CATALOG="$OPENCODE_HOME/catalog.txt"
if ! (unset "${PROVIDER_KEY_VARS[@]}"; export "$KEY_VAR=catalog-lookup"; run_opencode models "$PROVIDER" --verbose) > "$CATALOG" 2> "$CATALOG.err"; then
  err "could not list OpenCode's model catalog: $(head -c 300 "$CATALOG.err" | tr '\n' ' ')"
fi

ENTRY=$(awk -v h="$PROVIDER/$AUDITOR_MODEL" -v p="$PROVIDER/" '
  $0 == h { inb = 1; next }
  inb && index($0, p) == 1 { exit }
  inb { print }' "$CATALOG")

if [ -z "$ENTRY" ] || ! VARIANTS=$(printf '%s' "$ENTRY" | jq -r '(.variants // {}) | keys | join(", ")' 2>/dev/null); then
  VER=$(run_opencode --version 2>/dev/null || echo "?")
  err "model '$AUDITOR_MODEL' is not in the pinned OpenCode's ($VER) catalog for provider '$PROVIDER'. Pick a model OpenCode knows, or raise opencode-version."
fi

if [ -n "$AUDITOR_EFFORT" ]; then
  if ! printf '%s' "$ENTRY" | jq -e --arg v "$AUDITOR_EFFORT" '(.variants // {}) | has($v)' > /dev/null; then
    if [ -z "$VARIANTS" ]; then
      err "effort '$AUDITOR_EFFORT' is not available: '$AUDITOR_MODEL' declares no effort variants. Set effort: ''."
    fi
    err "effort '$AUDITOR_EFFORT' is not a variant of '$AUDITOR_MODEL'. Valid: $VARIANTS (or '' for the model default). OpenCode would silently ignore it."
  fi
fi

echo "OpenCode configured: provider=$PROVIDER model=$AUDITOR_MODEL effort=${AUDITOR_EFFORT:-<model default>} home=$OPENCODE_HOME"
