#!/usr/bin/env bats
# One OpenCode version everywhere: the workflow default is the source of truth (CI's live job reads it
# from there), and the bench must measure the same build that ships.

ROOT="$BATS_TEST_DIRNAME/.."

workflow_pin() {
  sed -n "/^      opencode-version:/,/default:/s/^ *default: '\(.*\)'$/\1/p" "$ROOT/.github/workflows/audit.yml"
}

@test "audit.yml pins an exact OpenCode version" {
  [[ "$(workflow_pin)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

@test "the bench measures the OpenCode version the workflow ships" {
  [ "$(jq -r .opencode.version "$ROOT/bench/config/harnesses.json")" = "$(workflow_pin)" ]
}

@test "the bench's GLM 5.3 Flash effort for OpenCode matches the workflow default" {
  local d
  d=$(sed -n "/^      effort:/,/default:/s/^ *default: '\(.*\)'$/\1/p" "$ROOT/.github/workflows/audit.yml")
  [ "$(jq -r '.["glm-5.3-flash"].effort.opencode' "$ROOT/bench/config/models.json")" = "$d" ]
}
