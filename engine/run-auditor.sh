#!/usr/bin/env bash
# Own the auditor call end to end: invoke, classify, extract, validate, reset, retry once.
#
# Two failure classes, deliberately kept apart:
#   hygiene   — the run COMPLETED but its prose is unusable. Edits are kept: the guardrail validated
#               them and the run is coherent.
#   execution — the run did NOT complete (crash, truncated stream, provider error). Edits are
#               DISCARDED: the guardrail proves paths and churn are legal, not that a half-finished
#               edit set makes sense.
#
# Env contract:
#   ENGINE_DIR    (required)  directory holding the sibling engine scripts
#   PROMPT_PATH   (required)  assembled prompt file
#   RANGE         (required)  diff range, forwarded to build-context.sh on retry
#   GITHUB_OUTPUT (required)  step-output file
#   AUDITOR_BIN   (optional)  default $ENGINE_DIR/opencode-auditor.sh — overridden in tests and the
#                             bench. Contract: `$AUDITOR_BIN -p <prompt>` edits the working tree and
#                             prints stream-json (assistant text events + one terminal result event).
#                             Which tools the auditor gets is the binary's business; the default
#                             gives it read/glob/grep/edit and write, and no shell (see
#                             opencode-setup.sh). OpenCode 2.6.4 has no `list` tool; `read` lists
#                             directories.
#   MAX_ATTEMPTS  (optional)  default 2
#   DIFF_EXCLUDE, RUNNER_TEMP, GITHUB_STEP_SUMMARY (optional)
#
# Emits step outputs: degraded (''|hygiene|execution), degraded_reason, summary_path.
set -euo pipefail

: "${ENGINE_DIR:?ENGINE_DIR not set}"
: "${PROMPT_PATH:?PROMPT_PATH not set}"
: "${RANGE:?RANGE not set}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT not set}"

AUDITOR_BIN="${AUDITOR_BIN:-$ENGINE_DIR/opencode-auditor.sh}"
MAX_ATTEMPTS="${MAX_ATTEMPTS:-2}"
TMP="${RUNNER_TEMP:-/tmp}"
SUMMARY_OUT="$TMP/auditor-summary.md"

BASE_SHA=$(git rev-parse HEAD)

reset_tree() {
  git reset -q --hard "$BASE_SHA"
  # -fd (not -x): drop attempt-created files including the untracked context file, but leave
  # gitignored build inputs alone.
  git clean -qfd
}

# ─── .git integrity ──────────────────────────────────────────────────────────────────────────────
# The auditor edits files, and git reads executable settings from .git: core.fsmonitor runs on the
# next `git diff`, filter drivers on `git add`, hooks on `git commit`. The auditor binary is meant to
# refuse .git (opencode-setup.sh denies it), but this check does not trust that: it fingerprints .git
# before each attempt and compares right after, BEFORE any git command runs on the result. On a
# mismatch .git is restored from a tar snapshot (no git involved) and the step fails without retry.
# Excluded: objects/ (content-addressed; a stray object is inert unless a ref, which IS checked,
# points at it), `opencode` (OpenCode's project-id file; 1.19.6 wrote it, 2.6.4 does not with
# snapshots off, kept as tolerance) and `index`, which read-only commands like `git status` rewrite;
# whatever it stages still has to pass guardrail.sh's diff against HEAD.
GIT_SNAP="$TMP/git-guard.tar"
if command -v sha256sum > /dev/null 2>&1; then HASH=(sha256sum); else HASH=(shasum -a 256); fi

git_manifest() {
  local f
  find .git \( -path .git/objects -o -path .git/opencode -o -path .git/index \) -prune -o \( -type f -o -type l \) -print \
    | LC_ALL=C sort | while IFS= read -r f; do
      if [ -L "$f" ]; then
        printf 'L %s -> %s\n' "$f" "$(readlink "$f")"
      else
        printf 'F %s %s\n' "$f" "$("${HASH[@]}" < "$f" | cut -d' ' -f1)"
      fi
    done
}

git_snapshot() {
  tar -cf "$GIT_SNAP" --exclude=.git/objects .git
  git_manifest > "$GIT_SNAP.manifest"
}

# Prints the changed paths and returns 1 when .git differs from the snapshot.
git_unchanged() {
  local now
  now=$(git_manifest)
  if [ "$now" = "$(cat "$GIT_SNAP.manifest")" ]; then return 0; fi
  diff <(cat "$GIT_SNAP.manifest") <(printf '%s\n' "$now") | grep '^[<>]' | awk '{print $3}' | sort -u | head -20
  return 1
}

git_restore() {
  if [ -d .git ] && [ ! -L .git ]; then
    find .git -mindepth 1 -maxdepth 1 ! -name objects -exec rm -rf {} +
  else
    rm -rf .git
  fi
  tar -xf "$GIT_SNAP"
}

# ─── Symlinks out of the tree ────────────────────────────────────────────────────────────────────
# The auditor's file tools check the path they are given, not where a symlink points. A committed
# `notes.md -> ../../docs-sentinel/engine/guardrail.sh` or `-> /proc/self/environ` would let it edit
# the engine or read the API key, and `-> .git/config` reaches git's executable settings. So before
# any model call, every symlink outside .git must resolve inside the tree and outside .git. A link
# that cannot be resolved (dangling, a loop) is refused too: `write` would create its target.
# Links that stay inside (e.g. CLAUDE.md -> AGENTS.md) are fine.
ROOT=$(pwd -P)

# File names are attacker-chosen and end up in `::error::` lines and $GITHUB_OUTPUT, both
# line-oriented: every control character (newline included) becomes a space.
one_line() { LC_ALL=C tr '\000-\037\177' ' '; }

resolve_link() {
  local p="$1" t d n=0
  while [ -L "$p" ]; do
    t=$(readlink "$p")
    case "$t" in /*) p="$t" ;; *) p="$(dirname "$p")/$t" ;; esac
    n=$((n + 1)); [ "$n" -le 40 ] || return 1
  done
  # Canonicalise: a directory as itself (its name may be `..`), anything else via its parent. `cd -P`
  # is load-bearing: bash's default logical cd collapses `link/..` textually, while the kernel
  # follows the link first, so `x -> a/b/c/../f` with `a/b/c -> ../..` would pass as a/b/f.
  if [ -d "$p" ]; then
    (cd -P "$p" 2> /dev/null && pwd -P) || return 1
    return 0
  fi
  [ -e "$p" ] || return 1
  d=$(cd -P "$(dirname "$p")" 2> /dev/null && pwd -P) || return 1
  printf '%s/%s' "$d" "$(basename "$p")"
}

escaping=()
# NUL-delimited throughout: a file name may contain a newline, and splitting on it would check (or
# delete) the wrong paths.
while IFS= read -r -d '' link; do
  if ! target=$(resolve_link "$link"); then
    escaping+=("$link (unresolvable)")
    continue
  fi
  case "$target/" in
    "$ROOT/.git/"*) escaping+=("$link -> .git") ;;
    "$ROOT/"*) ;;
    *) escaping+=("$link -> outside the repository") ;;
  esac
done < <(find . -path ./.git -prune -o -type l -print0)

# A nested `.git` (file or directory) makes git treat that subtree as another repository and run
# ITS config, e.g. core.fsmonitor, on the next `git diff`. The checkout never has one, so refuse it
# up front, and again after every attempt (below) before any git command runs.
nested_git() { find . -path ./.git -prune -o -name .git -print0; }
while IFS= read -r -d '' g; do escaping+=("$g (nested git repository)"); done < <(nested_git)

if [ "${#escaping[@]}" -gt 0 ]; then
  listing=$(printf '%s; ' "${escaping[@]}" | one_line | cut -c1-250)
  echo "::error::Refusing to run the auditor: symlink(s) leaving the repository or nested git repositories: ${listing}"
  {
    echo "degraded=execution"
    echo "degraded_reason=symlink(s) leaving the repository or nested git repositories: ${listing}"
    echo "summary_path=$SUMMARY_OUT"
  } >> "$GITHUB_OUTPUT"
  : > "$SUMMARY_OUT"
  exit 1
fi

# ─── Credentials in .git/config ──────────────────────────────────────────────────────────────────
# grep/glob can reach files under .git, where the PR checkout stores GITHUB_TOKEN as
# http.<url>.extraheader and where a repo may carry a credential helper or a remote URL with
# userinfo. Those must never be exposed to a model, so refuse to start before any attempt. Read
# the repository's local config WITH its includes: actions/checkout@v7 does not write the token into
# .git/config itself but an includeIf.gitdir:<repo>/.git.path pointing at a credentials file.
# Report categories, never values (a value/key can hold a token).
bad_creds=()
add_bad_cred() {
  local c="$1" b
  for b in ${bad_creds[@]+"${bad_creds[@]}"}; do [ "$b" = "$c" ] && return 0; done
  bad_creds+=("$c")
}
while IFS= read -r -d '' entry; do
  if [[ "$entry" == *$'\n'* ]]; then
    key=${entry%%$'\n'*}
    value=${entry#*$'\n'}
  else
    key=$entry
    value=""
  fi
  lk=$(printf '%s' "$key" | tr '[:upper:]' '[:lower:]')
  case "$lk" in
    http.*.extraheader) add_bad_cred "http.*.extraheader" ;;
    credential.*) add_bad_cred "credential.*" ;;
    remote.*.url | remote.*.pushurl)
      if [[ "$value" =~ ://[^/@[:space:]]+@ ]]; then add_bad_cred "remote URL with userinfo"; fi ;;
    url.*.insteadof | url.*.pushinsteadof)
      if [[ "$key $value" =~ ://[^/@[:space:]]+@ ]]; then add_bad_cred "url.* with userinfo"; fi ;;
  esac
done < <(git config --local --includes --list --null 2> /dev/null || true)
if [ "${#bad_creds[@]}" -gt 0 ]; then
  listing=$(printf '%s; ' "${bad_creds[@]}" | sed 's/; $//')
  echo "::error::Refusing to run the auditor: the repository's git config holds credentials (${listing}). Remove them (e.g. actions/checkout with persist-credentials: false) and rerun."
  {
    echo "degraded=execution"
    echo "degraded_reason=repository git config holds credentials: ${listing}"
    echo "summary_path=$SUMMARY_OUT"
  } >> "$GITHUB_OUTPUT"
  : > "$SUMMARY_OUT"
  exit 1
fi

degraded=""
degraded_reason=""
attempt=1
STREAMS=()

while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  STREAM="$TMP/auditor-stream-$attempt.jsonl"
  ERRLOG="$TMP/auditor-stderr-$attempt.log"
  class=""
  reason=""

  echo "--- Auditor attempt $attempt/$MAX_ATTEMPTS ---"
  git_snapshot
  set +e
  "$AUDITOR_BIN" -p "$(cat "$PROMPT_PATH")" > "$STREAM" 2> "$ERRLOG"
  rc=$?
  set -e
  STREAMS+=("$STREAM")

  # Nested repositories first (removed with rm, no git involved), then top-level .git tampering.
  tampered=$(nested_git | one_line)
  if [ -n "$tampered" ]; then
    while IFS= read -r -d '' g; do
      case "$g" in ./*) rm -rf -- "$g" ;; esac
    done < <(nested_git)
    tampered="nested git repository: $tampered"
  elif ! tampered=$(git_unchanged); then
    tampered=$(printf '%s' "$tampered" | one_line)
  else
    tampered=""
  fi

  if [ -n "$tampered" ]; then
    git_restore
    reset_tree
    echo "::error::The auditor modified git metadata (${tampered}). .git was restored and every edit discarded; not retrying."
    {
      echo "degraded=execution"
      echo "degraded_reason=auditor modified git metadata: $(printf '%s' "$tampered" | cut -c1-200)"
      echo "summary_path=$SUMMARY_OUT"
    } >> "$GITHUB_OUTPUT"
    : > "$SUMMARY_OUT"
    exit 1
  fi

  if [ "$rc" -ne 0 ]; then
    class="execution"; reason="auditor exited with status $rc"
  elif ! detail=$(STREAM_PATH="$STREAM" bash "$ENGINE_DIR/classify-run.sh"); then
    class="execution"; reason="$detail"
  elif ! summary=$(STREAM_PATH="$STREAM" bash "$ENGINE_DIR/extract-summary.sh" 2>&1); then
    class="hygiene"; reason="$summary"
  else
    printf '%s\n' "$summary" > "$SUMMARY_OUT"
    edited=$(git diff HEAD --name-only | grep -c '' || true)
    if ! detail=$(SUMMARY_PATH="$SUMMARY_OUT" EDITED_COUNT="$edited" \
                  RUNNER_TEMP="$TMP" bash "$ENGINE_DIR/validate-summary.sh"); then
      class="hygiene"; reason="$detail"
    fi
  fi

  if [ -z "$class" ]; then
    degraded=""; degraded_reason=""
    echo "Attempt $attempt succeeded."
    break
  fi

  echo "::warning::Auditor attempt $attempt failed ($class): $reason"
  degraded="$class"
  degraded_reason="$reason"

  if [ "$attempt" -lt "$MAX_ATTEMPTS" ]; then
    # Restore the EXACT starting state. `git checkout -- .` is not enough: the context file is
    # untracked, so attempt 2 would otherwise read input attempt 1 may have written.
    reset_tree
    RANGE="$RANGE" DIFF_EXCLUDE="${DIFF_EXCLUDE:-}" bash "$ENGINE_DIR/build-context.sh"
  fi

  attempt=$((attempt + 1))
done

# An incomplete run must never leave edits behind to be committed.
if [ "$degraded" = "execution" ]; then
  echo "Discarding all edits from the failed run."
  reset_tree
fi

if [ -n "$degraded" ]; then
  : > "$SUMMARY_OUT"
fi

# GITHUB_OUTPUT is line-oriented; a multi-line reason would corrupt it.
degraded_reason=$(printf '%s' "$degraded_reason" | one_line | cut -c1-300)

{
  echo "degraded=$degraded"
  echo "degraded_reason=$degraded_reason"
  echo "summary_path=$SUMMARY_OUT"
} >> "$GITHUB_OUTPUT"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### docs-sentinel"
    if [ -z "$degraded" ]; then
      echo "Audit completed."
    else
      echo "**Audit inconclusive** (\`$degraded\`): $degraded_reason"
    fi
    # Usage across every attempt, from the terminal result events (absent fields count as zero).
    # Informational only: a stream too broken to parse simply reports less.
    jq -Rr 'fromjson? | select(type == "object" and .type == "result")' "${STREAMS[@]}" 2>/dev/null \
      | jq -sr 'if length == 0 then empty else
          "Usage: \(length) attempt(s), \(map(.usage.input_tokens // 0) | add) input / \(map(.usage.output_tokens // 0) | add) output tokens, ~$\(map(.total_cost_usd // 0) | add * 10000 | round / 10000) (harness estimate)."
        end' || true
  } >> "$GITHUB_STEP_SUMMARY"
fi
