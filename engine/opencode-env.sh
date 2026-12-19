#!/usr/bin/env bash
# Sourced by opencode-setup.sh and opencode-auditor.sh: the ONE place that decides what environment
# OpenCode runs in. Both scripts must agree, or setup would validate against a different config than
# the auditor runs with.
#
# The audited repository is untrusted input. OpenCode 2.6.4 merges the repo's own opencode.json /
# .opencode/ (which can re-enable shell, add MCP servers, and auto-load plugins, i.e. arbitrary code),
# reads parent-directory config, loads AGENTS.md / CLAUDE.md as system instructions, and reads skills
# from .opencode, .claude and .agents. Each switch below closes one of those doors; tests/opencode-live.bats
# proves against the pinned binary that a hostile repo gets none of them.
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
#
# Every OpenCode invocation must pass --standalone (run, debug, api, models): without it `run` can
# reuse a registered background service, and other commands start one on fixed port 49374 and leave
# it running. setup also writes config/opencode/service.json {"disabled":true} as a backstop.
opencode_cmd() {
  local oh="${OPENCODE_HOME:?OPENCODE_HOME not set}"
  # -u: env-level config overrides would bypass the file we wrote, whoever set them.
  # OPENCODE_CONFIG_PROJECT_DISABLE is read with `??`: a 0 inherited from the caller would cancel
  # OPENCODE_DISABLE_PROJECT_CONFIG=1, so both are forced to 1 here.
  OPENCODE_CMD=(env
    -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CLI_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR
    -u OPENCODE_MODELS_URL -u OPENCODE_MODELS_PATH -u OPENCODE_FLAGS
    -u OPENCODE_SERVER_PASSWORD -u OPENCODE_PASSWORD
    -u OTEL_EXPORTER_OTLP_ENDPOINT -u OTEL_EXPORTER_OTLP_HEADERS
    -u OTEL_RESOURCE_ATTRIBUTES -u OTEL_SERVICE_NAME
    HOME="$oh/home"
    XDG_CONFIG_HOME="$oh/config" XDG_DATA_HOME="$oh/data"
    XDG_CACHE_HOME="$oh/cache" XDG_STATE_HOME="$oh/state"
    TMPDIR="$oh/tmp"
    OPENCODE_CONFIG="$oh/opencode.json"
    OPENCODE_DISABLE_PROJECT_CONFIG=1
    OPENCODE_CONFIG_PROJECT_DISABLE=1
    OPENCODE_DISABLE_CLAUDE_CODE=1
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1
    OPENCODE_DISABLE_MODELS_FETCH=1
    OPENCODE_DISABLE_AUTOUPDATE=1
    OPENCODE_DISABLE_FREE_MODELS=1
    "${OPENCODE_BIN:-opencode}")
}

# run_opencode <args...>: run OpenCode inside the isolated environment.
run_opencode() {
  opencode_cmd
  "${OPENCODE_CMD[@]}" "$@"
}
