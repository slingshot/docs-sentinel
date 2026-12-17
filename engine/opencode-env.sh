#!/usr/bin/env bash
# Sourced by opencode-setup.sh and opencode-auditor.sh: the ONE place that decides what environment
# OpenCode runs in. Both scripts must agree, or setup would validate against a different config than
# the auditor runs with.
#
# The audited repository is untrusted input. Without these switches OpenCode merges the repo's own
# opencode.json / .opencode/ (which can re-enable bash, add MCP servers, and auto-load plugins and
# custom tools, i.e. arbitrary code), loads its AGENTS.md / CLAUDE.md as system instructions, and
# reads skills from it. Each switch below closes one of those doors; tests/opencode-live.bats proves
# against the pinned binary that a hostile repo gets none of them.
#
# Env contract:
#   OPENCODE_HOME (required)  isolated directory holding opencode.json and OpenCode's XDG state
#   OPENCODE_BIN  (optional)  default `opencode`

# The model providers the auditor supports, as OpenCode names them, and the variable each one reads
# its API key from. Adding one here is not enough: setup also needs its default model.
#   openrouter  OpenRouter                 OPENROUTER_API_KEY
#   vercel      Vercel AI Gateway          AI_GATEWAY_API_KEY
# shellcheck disable=SC2034  # used by the scripts that source this file
PROVIDER_KEY_VARS=(OPENROUTER_API_KEY AI_GATEWAY_API_KEY)
provider_key_var() {
  case "${1:-}" in
    openrouter) echo OPENROUTER_API_KEY ;;
    vercel) echo AI_GATEWAY_API_KEY ;;
    *) return 1 ;;
  esac
}

# opencode_cmd: set OPENCODE_CMD to the command prefix that runs OpenCode inside the isolated
# environment. An array (not a function) so callers can put `timeout` in front of it: `env` execs
# OpenCode, so the process a timeout signals IS OpenCode, never a wrapper shell it would outlive.
opencode_cmd() {
  local oh="${OPENCODE_HOME:?OPENCODE_HOME not set}"
  # -u: env-level config overrides would bypass the file we wrote, whoever set them.
  OPENCODE_CMD=(env -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR -u OPENCODE_PERMISSION
    -u OPENCODE_AUTO_SHARE -u OPENCODE_ENABLE_EXA -u OPENCODE_EXPERIMENTAL -u OPENCODE_SERVER_PASSWORD
    HOME="$oh/home"
    XDG_CONFIG_HOME="$oh/config" XDG_DATA_HOME="$oh/data"
    XDG_CACHE_HOME="$oh/cache" XDG_STATE_HOME="$oh/state"
    OPENCODE_CONFIG="$oh/opencode.json"
    OPENCODE_DISABLE_PROJECT_CONFIG=1
    OPENCODE_DISABLE_CLAUDE_CODE=1
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1
    OPENCODE_DISABLE_EXTERNAL_SKILLS=1
    OPENCODE_DISABLE_DEFAULT_PLUGINS=1
    OPENCODE_PURE=1
    OPENCODE_DISABLE_LSP_DOWNLOAD=1
    OPENCODE_DISABLE_MODELS_FETCH=1
    OPENCODE_DISABLE_AUTOUPDATE=1
    "${OPENCODE_BIN:-opencode}")
}

# run_opencode <args...>: run OpenCode inside the isolated environment.
run_opencode() {
  opencode_cmd
  "${OPENCODE_CMD[@]}" "$@"
}
