#!/usr/bin/env bash
# Prepare the isolated OpenCode home the auditor runs in, and refuse a model or effort the pinned
# OpenCode does not know. Runs once per job, before run-auditor.sh.
#
# Why validate here: OpenCode ships its model catalog inside the binary (models fetch is disabled for
# reproducibility). A slug missing from that catalog fails every attempt with an opaque
# "Model unavailable" error, and an effort the model does not declare is refused for the same reason.
# Both are config errors, so they fail the step here instead of surfacing as an "inconclusive" audit.
#
# The catalog is read from the pinned binary itself: an ephemeral standalone server (no background
# service) warms the repository location and answers GET /api/model. It needs no API key — a
# placeholder key is used and the probe points the provider at an unroutable base URL so nothing can
# leave the machine.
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
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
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

if [ -e "$OPENCODE_HOME" ]; then chmod -R u+w "$OPENCODE_HOME"; fi
rm -rf "$OPENCODE_HOME"
mkdir -p "$OPENCODE_HOME"/{home,config/opencode,data,cache,state,tmp}
# Backstop to --standalone: never let any OpenCode command start/attach a background service.
printf '{"disabled":true}\n' > "$OPENCODE_HOME/config/opencode/service.json"

# The trusted .git guard plugin lives beside this script, never in the audited repository.
GIT_GUARD="$ENGINE_DIR/git-guard"

# OpenCode 2.6.4 reads the V2 config schema. V1 is still migrated, but silently weaker: `execute`
# stays allowed and `small_model` pins only the title agent, so write V2 directly.
#   - model AND the title/summary agents are pinned: otherwise background calls go to a default model.
#   - permissions deny everything first, then allow only the five file tools (read, glob, grep and
#     edit, which also governs write). shell is absent: `git diff --output=<path>` alone is a
#     file-write primitive that would bypass the guardrail. read/edit deny .git last (last match
#     wins); grep/glob are guarded by the trusted plugin because 2.6.4 matches their permission rule
#     against the search pattern, not the path.
#   - the opencode.tools plugin is removed: worktree_remove shares the `edit` action and cannot be
#     denied separately.
#   - policies allow only the chosen provider (no other key can route the audit or a background
#     call elsewhere) and deny skills, external plugins and MCP servers as defense in depth.
#   - formatter and lsp are off: both run programs chosen by the audited repo's own config.
write_config() {
  local base="$1"
  jq -n \
    --arg provider "$PROVIDER" \
    --arg model "$PROVIDER/$AUDITOR_MODEL" \
    --arg base "$base" \
    --arg plugin "$GIT_GUARD" \
    '{
      "$schema": "https://opencode.ai/config.json",
      update: "disable",
      share: "disabled",
      snapshots: false,
      formatter: false,
      lsp: false,
      model: $model,
      agents: {
        title: {model: $model},
        summary: {model: $model}
      },
      policies: [
        {action: "provider.use", resource: "*", effect: "deny"},
        {action: "provider.use", resource: $provider, effect: "allow"},
        {action: "skill.use", resource: "*", effect: "deny"},
        {action: "plugin.use", resource: "*", effect: "deny"},
        {action: "plugin.use", resource: $plugin, effect: "allow"},
        {action: "mcp.use", resource: "*", effect: "deny"}
      ],
      plugins: ["-opencode.tools", $plugin],
      permissions: [
        {action: "*", resource: "*", effect: "deny"},
        {action: "read", resource: "*", effect: "allow"},
        {action: "read", resource: ".git", effect: "deny"},
        {action: "read", resource: ".git/*", effect: "deny"},
        {action: "read", resource: "*/.git", effect: "deny"},
        {action: "read", resource: "*/.git/*", effect: "deny"},
        {action: "glob", resource: "*", effect: "allow"},
        {action: "grep", resource: "*", effect: "allow"},
        {action: "edit", resource: "*", effect: "allow"},
        {action: "edit", resource: ".git", effect: "deny"},
        {action: "edit", resource: ".git/*", effect: "deny"},
        {action: "edit", resource: "*/.git", effect: "deny"},
        {action: "edit", resource: "*/.git/*", effect: "deny"}
      ]
    }
    + (if $base == "" then {} else {providers: {($provider): {settings: {baseURL: $base}}}} end)' \
    > "$OPENCODE_HOME/opencode.json"
}

# Start with a probe config that can only fail to connect: the catalog is bundled in the binary, and
# this guarantees a provider plugin that eagerly calls <baseURL>/models/user cannot reach the network.
write_config "http://127.0.0.1:9/unreachable"

PROBE_DIR=$(pwd -P)
PROBE_LOG="$OPENCODE_HOME/catalog-probe.log"
MODEL_JSON="$OPENCODE_HOME/catalog-model.json"
SPID=""
probe_cleanup() {
  if [ -n "$SPID" ]; then
    kill "$SPID" 2> /dev/null || true
    wait "$SPID" 2> /dev/null || true
    SPID=""
  fi
}
trap probe_cleanup EXIT

# `serve` has no --standalone flag in 2.6.4: it IS a standalone server (it never attaches to the
# background service), and the isolated XDG dirs plus service.json keep the service out of it.
(
  unset "${PROVIDER_KEY_VARS[@]}"
  export "$KEY_VAR=catalog-lookup"
  cd "$PROBE_DIR" || exit 1
  opencode_cmd
  exec "${OPENCODE_CMD[@]}" serve --hostname 127.0.0.1 --port 0
) > "$PROBE_LOG" 2>&1 &
SPID=$!

URL=""
PW=""
for _ in $(seq 1 100); do
  URL=$(awk '/server listening on/{print $4}' "$PROBE_LOG" 2> /dev/null || true)
  PW=$(awk '/server password/{print $3}' "$PROBE_LOG" 2> /dev/null || true)
  if [ -n "$URL" ] && [ -n "$PW" ]; then break; fi
  kill -0 "$SPID" 2> /dev/null || break
  sleep 0.1
done
if [ -z "$URL" ] || [ -z "$PW" ]; then
  probe_cleanup
  err "could not list OpenCode's model catalog: $(head -c 300 "$PROBE_LOG" | tr '\n' ' ')"
fi

# /api/model is empty on a cold location: call /api/plugin first to warm the repository location,
# then retry both within a bounded budget.
listed=0
for _ in $(seq 1 80); do
  curl -sf --max-time 5 -u "opencode:$PW" -G "$URL/api/plugin" \
    --data-urlencode "location[directory]=$PROBE_DIR" -o /dev/null 2> /dev/null || true
  curl -sf --max-time 5 -u "opencode:$PW" -G "$URL/api/model" \
    --data-urlencode "location[directory]=$PROBE_DIR" -o "$MODEL_JSON" 2> /dev/null || true
  if [ -s "$MODEL_JSON" ] && [ "$(jq '.data | length' "$MODEL_JSON" 2> /dev/null || echo 0)" -gt 0 ]; then
    listed=1
    break
  fi
  kill -0 "$SPID" 2> /dev/null || break
  sleep 0.25
done
probe_cleanup
trap - EXIT
if [ "$listed" -ne 1 ]; then
  err "could not list OpenCode's model catalog: $(head -c 300 "$PROBE_LOG" | tr '\n' ' ')"
fi

MODEL_INFO=$(jq -c --arg p "$PROVIDER" --arg m "$AUDITOR_MODEL" \
  '[.data[] | select(.providerID == $p and .id == $m)] | .[0] // empty' "$MODEL_JSON" 2> /dev/null || true)
if [ -z "$MODEL_INFO" ]; then
  VER=$(run_opencode --version 2> /dev/null || echo "?")
  err "model '$AUDITOR_MODEL' is not in the pinned OpenCode's ($VER) catalog for provider '$PROVIDER'. Pick a model OpenCode knows, or raise opencode-version."
fi

VARIANTS=$(printf '%s' "$MODEL_INFO" | jq -r '(.variants // []) | map(.id) | sort | join(", ")')
if [ -n "$AUDITOR_EFFORT" ]; then
  if ! printf '%s' "$MODEL_INFO" | jq -e --arg v "$AUDITOR_EFFORT" '(.variants // []) | any(.id == $v)' > /dev/null; then
    if [ -z "$VARIANTS" ]; then
      err "effort '$AUDITOR_EFFORT' is not available: '$AUDITOR_MODEL' declares no effort variants. Set effort: ''."
    fi
    err "effort '$AUDITOR_EFFORT' is not a variant of '$AUDITOR_MODEL'. Valid: $VARIANTS (or '' for the model default). OpenCode would refuse it."
  fi
fi

rm -f "$PROBE_LOG" "$MODEL_JSON"
write_config "$AUDITOR_BASE_URL"

# Nothing after setup may change the config, and OpenCode reads it at every start, retries included.
chmod a-w "$OPENCODE_HOME/opencode.json"

echo "OpenCode configured: provider=$PROVIDER model=$AUDITOR_MODEL effort=${AUDITOR_EFFORT:-<model default>} home=$OPENCODE_HOME"
