#!/usr/bin/env bash
# Data-gap alert: one GitHub issue while a list is known to be incomplete.
#
# pipeline-alert.sh speaks up when a run FAILS. In November and December 2026
# the runs were green while the freshness report said "STALE, approvals missing"
# for days, and nobody read it. GAPS is the `gaps` output of source-freshness.py
# (lists that need a person, " ¦ " between them; empty = none).
# Comments only when the text changed, so four runs a day stay one message.
# Needs GH_TOKEN (issues: write), GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL.
set -euo pipefail
gaps="${GAPS:-}"
title="Data gap: a list in the app is incomplete"
label="pipeline-alert"
run_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
# Ages move every day ("oldest 8 d ago"); they are not news.
key=$(printf '%s' "$gaps" | sed -E 's/oldest [^:]* ago//g' | sha256sum | cut -c1-16)

gh label create "$label" --color B60205 --description "A scheduled data job keeps failing" 2>/dev/null || true
issue=$(gh issue list --state open --label "$label" --limit 50 --json number,title \
  --jq "map(select(.title == \"$title\")) | .[0].number // empty")

if [ -z "$gaps" ]; then
  if [ -n "$issue" ]; then
    gh issue comment "$issue" --body "✅ No known gap any more — ${run_url}"
    gh issue close "$issue" --reason completed
  fi
  echo "No data gap"; exit 0
fi

body=$(printf '%s\n' "$gaps" | sed 's/ ¦ /\n/g' | sed 's/^/- /')
body="${body}

The app keeps working and names these gaps itself. The FDA pages cannot be read by a script: compare them in a browser, update the snapshot and scripts/data/manual-checks.json.
Run: ${run_url}
<!-- gap:${key} -->"
if [ -z "$issue" ]; then
  gh issue create --label "$label" --title "$title" --body "$body"
elif ! gh issue view "$issue" --json body,comments --jq '[.body, .comments[].body] | last' | grep -q "gap:${key}"; then
  gh issue comment "$issue" --body "$body"
else
  echo "Gap unchanged — no new comment"
fi
