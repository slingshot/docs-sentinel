#!/usr/bin/env bats

SCRIPT="$BATS_TEST_DIRNAME/../engine/opencode-setup.sh"

setup() {
  cd "$BATS_TEST_TMPDIR"
  export PATH="$BATS_TEST_DIRNAME/fake-bin:$PATH"   # stub curl for the catalog probe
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
policy() { jq -r --arg a "$1" --arg r "$2" '[.policies[] | select(.action == $a and .resource == $r) | .effect] | join(",")' "$CFG"; }

@test "writes a V2 config pinning the model and both background agents" {
  run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "openrouter/z-ai/glm-5.3-flash" ]
  [ "$(cfg .agents.title.model)" = "openrouter/z-ai/glm-5.3-flash" ]
  [ "$(cfg .agents.summary.model)" = "openrouter/z-ai/glm-5.3-flash" ]
  [ "$(cfg '."$schema"')" = "https://opencode.ai/config.json" ]
  [ "$(cfg .update)" = "disable" ]
  [ "$(cfg .share)" = "disabled" ]
  [ "$(cfg .snapshots)" = "false" ]
  [ "$(cfg .formatter)" = "false" ]
  [ "$(cfg .lsp)" = "false" ]
  # No V1 keys: V1 is migrated silently weaker (execute stays allowed, small_model pins only title).
  [ "$(cfg '[has("small_model"), has("enabled_providers"), has("permission"), has("tools"), has("autoupdate"), has("snapshot")] | any')" = "false" ]
}

@test "an empty model means DeepSeek V4.1 Flash 1214 from the pinned catalog on the chosen provider" {
  D="deepseek/deepseek-v4.1-flash-1214"
  AUDITOR_MODEL="" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "openrouter/$D" ]
  [ "$(cfg .agents.title.model)" = "openrouter/$D" ]
  [ "$(cfg .agents.summary.model)" = "openrouter/$D" ]
  [ "$(cfg '.providers.openrouter.models // {} | length')" -eq 0 ]
  [ "$(cfg '.providers.vercel // "none"')" = "none" ]
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "vercel/$D" ]
  [ "$(cfg .agents.title.model)" = "vercel/$D" ]
  [ "$(cfg '.providers.vercel.models // {} | length')" -eq 0 ]
}

@test "the default model accepts only the variants the pinned binary declares" {
  AUDITOR_MODEL="" AUDITOR_EFFORT="max" run_setup
  [ "$status" -eq 0 ]
  AUDITOR_MODEL="" AUDITOR_EFFORT="medium" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"Valid: high, low, max, none"* ]]
}

@test "no model definition is injected into the config (the pinned catalog is the source)" {
  run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg '.providers // "none"')" = "none" ]
}

@test "policies enable only the chosen provider and deny skills, external plugins and MCP" {
  run_setup
  [ "$status" -eq 0 ]
  [ "$(policy provider.use '*')" = "deny" ]
  [ "$(policy provider.use openrouter)" = "allow" ]
  [ "$(policy skill.use '*')" = "deny" ]
  [ "$(policy plugin.use '*')" = "deny" ]
  [ "$(policy mcp.use '*')" = "deny" ]
  plugin=$(cfg '.plugins[1]')
  [ "$(policy plugin.use "$plugin")" = "allow" ]
  [[ "$plugin" == */engine/git-guard ]]
  [ -f "$plugin/index.ts" ]
  [ "$(cfg '.plugins[0]')" = "-opencode.tools" ]
  [ "$(cfg '.plugins | length')" -eq 2 ]
}

@test "permissions are the V2 deny-all-first list, with .git denied for read and edit last" {
  run_setup
  [ "$status" -eq 0 ]
  expected='[{"action":"*","resource":"*","effect":"deny"},{"action":"read","resource":"*","effect":"allow"},{"action":"read","resource":".git","effect":"deny"},{"action":"read","resource":".git/*","effect":"deny"},{"action":"read","resource":"*/.git","effect":"deny"},{"action":"read","resource":"*/.git/*","effect":"deny"},{"action":"glob","resource":"*","effect":"allow"},{"action":"grep","resource":"*","effect":"allow"},{"action":"edit","resource":"*","effect":"allow"},{"action":"edit","resource":".git","effect":"deny"},{"action":"edit","resource":".git/*","effect":"deny"},{"action":"edit","resource":"*/.git","effect":"deny"},{"action":"edit","resource":"*/.git/*","effect":"deny"}]'
  [ "$(jq -c .permissions "$CFG")" = "$expected" ]
}

@test "the background service is disabled as a backstop and the config is read-only" {
  run_setup
  [ "$status" -eq 0 ]
  [ "$(jq -c . "$BATS_TEST_TMPDIR/opencode/config/opencode/service.json")" = '{"disabled":true}' ]
  [ ! -w "$CFG" ]
  run_setup
  [ "$status" -eq 0 ]
}

@test "vercel: the gateway is the only enabled provider and its catalog is the one checked" {
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="zai/glm-5.3-flash" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .model)" = "vercel/zai/glm-5.3-flash" ]
  [ "$(cfg .agents.title.model)" = "vercel/zai/glm-5.3-flash" ]
  [ "$(policy provider.use '*')" = "deny" ]
  [ "$(policy provider.use vercel)" = "allow" ]
  [ "$(policy provider.use openrouter)" = "" ]
  grep -qx "serve" "$FAKE_OC_LOG"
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

@test "the provider is used directly unless AUDITOR_BASE_URL overrides its endpoint" {
  AUDITOR_BASE_URL="http://127.0.0.1:4242/api/v1" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .providers.openrouter.settings.baseURL)" = "http://127.0.0.1:4242/api/v1" ]
  [ "$(cfg '.providers | keys | join(",")')" = "openrouter" ]
  AUDITOR_PROVIDER="vercel" AUDITOR_MODEL="" AUDITOR_BASE_URL="http://127.0.0.1:4242/v3/ai" run_setup
  [ "$status" -eq 0 ]
  [ "$(cfg .providers.vercel.settings.baseURL)" = "http://127.0.0.1:4242/v3/ai" ]
  [ "$(cfg '.providers | keys | join(",")')" = "vercel" ]
  AUDITOR_BASE_URL=$'http://x\n' run_setup
  [ "$status" -eq 1 ]
}

@test "the catalog probe runs isolated, against an unroutable endpoint, and never sees the real key" {
  OPENROUTER_API_KEY="sk-real-secret" AI_GATEWAY_API_KEY="gw-real-secret" AUDITOR_BASE_URL="http://127.0.0.1:4242/api/v1" run_setup
  [ "$status" -eq 0 ]
  ! grep -q "gw-real-secret" "$FAKE_OC_LOG" || return 1
  ! grep -q "sk-real-secret" "$FAKE_OC_LOG" || return 1
  grep -qx "OPENROUTER_API_KEY=catalog-lookup" "$FAKE_OC_LOG"
  grep -qx "OPENCODE_DISABLE_PROJECT_CONFIG=1" "$FAKE_OC_LOG"
  grep -qx "OPENCODE_CONFIG_PROJECT_DISABLE=1" "$FAKE_OC_LOG"
  grep -qx "OPENCODE_CONFIG=$CFG" "$FAKE_OC_LOG"
  grep -qx "HOME=$BATS_TEST_TMPDIR/opencode/home" "$FAKE_OC_LOG"
  grep -qx "TMPDIR=$BATS_TEST_TMPDIR/opencode/tmp" "$FAKE_OC_LOG"
  # The live config has the requested endpoint; the probe pointed at an unroutable one.
  [ "$(jq -r .providers.openrouter.settings.baseURL "$CFG")" = "http://127.0.0.1:4242/api/v1" ]
  [ "$(jq -r .providers.openrouter.settings.baseURL "$FAKE_OC_LOG.config")" = "http://127.0.0.1:9/unreachable" ]
}

@test "an effort the model does not declare fails loudly, listing the valid ones" {
  AUDITOR_EFFORT="xhigh" run_setup
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::"* ]]
  [[ "$output" == *"'xhigh' is not a variant"* ]]
  [[ "$output" == *"high, low, max"* ]]
}

@test "medium is rejected too (OpenCode would refuse it for this model)" {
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
  [[ "$output" == *"opencode v2.6.4"* ]]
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
