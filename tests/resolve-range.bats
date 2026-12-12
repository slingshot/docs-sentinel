#!/usr/bin/env bats

SCRIPT="$BATS_TEST_DIRNAME/../engine/resolve-range.sh"

setup() {
  cd "$BATS_TEST_TMPDIR"
  rm -rf origin repo
  # A bare "origin" with main and a docs/sync branch that diverged 3 commits back.
  git init -q -b main repo && cd repo
  git config user.email t@e.st && git config user.name T
  for i in 1 2 3; do echo "v$i" > app.ts; git add -A; git commit -qm "c$i"; done
  FORK=$(git rev-parse HEAD)
  git branch docs/sync
  for i in 4 5 6; do echo "v$i" > app.ts; git add -A; git commit -qm "c$i"; done
  BEFORE_SHA=$(git rev-parse HEAD~1)
  HEAD_SHA=$(git rev-parse HEAD)
  git clone -q --bare . ../origin.git
  git remote add origin ../origin.git
  git fetch -q origin
  git branch -D -q docs/sync
  export FORK BEFORE_SHA HEAD_SHA
  export EVENT_NAME=push BASE_REF="" BEFORE="$BEFORE_SHA" SHA="$HEAD_SHA" SYNC_BRANCH=docs/sync
}

@test "pull_request -> origin/<base>...HEAD" {
  run env EVENT_NAME=pull_request BASE_REF=main SYNC_PR_OPEN=false bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$output" = "origin/main...HEAD" ]
}

@test "push, sync branch exists, sync PR open -> merge-base...SHA" {
  run env SYNC_PR_OPEN=true bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$output" = "${FORK}...${HEAD_SHA}" ]
}

@test "push, sync branch exists, sync PR NOT open -> BEFORE...SHA" {
  run env SYNC_PR_OPEN=false bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$output" = "${BEFORE_SHA}...${HEAD_SHA}" ]
}

@test "push, no sync branch, zero BEFORE -> HEAD~1...HEAD" {
  git push -q origin --delete docs/sync
  git update-ref -d refs/remotes/origin/docs/sync
  run env SYNC_PR_OPEN=false BEFORE=0000000000000000000000000000000000000000 bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$output" = "HEAD~1...HEAD" ]
}
