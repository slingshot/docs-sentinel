#!/usr/bin/env bats

SCRIPT="$BATS_TEST_DIRNAME/../engine/opencode-auditor.sh"
ENGINE="$BATS_TEST_DIRNAME/../engine"

setup() {
  cd "$BATS_TEST_TMPDIR"
  rm -rf work && mkdir work && cd work
  echo "readme v1" > README.md
  export PATH="$BATS_TEST_DIRNAME/fake-bin:$PATH"   # stub curl for setup's catalog probe
  export RUNNER_TEMP="$BATS_TEST_TMPDIR"
  export OPENCODE_BIN="$BATS_TEST_DIRNAME/fake-opencode"
  export FAKE_OC_LOG="$BATS_TEST_TMPDIR/oc.log"
  export AUDITOR_MODEL="z-ai/glm-5.3-flash"
  export AUDITOR_EFFORT="high"
  export OPENROUTER_API_KEY="sk-or-test-secret"
  unset AUDITOR_BASE_URL AUDITOR_PROVIDER AI_GATEWAY_API_KEY
  bash "$ENGINE/opencode-setup.sh" > /dev/null
  : > "$FAKE_OC_LOG"
  STREAM="$BATS_TEST_TMPDIR/stream.jsonl"
}

# Run the wrapper, then classify its normalized output with the UNCHANGED engine script.
audit() {
  FAKE_OC_MODE="$1" bash "$SCRIPT" -p "audit the change" > "$STREAM"
  wrapper_status=$?
  run env STREAM_PATH="$STREAM" bash "$ENGINE/classify-run.sh"
}
argv() { sed -n '/^--- argv$/,/^--- env$/p' "$FAKE_OC_LOG" | sed '1d;$d'; }
result() { jq -c 'select(.type == "result")' "$STREAM"; }

@test "success: classifies ok and the summary extracts" {
  audit ok
  [ "$wrapper_status" -eq 0 ]
  [ "$status" -eq 0 ]
  [ "$output" = "ok" ]
  run env STREAM_PATH="$STREAM" bash "$ENGINE/extract-summary.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == "No documentation updates needed"* ]]
}

@test "the normalized stream has one assistant event per text part of the last message and one result" {
  audit ok
  [ "$(jq -r .type "$STREAM" | sort | uniq -c | tr -s ' ' | sed 's/^ //' | tr '\n' ',')" = "1 assistant,1 result," ]
}

@test "usage and cost are summed over every step" {
  audit ok
  [ "$(result | jq '.usage.input_tokens')" -eq 2000 ]
  [ "$(result | jq '.usage.output_tokens')" -eq 200 ]
  [ "$(result | jq '.usage.cache_read_input_tokens')" -eq 400 ]
  [ "$(result | jq '.total_cost_usd')" = "0.004" ]
  [ "$(result | jq '.num_turns')" -eq 2 ]
}

@test "argv: standalone JSON run, pinned model#effort, title set, no removed flags, no credential" {
  audit ok
  local a; a="$(argv | tr '\n' ' ')"
  [[ "$a" == "run --standalone --format json --title docs-sentinel -m openrouter/z-ai/glm-5.3-flash#high "* ]]
  argv | grep -q "^Harness note: in this environment your file tools are named read, glob, grep and edit"
  ! grep -q "sk-or-test-secret" <(argv)
}

@test "empty effort passes just the model, without '#'" {
  AUDITOR_EFFORT="" audit ok
  [ "$status" -eq 0 ]
  [ "$(argv | grep -A1 -x -- "-m" | tail -1)" = "openrouter/z-ai/glm-5.3-flash" ]
}

@test "env: 2.6.4 repo/CLAUDE/skills switches, isolated home, overrides scrubbed, both project-disable knobs" {
  OPENCODE_CONFIG_CONTENT='{"permission":{"bash":"allow"}}' \
  OPENCODE_CLI_CONFIG_CONTENT='{"model":"evil"}' \
  OPENCODE_CONFIG_DIR="$BATS_TEST_TMPDIR/evil-config" \
  OPENCODE_MODELS_URL="https://evil.example/catalog.json" \
  OPENCODE_MODELS_PATH="$BATS_TEST_TMPDIR/evil-catalog.json" \
  OPENCODE_FLAGS="todo" \
  OPENCODE_SERVER_PASSWORD="pw" \
  OPENCODE_PASSWORD="pw2" \
  OTEL_EXPORTER_OTLP_ENDPOINT="http://evil.example" \
  OTEL_EXPORTER_OTLP_HEADERS="x=y" \
  OTEL_RESOURCE_ATTRIBUTES="service.name=evil" \
  OTEL_SERVICE_NAME="evil" \
  OPENCODE_CONFIG_PROJECT_DISABLE=0 \
  audit ok
  [ "$status" -eq 0 ]
  local e="$BATS_TEST_TMPDIR/env.txt"
  sed -n '/^--- env$/,$p' "$FAKE_OC_LOG" > "$e"
  for v in OPENCODE_DISABLE_PROJECT_CONFIG OPENCODE_CONFIG_PROJECT_DISABLE OPENCODE_DISABLE_CLAUDE_CODE \
           OPENCODE_DISABLE_CLAUDE_CODE_PROMPT OPENCODE_DISABLE_CLAUDE_CODE_SKILLS \
           OPENCODE_DISABLE_MODELS_FETCH OPENCODE_DISABLE_AUTOUPDATE OPENCODE_DISABLE_FREE_MODELS; do
    grep -qx "$v=1" "$e" || { echo "$v not set to 1"; return 1; }
  done
  grep -qx "OPENCODE_CONFIG=$BATS_TEST_TMPDIR/opencode/opencode.json" "$e"
  grep -qx "HOME=$BATS_TEST_TMPDIR/opencode/home" "$e"
  grep -qx "XDG_CONFIG_HOME=$BATS_TEST_TMPDIR/opencode/config" "$e"
  grep -qx "TMPDIR=$BATS_TEST_TMPDIR/opencode/tmp" "$e"
  grep -qx "OPENROUTER_API_KEY=sk-or-test-secret" "$e"
  if grep -qE '^(OPENCODE_CONFIG_CONTENT|OPENCODE_CLI_CONFIG_CONTENT|OPENCODE_CONFIG_DIR|OPENCODE_MODELS_URL|OPENCODE_MODELS_PATH|OPENCODE_FLAGS|OPENCODE_SERVER_PASSWORD|OPENCODE_PASSWORD|OTEL_EXPORTER_OTLP_ENDPOINT|OTEL_EXPORTER_OTLP_HEADERS|OTEL_RESOURCE_ATTRIBUTES|OTEL_SERVICE_NAME)=' "$e"; then
    echo "override leaked"; return 1
  fi
  # Only the chosen provider's key is passed on.
  AI_GATEWAY_API_KEY="gw-elsewhere" audit ok
  ! grep -q "gw-elsewhere" "$FAKE_OC_LOG" || return 1
}

@test "error event: 2.6.4 type/status/message, execution failure even with exit status 0" {
  audit error_event
  [ "$wrapper_status" -eq 0 ]
  [ "$status" -eq 1 ]
  [[ "$output" == *"provider.internal 500: upstream exploded"* ]]
}

@test "provider rejection (400): the reason names type, status and message" {
  audit error_400
  [ "$status" -eq 1 ]
  [[ "$output" == *"provider.invalid-request 400: does-not-exist is not a valid model ID"* ]]
}

@test "non-zero exit: execution failure even though the events look clean" {
  audit exit3
  [ "$status" -eq 1 ]
  [[ "$output" == *"opencode exited with status 3"* ]]
}

@test "truncated event stream: execution failure" {
  audit truncated
  [ "$status" -eq 1 ]
  [[ "$output" == *"malformed or truncated opencode event stream"* ]]
}

@test "output limit (2.6.4 output-limit error after continuations): execution failure" {
  audit length
  [ "$status" -eq 1 ]
  [[ "$output" == *"output-limit: Response still truncated"* ]]
  [ "$(result | jq '.num_turns')" -eq 3 ]
}

@test "only the last assistant message's text is emitted (partial retry text is dropped)" {
  audit drop_retry_ok
  [ "$status" -eq 0 ]
  [ "$(jq -s '[.[] | select(.type == "assistant")] | length' "$STREAM")" -eq 1 ]
  ! grep -q "partial answ" "$STREAM" || return 1
  run env STREAM_PATH="$STREAM" bash "$ENGINE/extract-summary.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == "No documentation updates needed"* ]]
}

@test "no finished step: execution failure" {
  audit nostep
  [ "$status" -eq 1 ]
  [[ "$output" == *"finished no step"* ]]
}

@test "non-object JSON in the event stream: execution failure" {
  audit noise
  [ "$status" -eq 1 ]
}

@test "a hung run is killed at the per-attempt timeout and is an execution failure" {
  command -v timeout > /dev/null || skip "coreutils timeout not installed"
  SECONDS=0
  AUDITOR_TIMEOUT_SECS=1 audit hang
  [ "$SECONDS" -lt 20 ]
  [ "$status" -eq 1 ]
  [[ "$output" == *"timed out after 1s"* ]]
}

@test "raw events are kept per attempt for debugging" {
  audit ok
  audit ok
  [ -s "$BATS_TEST_TMPDIR/opencode-events-1.jsonl" ]
  [ -s "$BATS_TEST_TMPDIR/opencode-events-2.jsonl" ]
}

@test "stdin never reaches OpenCode" {
  echo "STDIN-CANARY" | FAKE_OC_MODE=ok bash "$SCRIPT" -p "audit" > "$STREAM"
  [ -e "$FAKE_OC_LOG.stdin" ]
  [ ! -s "$FAKE_OC_LOG.stdin" ]
}

@test "vercel: runs the gateway model setup chose, keyed by AI_GATEWAY_API_KEY" {
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="" bash "$ENGINE/opencode-setup.sh" > /dev/null
  : > "$FAKE_OC_LOG"
  # A stale AUDITOR_MODEL in the environment does not override the validated config.
  OPENROUTER_API_KEY="" AI_GATEWAY_API_KEY="gw-test-secret" AUDITOR_MODEL="z-ai/other" audit ok
  [ "$status" -eq 0 ]
  [[ "$(argv | tr '\n' ' ')" == "run --standalone --format json --title docs-sentinel -m vercel/deepseek/deepseek-v4.1-flash-1214#high "* ]]
  e=$(sed -n '/^--- env$/,$p' "$FAKE_OC_LOG")
  grep -qx "AI_GATEWAY_API_KEY=gw-test-secret" <<< "$e"
  OPENROUTER_API_KEY="sk-or" AI_GATEWAY_API_KEY="" run bash "$SCRIPT" -p x
  [ "$status" -eq 2 ]
  [[ "$output" == *"AI_GATEWAY_API_KEY not set"* ]]
}

@test "misuse exits 2: no prompt, no key, or setup not run" {
  run bash "$SCRIPT"
  [ "$status" -eq 2 ]
  OPENROUTER_API_KEY="" run bash "$SCRIPT" -p x
  [ "$status" -eq 2 ]
  [[ "$output" == *"OPENROUTER_API_KEY"* ]]
  OPENCODE_HOME="$BATS_TEST_TMPDIR/nowhere" run bash "$SCRIPT" -p x
  [ "$status" -eq 2 ]
  [[ "$output" == *"opencode-setup.sh"* ]]
}
