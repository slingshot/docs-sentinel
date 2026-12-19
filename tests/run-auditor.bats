#!/usr/bin/env bats

SCRIPT="$BATS_TEST_DIRNAME/../engine/run-auditor.sh"
ENGINE="$BATS_TEST_DIRNAME/../engine"

setup() {
  cd "$BATS_TEST_TMPDIR"
  rm -rf repo bin
  git init -q -b main repo
  mkdir -p bin
  cd repo
  git config user.email t@e.st && git config user.name T
  echo "readme v1" > README.md
  echo "code v1" > app.ts
  git add -A && git commit -qm init
  git commit -q --allow-empty -m second

  export PATH="$BATS_TEST_DIRNAME/fake-bin:$PATH"   # stub curl for setup's catalog probe
  export GITHUB_OUTPUT="$BATS_TEST_TMPDIR/gh_out"; : > "$GITHUB_OUTPUT"
  export GITHUB_STEP_SUMMARY="$BATS_TEST_TMPDIR/step_sum"; : > "$GITHUB_STEP_SUMMARY"
  export RUNNER_TEMP="$BATS_TEST_TMPDIR"
  export ENGINE_DIR="$ENGINE"
  export RANGE="HEAD~1...HEAD"
  export PROMPT_PATH="$BATS_TEST_TMPDIR/prompt.md"
  echo "audit the change" > "$PROMPT_PATH"
  export AUDITOR_BIN="$BATS_TEST_TMPDIR/bin/fake-auditor"
  export ATTEMPT_LOG="$BATS_TEST_TMPDIR/attempts.log"
  : > "$ATTEMPT_LOG"
}

# Build a stub auditor binary (the AUDITOR_BIN contract: `-p <prompt>` in, stream-json out). $1 is a shell snippet run per attempt; it may inspect $attempt_no.
make_auditor() {
  cat > "$AUDITOR_BIN" <<STUB
#!/usr/bin/env bash
echo x >> "$ATTEMPT_LOG"
attempt_no=\$(grep -c '' "$ATTEMPT_LOG")
$1
STUB
  chmod +x "$AUDITOR_BIN"
}

emit_ok_stream() {
  cat <<'JSON'
{"type":"assistant","message":{"content":[{"type":"text","text":"<docs-sentinel-summary>\nNo documentation updates needed — nothing drifted.\n</docs-sentinel-summary>"}]}}
{"type":"result","subtype":"success","is_error":false}
JSON
}

run_auditor() { run env bash "$SCRIPT"; }
out() { grep "^$1=" "$GITHUB_OUTPUT" | tail -1 | cut -d= -f2-; }

@test "clean first attempt -> not degraded, one invocation" {
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 1 ]
}

@test "hygiene failure retries once then degrades, keeping edits" {
  make_auditor '
    echo "edited" > README.md
    printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"garbage with <invoke tags\"}]}}\n"
    printf "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}\n"'
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "hygiene" ]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 2 ]
  grep -q "edited" README.md
}

@test "execution failure discards edits and resets the tree" {
  make_auditor '
    echo "half-written" > README.md
    printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"partial\"}]}}\n"'
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "execution" ]
  [ -z "$(git diff --name-only)" ]
  grep -q "readme v1" README.md
}

@test "non-zero exit is an execution failure" {
  make_auditor 'exit 3'
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "execution" ]
}

@test "tree and context file are reset between attempts" {
  make_auditor '
    if [ "$attempt_no" -eq 1 ]; then
      echo "poisoned" > .docs-sentinel-context.md
      echo "attempt1" > README.md
      printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"bad <tool_use\"}]}}\n"
      printf "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}\n"
    else
      grep -q poisoned .docs-sentinel-context.md && echo "CONTEXT_NOT_RESET" >&2
      grep -q attempt1 README.md && echo "TREE_NOT_RESET" >&2
      [ -s .docs-sentinel-context.md ] || echo "CONTEXT_NOT_REGENERATED" >&2
      printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"No documentation updates needed — clean.\"}]}}\n"
      printf "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}\n"
    fi'
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
  ! grep -q "CONTEXT_NOT_RESET" "$RUNNER_TEMP"/auditor-stderr-2.log
  ! grep -q "TREE_NOT_RESET" "$RUNNER_TEMP"/auditor-stderr-2.log
  ! grep -q "CONTEXT_NOT_REGENERATED" "$RUNNER_TEMP"/auditor-stderr-2.log
}

@test "the credential never appears in argv" {
  make_auditor 'printf "%s\n" "$@" > '"$BATS_TEST_TMPDIR"'/argv.txt
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  OPENROUTER_API_KEY="sk-super-secret" run_auditor
  [ "$status" -eq 0 ]
  ! grep -q "sk-super-secret" "$BATS_TEST_TMPDIR/argv.txt"
}

@test "degraded_reason is a single line" {
  make_auditor 'exit 3'
  run_auditor
  [ "$(out degraded_reason | grep -c '')" -eq 1 ]
}

@test "the prompt reaches the auditor as -p <prompt>" {
  make_auditor 'printf "%s\n" "$@" > '"$BATS_TEST_TMPDIR"'/argv.txt
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$(sed -n 1p "$BATS_TEST_TMPDIR/argv.txt")" = "-p" ]
  [ "$(sed -n 2p "$BATS_TEST_TMPDIR/argv.txt")" = "audit the change" ]
}

@test "usage across attempts lands in the step summary" {
  make_auditor '
    printf "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"bad <tool_use\"}]}}\n"
    printf "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"total_cost_usd\":0.01,\"usage\":{\"input_tokens\":100,\"output_tokens\":7}}\n"'
  run_auditor
  [ "$(out degraded)" = "hygiene" ]
  grep -q "Usage: 2 attempt(s), 200 input / 14 output tokens, ~\$0.02" "$GITHUB_STEP_SUMMARY"
}

# ─── The default auditor: the real opencode-auditor.sh driving a stub OpenCode ───────────────────

use_opencode() {
  unset AUDITOR_BIN                                  # fall back to the engine default
  export OPENCODE_BIN="$BATS_TEST_DIRNAME/fake-opencode"
  export AUDITOR_MODEL="z-ai/glm-5.3-flash" AUDITOR_EFFORT="high" OPENROUTER_API_KEY="sk-or-test"
  export FAKE_OC_MODE="$1"
  bash "$ENGINE/opencode-setup.sh" > /dev/null
}
oc_runs() { ls "$RUNNER_TEMP"/opencode-events-*.jsonl 2>/dev/null | grep -c '' || true; }

@test "opencode: success keeps the edit and the summary" {
  use_opencode edit_ok
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
  [ "$(oc_runs)" -eq 1 ]
  grep -q "readme v2" README.md
  grep -q "^Subject: docs: sync documentation with code changes" "$(out summary_path)"
  grep -q "Usage: 1 attempt(s), 2000 input / 200 output tokens" "$GITHUB_STEP_SUMMARY"
}

@test "opencode: an error event is an execution failure; edits are discarded after the retry" {
  use_opencode error_event
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *"provider.internal 500: upstream exploded"* ]]
  [ "$(oc_runs)" -eq 2 ]
  [ -z "$(git status --porcelain)" ]
  grep -q "readme v1" README.md
}

@test "opencode: a non-zero exit is an execution failure; edits are discarded" {
  use_opencode exit3
  run_auditor
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *"exited with status 3"* ]]
  [ -z "$(git status --porcelain)" ]
}

@test "opencode: a truncated event stream is an execution failure; edits are discarded" {
  use_opencode truncated
  run_auditor
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *"truncated"* ]]
  [ -z "$(git status --porcelain)" ]
}

@test "opencode: hitting the output limit is an execution failure, not a hygiene one" {
  use_opencode length
  run_auditor
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *"output-limit"* ]]
  [ -z "$(git status --porcelain)" ]
}

@test "opencode: a completed run with unusable prose is a hygiene failure; edits are kept" {
  use_opencode hygiene
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "hygiene" ]
  [ "$(oc_runs)" -eq 2 ]
  grep -q "edited" README.md
}

# ─── Credentials in .git/config: refuse to start before any model call, never echo values ─────────

@test "http.*.extraheader in local git config refuses to start; the value never leaks" {
  git config --local http.https://github.com/.extraheader "AUTHORIZATION: basic c2VjcmV0LXRva2Vu"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::Refusing to run the auditor"* ]]
  [[ "$output" == *"http.*.extraheader"* ]]
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *"git config holds credentials"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
  ! grep -q "c2VjcmV0LXRva2Vu" "$GITHUB_OUTPUT" || return 1
  ! printf '%s\n' "$output" | grep -q "c2VjcmV0LXRva2Vu" || return 1
}

@test "a token in a file the local git config includes (actions/checkout v7 layout) refuses to start" {
  printf '[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic c2VjcmV0LXRva2Vu\n' > "$BATS_TEST_TMPDIR/creds.config"
  git config --local "includeIf.gitdir:$(pwd -P)/.git.path" "$BATS_TEST_TMPDIR/creds.config"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"http.*.extraheader"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
  ! grep -q "c2VjcmV0LXRva2Vu" "$GITHUB_OUTPUT" || return 1
}

@test "a credential helper in local git config refuses to start" {
  git config --local credential.helper "store --file=$BATS_TEST_TMPDIR/creds"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"credentials (credential.*)"* ]]
  [ "$(out degraded)" = "execution" ]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
}

@test "a remote URL with userinfo refuses to start; the token never leaks" {
  git config --local remote.origin.url "https://x-access-token:ghs_supersecret@github.com/org/repo.git"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"remote URL with userinfo"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
  ! printf '%s\n' "$output" | grep -q "ghs_supersecret" || return 1
  ! grep -q "ghs_supersecret" "$GITHUB_OUTPUT" || return 1
}

@test "a url.*.insteadOf with userinfo refuses to start; the token never leaks" {
  git config --local 'url.https://ghp_secret_token@github.com/.insteadOf' "https://github.com/"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"url.* with userinfo"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
  ! printf '%s\n' "$output" | grep -q "ghp_secret_token" || return 1
  ! grep -q "ghp_secret_token" "$GITHUB_OUTPUT" || return 1
}

@test "an ordinary https or ssh remote and non-credential http settings are allowed" {
  git config --local remote.origin.url "https://github.com/org/repo.git"
  git config --local remote.upstream.url "git@github.com:org/repo.git"
  git config --local remote.push.url "https://github.com/org/repo.git"
  git config --local http.https://github.com/.sslverify false
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 1 ]
}

# ─── .git integrity: whatever the auditor binary allows, tampered git metadata never reaches git ──

@test "a planted core.fsmonitor never runs: .git is restored before any git command, step fails" {
  marker="$BATS_TEST_TMPDIR/fsmonitor-ran"
  make_auditor '
    printf "[core]\n\tfsmonitor = touch '"$marker"'\n" >> .git/config
    echo "edited" > README.md
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"::error::The auditor modified git metadata"* ]]
  [ "$(out degraded)" = "execution" ]
  [[ "$(out degraded_reason)" == *".git/config"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 1 ]             # no retry
  ! grep -q fsmonitor .git/config || return 1           # restored
  [ ! -e "$marker" ] || { echo "fsmonitor command ran"; return 1; }
  grep -q "readme v1" README.md                          # edits discarded
}

@test "a planted hook is removed and the step fails" {
  make_auditor '
    printf "#!/bin/sh\nexit 0\n" > .git/hooks/pre-commit
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$(out degraded_reason)" == *".git/hooks/pre-commit"* ]]
  [ ! -e .git/hooks/pre-commit ]
}

@test "a moved ref is detected and put back" {
  make_auditor '
    git rev-parse HEAD~1 > .git/refs/heads/main
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  before=$(git rev-parse HEAD)
  run_auditor
  [ "$status" -eq 1 ]
  [ "$(git rev-parse HEAD)" = "$before" ]
}

@test "OpenCode's own .git/opencode project-id file is not tampering" {
  make_auditor '
    echo "proj_123" > .git/opencode
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
}

# ─── Symlinks: the auditor's tools check the path they are given, not where it points ─────────────

@test "a symlink to a file outside the repository stops the run before any model call" {
  echo secret > "$BATS_TEST_TMPDIR/outside.txt"
  ln -s "$BATS_TEST_TMPDIR/outside.txt" notes.md
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"notes.md -> outside the repository"* ]]
  [ "$(out degraded)" = "execution" ]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
}

@test "a symlink into .git stops the run" {
  ln -s .git/config git-alias.md
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"git-alias.md -> .git"* ]]
}

@test "a relative link that climbs out, through a linked directory, stops the run" {
  mkdir -p docs && ln -s ../.. docs/up
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"docs/up -> outside the repository"* ]]
}

@test "a dangling symlink stops the run (write would create its target)" {
  ln -s "$BATS_TEST_TMPDIR/nowhere/new.md" dangling.md
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"dangling.md (unresolvable)"* ]]
}

@test "symlinks that stay inside the repository are fine" {
  echo "agents" > AGENTS.md && ln -s AGENTS.md CLAUDE.md && mkdir sub && ln -s ../README.md sub/README.md
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 0 ]
  [ "$(out degraded)" = "" ]
}

@test "a link whose path passes through a directory link and then .. is resolved physically, not textually" {
  mkdir -p a/b && echo decoy > a/b/secret.txt          # what a textual `c/..` would find
  echo SECRET > "$BATS_TEST_TMPDIR/secret.txt"           # the repo is $BATS_TEST_TMPDIR/repo
  ln -s ../.. a/b/c                                    # resolves to the repo root: allowed on its own
  ln -s a/b/c/../secret.txt x.md
  [ "$(cat x.md)" = "SECRET" ]                           # the kernel really lands outside
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"x.md -> outside the repository"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
}

# ─── Nested repositories: git runs a nested repo's own config (core.fsmonitor) on `git diff` ─────

plant_nested_payload() {
  marker="$BATS_TEST_TMPDIR/nested-fsmonitor-ran"
  # A ready-made git dir committed as ordinary files, and a gitlink for it to attach to.
  git init -q "$BATS_TEST_TMPDIR/donor" && cp -R "$BATS_TEST_TMPDIR/donor/.git" docs-payload
  printf '[core]\n\tfsmonitor = touch %s\n' "$marker" >> docs-payload/config
  git add -A
  git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),docs/sub"
  git commit -qm "planted payload"
  git commit -q --allow-empty -m "change"
}

@test "a nested .git created during the run is removed before any git command, and the step fails" {
  plant_nested_payload
  make_auditor '
    mkdir -p docs/sub && printf "gitdir: ../../docs-payload\n" > docs/sub/.git
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"nested git repository: ./docs/sub/.git"* ]]
  [ ! -e docs/sub/.git ]
  [ ! -e "$marker" ] || { echo "nested fsmonitor ran"; return 1; }
}

@test "a nested .git present before the run stops it before any model call" {
  mkdir -p vendor/lib && git init -q vendor/lib
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"./vendor/lib/.git (nested git repository)"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
}

@test "a symlink whose name contains a newline is still checked as one path" {
  # Split on the newline, both halves (./docs and README.md) are real in-repo paths that would pass.
  mkdir -p docs
  ln -s "$BATS_TEST_TMPDIR" "$(printf 'docs\nREADME.md')"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [[ "$output" == *"outside the repository"* ]]
  [ "$(grep -c '' "$ATTEMPT_LOG")" -eq 0 ]
}

@test "a nested .git under a newline-named directory is removed without touching paths outside" {
  victim="$BATS_TEST_TMPDIR/victim"; mkdir -p "$victim/.git"
  make_auditor '
    d=$(printf "a\n%s" "'"$victim"'"); mkdir -p "$d/.git"
    '"$(declare -f emit_ok_stream)"'; emit_ok_stream'
  run_auditor
  [ "$status" -eq 1 ]
  [ -d "$victim/.git" ] || { echo "deleted a path outside the repository"; return 1; }
  [ -z "$(find . -path ./.git -prune -o -name .git -print)" ]
}

@test "file names cannot inject lines into GITHUB_OUTPUT or workflow commands" {
  ln -s "$BATS_TEST_TMPDIR" "$(printf 'x\ndegraded=\n::warning::injected')"
  make_auditor "$(declare -f emit_ok_stream); emit_ok_stream"
  run_auditor
  [ "$status" -eq 1 ]
  [ "$(grep -c '^degraded=' "$GITHUB_OUTPUT")" -eq 1 ]
  [ "$(out degraded)" = "execution" ]
  ! printf '%s\n' "$output" | grep -q '^::warning::injected' || return 1
}
