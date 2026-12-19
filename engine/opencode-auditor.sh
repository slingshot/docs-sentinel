#!/usr/bin/env bash
# The auditor binary run-auditor.sh invokes: `opencode-auditor.sh -p <prompt>`. Runs OpenCode headless
# in the isolated home opencode-setup.sh prepared, keeps its raw events, and prints them normalized to
# the minimal stream-json contract classify-run.sh and extract-summary.sh read: assistant events for
# the final assistant message's text parts, then exactly one terminal result event.
#
# The completion contract lives HERE, because OpenCode's exit status is not enough on its own.
# OpenCode 2.6.4 changes two behaviours this guards against:
#   - output truncation no longer just ends with finish reason "length": after two automatic
#     continuations it emits an `output-limit` error event (and exits non-zero).
#   - 5xx/transport errors are retried ~10 times by OpenCode itself (~90 s, emitting `retry` events)
#     before the terminal `error` event. A dropped stream can emit partial `text` events and each
#     retry gets a new messageID, so only text parts of the LAST assistant message are emitted; a
#     partial answer from a failed attempt can never be taken as the summary.
# A run counts as completed only when ALL hold:
#   - OpenCode was not killed by the timeout
#   - no `error` event (provider errors, retries exhausted, output limit, unknown model, ...)
#   - OpenCode exited 0
#   - every event line parses as a JSON object
#   - at least one step finished, and the LAST step_finish has reason "stop"
# Anything else becomes an is_error result, which run-auditor.sh treats as an execution failure.
#
# Env contract:
#   OPENROUTER_API_KEY   (required for provider openrouter)  read by OpenCode from the environment;
#   AI_GATEWAY_API_KEY   (required for provider vercel)      never put in argv
#   AUDITOR_EFFORT       (optional)  OpenCode variant; validated by opencode-setup.sh
#   AUDITOR_TIMEOUT_SECS (optional)  default 540, per attempt
#   OPENCODE_HOME        (optional)  default $RUNNER_TEMP/opencode
#   OPENCODE_BIN         (optional)  default `opencode`, overridden in tests
#   RUNNER_TEMP          (optional)  default /tmp
#
# Provider and model come from the opencode.json opencode-setup.sh wrote, never from the environment,
# so the auditor always runs exactly what setup validated.
#
# Exits 0 whenever it printed a normalized stream (the verdict is in the result event); 2 on misuse.
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=engine/opencode-env.sh
. "$ENGINE_DIR/opencode-env.sh"

TMP="${RUNNER_TEMP:-/tmp}"
export OPENCODE_HOME="${OPENCODE_HOME:-$TMP/opencode}"
TIMEOUT_SECS="${AUDITOR_TIMEOUT_SECS:-540}"
AUDITOR_EFFORT="${AUDITOR_EFFORT:-}"

usage() { echo "opencode-auditor: $1" >&2; exit 2; }

prompt=""
have_prompt=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -p) [ "$#" -ge 2 ] || usage "-p needs a prompt"; prompt="$2"; have_prompt=1; shift 2 ;;
    *) usage "unexpected argument '$1'" ;;
  esac
done
[ "$have_prompt" -eq 1 ] || usage "missing -p <prompt>"
[ -f "$OPENCODE_HOME/opencode.json" ] || usage "no config at $OPENCODE_HOME/opencode.json; run opencode-setup.sh first"
MODEL=$(jq -r '.model // empty' "$OPENCODE_HOME/opencode.json")
KEY_VAR=$(provider_key_var "${MODEL%%/*}") || usage "unsupported model '$MODEL' in $OPENCODE_HOME/opencode.json"
[ -n "${!KEY_VAR:-}" ] || usage "$KEY_VAR not set"
[[ "$TIMEOUT_SECS" =~ ^[1-9][0-9]*$ ]] || usage "AUDITOR_TIMEOUT_SECS must be a positive integer"

# The prompt skeleton names Claude-style tools; OpenCode's are lowercase. The leading text also keeps
# the positional message from ever starting with '-'.
PREAMBLE="Harness note: in this environment your file tools are named read, glob, grep and edit. Wherever the instructions below say Read, Grep, Glob or Edit, use the matching tool here."
message="$PREAMBLE

$prompt"

n=1
while [ -e "$TMP/opencode-events-$n.jsonl" ]; do n=$((n + 1)); done
RAW="$TMP/opencode-events-$n.jsonl"

# `--standalone` forces a private server even if a background service is registered. `-m` carries the
# effort as `provider/model#variant`; 2.6.4 removed the old separate variant flags.
MODEL_ARG="$MODEL"
if [ -n "$AUDITOR_EFFORT" ]; then MODEL_ARG="$MODEL#$AUDITOR_EFFORT"; fi
args=(run --standalone --format json --title docs-sentinel -m "$MODEL_ARG" "$message")

# `timeout` is coreutils (present on GitHub's Linux runners). Without it, the workflow's step timeout
# is the only bound.
# Only the chosen provider's key reaches OpenCode.
opencode_cmd
cmd=(env)
for v in "${PROVIDER_KEY_VARS[@]}"; do [ "$v" = "$KEY_VAR" ] || cmd+=(-u "$v"); done
cmd+=("${OPENCODE_CMD[@]}" "${args[@]}")
if command -v timeout > /dev/null 2>&1; then
  cmd=(timeout --kill-after=15 "$TIMEOUT_SECS" "${cmd[@]}")
fi

# stdin is /dev/null: `opencode run` appends piped stdin to the message and waits for EOF, so an
# inherited pipe would both hang the run and smuggle text into the prompt.
set +e
"${cmd[@]}" < /dev/null > "$RAW"
rc=$?
set -e

# Normalize. Each raw line is kept as a string first, so a truncated or non-object line is detected
# rather than skipped. `cost` is OpenCode's estimate from its own catalog prices; tokens live under
# step_finish.part.tokens (2.6.4 has no tokens.total) and are summed field by field.
jq -R -s -c --argjson rc "$rc" --argjson timeout "$TIMEOUT_SECS" '
  [ split("\n")[] | select(test("\\S")) | (try fromjson catch {__malformed: true}) ] as $raw
  | [ $raw[] | select(type == "object" and (has("__malformed") | not)) ] as $ev
  | ($raw | length) as $total
  | ($ev | length) as $ok
  | [ $ev[] | select(.type == "error") ] as $errors
  | [ $ev[] | select(.type == "step_finish") ] as $steps
  | ($steps | last | .part.reason // null) as $finish
  | ([ $ev[] | select(.type == "text" and (.part.messageID // null) != null) | .part.messageID ] | last) as $last_msg
  | (if $rc == 124 or $rc == 137 then "opencode timed out after \($timeout)s"
     elif ($errors | length) > 0 then
       ($errors[0].error) as $e
       | "opencode error: " + (($e.type // $e.name // "error") | tostring)
         + (if ($e.status // $e.data.statusCode // null) != null
            then " \($e.status // $e.data.statusCode)" else "" end)
         + (if ($e.message // $e.data.message // null) != null
            then ": \($e.message // $e.data.message)" else "" end)
     elif $rc != 0 then "opencode exited with status \($rc)"
     elif $ok != $total then "malformed or truncated opencode event stream (\($ok)/\($total) lines parsed)"
     elif ($steps | length) == 0 then "opencode finished no step"
     elif $finish != "stop" then "final step ended with reason \"\($finish)\", not \"stop\""
     else null end) as $failure
  | ( $ev[]
      | select(.type == "text" and $last_msg != null and .part.messageID == $last_msg
               and (.part.text | type) == "string")
      | {type: "assistant", message: {content: [{type: "text", text: .part.text}]}} ),
    ( {type: "result",
       subtype: (if $failure == null then "success" else "error_during_execution" end),
       is_error: ($failure != null),
       num_turns: ($steps | length),
       total_cost_usd: ([ $steps[] | .part.cost // 0 ] | add // 0),
       usage: {
         input_tokens: ([ $steps[] | .part.tokens.input // 0 ] | add // 0),
         output_tokens: ([ $steps[] | .part.tokens.output // 0 ] | add // 0),
         reasoning_tokens: ([ $steps[] | .part.tokens.reasoning // 0 ] | add // 0),
         cache_read_input_tokens: ([ $steps[] | .part.tokens.cache.read // 0 ] | add // 0)
       } }
      + (if $failure == null then {} else {result: $failure} end) )
' "$RAW"
