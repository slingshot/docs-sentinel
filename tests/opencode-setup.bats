#!/usr/bin/env bats

SCRIPT="$BATS_TEST_DIRNAME/../engine/opencode-setup.sh"

setup() {
  cd "$BATS_TEST_TMPDIR"
  export RUNNER_TEMP="$BATS_TEST_TMPDIR"
  export OPENCODE_BIN="$BATS_TEST_DIRNAME/fake-opencode"
  export FAKE_OC_LOG="$BATS_TEST_TMPDIR/oc.log"
  : > "$FAKE_OC_LOG"
  export AUDITOR_MODEL="z-ai/glm-5.3-flash"
  export AUDITOR_EFFORT="high"
  unset AUDITOR_PROVIDER AUDITOR_BASE_URL OPENROUTER_API_KEY AI_GATEWAY_API_KEY
  CFG="$BATS_TEST_TMPDIR/opencode/opencode.json"
}

run_setup() { run env bash "$SCRIPT"; }
cfg() { jq -r "$1" "$CFG"; }

@test "writes a V1 config pinning both model tiers" {
  run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "openrouter/z-ai/glm-5.3-flash" ]
  [ "$(cfg .small_model)" = "openrouter/z-ai/glm-5.3-flash" ]
  [ "$(cfg '."$schema"')" = "https://opencode.ai/config.json" ]
  [ "$(cfg '.enabled_providers | join(",")')" = "openrouter" ]
}

@test "an empty model means GLM 5.3 Flash on the chosen provider" {
  AUDITOR_MODEL="" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "openrouter/z-ai/glm-5.3-flash" ]
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "vercel/zai/glm-5.3-flash" ]
}

@test "vercel: the gateway is the only enabled provider and its catalog is the one checked" {
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="zai/glm-5.3-flash" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "vercel/zai/glm-5.3-flash" ]
  [ "$(cfg .small_model)" = "vercel/zai/glm-5.3-flash" ]
  [ "$(cfg '.enabled_providers | join(",")')" = "vercel" ]
  [ "$(cfg .permission.bash)" = "deny" ]
  grep -qx "models" "$FAKE_OC_LOG" && grep -qx "vercel" "$FAKE_OC_LOG"
  grep -qx "AI_GATEWAY_API_KEY=catalog-lookup" "$FAKE_OC_LOG"
  # OpenRouter's slug is not a gateway model: validated against the gateway's catalog, not OpenRouter's.
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="z-ai/glm-5.3-flash" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"catalog for provider 'vercel'"* ]]
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="zai/glm-5.3-flash" AUDITOR_EFFORT="medium" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"high, low, max"* ]]
}

@test "an unknown provider fails before anything is written" {
  AUDITOR_PROVIDER="anthropic" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::provider must be 'openrouter' or 'vercel'"* ]]
  [ ! -e "$CFG" ]
  AUDITOR_PROVIDER="vercel/../x" run_setup
  [ "$status" -eq 1 ]
}

@test "no shell, web, subagents, skills or other directories: every one is denied" {
  run_setup
  [ "$status" -eq 0 ]
  for p in bash webfetch websearch task skill todowrite question lsp external_directory doom_loop; do
    [ "$(cfg ".permission.$p")" = "deny" ] || { echo "permission.$p is $(cfg ".permission.$p")"; return 1; }
  done
  for p in glob grep list; do
    [ "$(cfg ".permission.$p")" = "allow" ] || { echo "permission.$p is not allow"; return 1; }
  done
}

@test "the tools that act beyond editing are switched off" {
  run_setup
  for t in bash webfetch websearch task todowrite skill question; do
    [ "$(cfg ".tools.$t")" = "false" ] || { echo "tools.$t is $(cfg ".tools.$t")"; return 1; }
  done
  # Nothing the permission map allows may be left switched off by accident.
  [ "$(cfg '.tools.edit // "unset"')" = "unset" ]
}

@test "no permission is ever 'allow' beyond the five file tools" {
  run_setup
  [ "$(cfg '[.permission | to_entries[] | select(.value != "deny") | .key] | sort | join(",")')" = "edit,glob,grep,list,read" ]
}

@test "read and edit (which also governs write) are denied under any .git, last rule winning" {
  run_setup
  for p in read edit; do
    [ "$(cfg ".permission.$p | keys_unsorted | join(\" \")")" = '* .git .git/* */.git */.git/*' ]
    [ "$(cfg ".permission.$p[\"*\"]")" = "allow" ]
    [ "$(cfg "[.permission.$p | to_entries[] | select(.key != \"*\") | .value] | unique | join(\",\")")" = "deny" ]
  done
}

@test "repo-controlled programs stay off: formatter, lsp; autoupdate and sharing disabled" {
  run_setup
  [ "$(cfg .formatter)" = "false" ]
  [ "$(cfg .lsp)" = "false" ]
  [ "$(cfg .autoupdate)" = "false" ]
  [ "$(cfg .share)" = "disabled" ]
  [ "$(cfg '.plugin // "none"')" = "none" ]
  [ "$(cfg '.mcp // "none"')" = "none" ]
  [ "$(cfg '.instructions // "none"')" = "none" ]
}

@test "the provider is used directly unless AUDITOR_BASE_URL overrides its endpoint" {
  run_setup
  [ "$(cfg '.provider // "none"')" = "none" ]
  AUDITOR_BASE_URL="http://127.0.0.1:9/api/v1" run_setup
  [ "$(cfg .provider.openrouter.options.baseURL)" = "http://127.0.0.1:9/api/v1" ]
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="" AUDITOR_BASE_URL="http://127.0.0.1:9/v3/ai" run_setup
  [ "$(cfg .provider.vercel.options.baseURL)" = "http://127.0.0.1:9/v3/ai" ]
  [ "$(cfg '.provider | keys | join(",")')" = "vercel" ]
  AUDITOR_BASE_URL=$'http://x\n' run_setup
  [ "$status" -eq 1 ]
}

@test "the catalog lookup runs isolated from the repo and never sees the real key" {
  OPENROUTER_API_KEY="sk-real-secret" AI_GATEWAY_API_KEY="gw-real-secret" run_setup
  [ "$status" -eq 0 ]
  ! grep -q "gw-real-secret" "$FAKE_OC_LOG" || return 1
  grep -q "^OPENCODE_DISABLE_PROJECT_CONFIG=1$" "$FAKE_OC_LOG"
  grep -q "^OPENCODE_CONFIG=$CFG$" "$FAKE_OC_LOG"
  ! grep -q "sk-real-secret" "$FAKE_OC_LOG"
}

@test "an effort the model does not declare fails loudly, listing the valid ones" {
  AUDITOR_EFFORT="xhigh" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::"* ]]
  [[ "$output" == *"'xhigh' is not a variant"* ]]
  [[ "$output" == *"high, low, max"* ]]
}

@test "medium is rejected too (OpenCode drops it silently for this model)" {
  AUDITOR_EFFORT="medium" run_setup
  [ "$status" -eq 1 ]
}

@test "empty effort means the model default and is accepted" {
  AUDITOR_EFFORT="" run_setup
  [ "$status" -eq 0 ]
}

@test "a model without variants rejects any effort" {
  AUDITOR_MODEL="acme/plain" AUDITOR_EFFORT="high" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"declares no effort variants"* ]]
  AUDITOR_MODEL="acme/plain" AUDITOR_EFFORT="" run_setup
  [ "$status" -eq 0 ]
}

@test "a slug that is a prefix of a catalog entry is not mistaken for it" {
  AUDITOR_MODEL="z-ai/glm-5.3" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"not in the pinned OpenCode"* ]]
}

@test "a model outside the pinned catalog fails loudly" {
  AUDITOR_MODEL="z-ai/does-not-exist" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::"* ]]
  [[ "$output" == *"not in the pinned OpenCode"* ]]
}

@test "a model without a provider prefix is rejected before anything runs" {
  AUDITOR_MODEL="glm-5.3-flash" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"openrouter model slug like"* ]]
}

@test "values that could break out of argv, JSON or GITHUB_ENV are rejected" {
  AUDITOR_MODEL=$'z-ai/glm-5.3-flash\nEVIL=1' run_setup
  [ "$status" -eq 1 ]
  AUDITOR_EFFORT=$'high\nEVIL=1' run_setup
  [ "$status" -eq 1 ]
  AUDITOR_MODEL='z-ai/"x"' run_setup
  [ "$status" -eq 1 ]
}

@test "the written config is read-only, and setup can run again over it" {
  run_setup
  [ ! -w "$CFG" ]
  run_setup
  [ "$status" -eq 0 ]
}
