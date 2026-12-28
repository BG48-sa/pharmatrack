#!/usr/bin/env bash
# Push the data commit a refresh job has just made (HEAD, one commit) onto main.
#
#   push-data-commit.sh labels     weekly label run
#   push-data-commit.sh daily      daily data run
#
# main can have moved since the checkout: the label run takes hours, and a queued
# daily run starts from the commit it was TRIGGERED at, which can be older than the
# labels the weekly run has pushed meanwhile. Both jobs write label files (the
# daily one only withdraws a wrong label or withholds a scrambled section), and
# smpc-index.json is one line, so git cannot merge it. The rule:
#   * label files: the label run's version wins, whichever job pushes last;
#   * every other file: the version of the commit being pushed wins;
#   * then withdraw / withhold run again on the result, and the index is made to
#     match the files (smpc/reconcile-index.py): neither side's work is lost.
# Fails after 3 attempts and leaves HEAD on the job's own commit, never on a
# half-merged tree.
set -uo pipefail

main() {
  local mode=$1 ours attempt
  local labels=(frontend/smpc-data frontend/uspi-data frontend/smpc-index.json frontend/uspi-index.json frontend/label-fingerprints.json)
  [ "$mode" = labels ] || [ "$mode" = daily ] || { echo "usage: $0 labels|daily"; return 2; }
  cd "$(git rev-parse --show-toplevel)" || return 1
  git diff --quiet && git diff --cached --quiet || { echo "::error::uncommitted changes — refusing to push"; git status --short | head; return 1; }
  ours=$(git rev-parse HEAD)
  for attempt in 1 2 3; do
    if replay "$mode" "$ours" && git push -q origin HEAD:main; then echo "pushed $(git rev-parse --short HEAD)"; return 0; fi
    git cherry-pick --abort 2>/dev/null; git reset -q --hard "$ours"
    echo "push attempt $attempt failed"
    [ "$attempt" = 3 ] || sleep "${PUSH_RETRY_SLEEP:-20}"
  done
  echo "::error::could not push the $mode commit after 3 attempts — nothing of this run is on main"
  return 1
}

# HEAD := origin/main + our commit. Nothing to do when main has not moved.
replay() {
  local mode=$1 ours=$2 f tmp
  git fetch -q origin main || return 1
  git merge-base --is-ancestor FETCH_HEAD "$ours" && return 0
  local theirs; theirs=$(git rev-parse FETCH_HEAD)
  echo "main has moved to $(git rev-parse --short "$theirs") — replaying the $mode commit onto it"
  tmp=$(mktemp -d)
  git show "$theirs:frontend/smpc-index.json" > "$tmp/main.json" 2>/dev/null || echo '{}' > "$tmp/main.json"
  git show "$ours:frontend/smpc-index.json" > "$tmp/ours.json" 2>/dev/null || echo '{}' > "$tmp/ours.json"
  git reset -q --hard "$theirs" || return 1
  git cherry-pick -n -X theirs "$ours" >/dev/null 2>&1        # conflicts are settled below
  # What git could not settle (one side deleted the file): our version.
  git diff --name-only --diff-filter=U -z | while IFS= read -r -d '' f; do
    if git cat-file -e "$ours:$f" 2>/dev/null; then git checkout -q "$ours" -- "$f"; else git rm -q -f --cached -- "$f"; rm -f -- "$f"; fi
  done
  [ -z "$(git ls-files -u)" ] || return 1
  # A data file merged line by line can be broken JSON: then our whole file.
  git diff --cached --name-only --diff-filter=AM -z -- 'frontend/*.json' | while IFS= read -r -d '' f; do
    python3 -c 'import json, sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$f" 2>/dev/null || git checkout -q "$ours" -- "$f"
  done
  if [ "$mode" = daily ]; then
    for f in "${labels[@]}"; do
      git cat-file -e "$theirs:$f" 2>/dev/null && { git restore --source="$theirs" --staged --worktree -- "$f" || return 1; }
    done
    set -- "$tmp/main.json" "$tmp/ours.json"
  else
    set -- "$tmp/ours.json" "$tmp/main.json"
  fi
  python3 frontend/scripts/smpc/withdraw-wrong-labels.py && python3 frontend/scripts/smpc/withhold-scrambled.py \
    && python3 frontend/scripts/smpc/reconcile-index.py "$1" "$2" || return 1
  for f in "${labels[@]}"; do [ ! -e "$f" ] || git add -A -- "$f" || return 1; done
  rm -rf "$tmp"
  git diff --cached --quiet && { echo "main already holds everything of this commit"; return 0; }
  git commit -q -C "$ours"
}

main "$@"; exit $?      # read completely before the reset replaces this very file
