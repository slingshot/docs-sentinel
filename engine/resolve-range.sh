#!/usr/bin/env bash
# Resolve the git revision range the auditor should audit, and print it on stdout.
#
# Env contract:
#   EVENT_NAME    (required)  pull_request | push
#   BASE_REF      (PR only)   the PR's base branch
#   BEFORE, SHA   (push only) github.event.before / github.sha
#   SYNC_BRANCH   (push only) the rolling docs-sync branch
#   SYNC_PR_OPEN  (push only) true when an OPEN PR exists for SYNC_BRANCH
#
# On push, the range starts where the sync branch diverged so the one rolling PR accumulates every
# un-merged fix — but ONLY while that PR is open. A sync PR closed without merging leaves its branch
# behind; pinning to it would make every later push audit the whole span since it was abandoned
# (thousands of files, truncated to the first 200 KB of the diff).
set -euo pipefail

: "${EVENT_NAME:?EVENT_NAME not set}"

if [ "$EVENT_NAME" = "pull_request" ]; then
  echo "origin/${BASE_REF:?BASE_REF not set}...HEAD"
  exit 0
fi

: "${SHA:?SHA not set}"
MERGE_BASE=""
if [ "${SYNC_PR_OPEN:-false}" = "true" ] && [ -n "${SYNC_BRANCH:-}" ]; then
  git fetch --quiet origin "+refs/heads/${SYNC_BRANCH}:refs/remotes/origin/${SYNC_BRANCH}" 2>/dev/null || true
  if git rev-parse --verify --quiet "refs/remotes/origin/${SYNC_BRANCH}" >/dev/null; then
    MERGE_BASE=$(git merge-base "refs/remotes/origin/${SYNC_BRANCH}" "$SHA" 2>/dev/null || true)
  fi
fi

if [ -n "$MERGE_BASE" ]; then
  echo "${MERGE_BASE}...${SHA}"
elif [ -z "${BEFORE:-}" ] || [ "$BEFORE" = "0000000000000000000000000000000000000000" ]; then
  echo "HEAD~1...HEAD"
else
  echo "${BEFORE}...${SHA}"
fi
