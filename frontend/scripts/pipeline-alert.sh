#!/usr/bin/env bash
# Pipeline alert: one GitHub issue per workflow while it keeps failing.
#
# The weekly label job failed every run from 16.11. to 4.12.2026 and nobody
# noticed — GitHub's own "run failed" mails are easy to miss. This opens an
# issue (label `pipeline-alert`; GitHub notifies the repo owner) once a
# workflow has failed THRESHOLD runs in a row, adds a comment for every
# further failure, and closes it with a note on the next successful run.
# Cancelled and skipped runs change nothing.
#
#   pipeline-alert.sh <result> <threshold>
#     result     success | failure | cancelled | skipped (the watched job's result)
#     threshold  consecutive failures, this run included, before the issue opens
# Needs GH_TOKEN (issues: write, actions: read), GITHUB_REPOSITORY, GITHUB_RUN_ID,
# GITHUB_WORKFLOW, GITHUB_WORKFLOW_REF, GITHUB_SERVER_URL.
set -euo pipefail
result="$1"; threshold="${2:-1}"
run_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
wf_file=$(basename "${GITHUB_WORKFLOW_REF%@*}")        # owner/repo/.github/workflows/x.yml@ref → x.yml
title="Pipeline alert: ${GITHUB_WORKFLOW} is failing"
label="pipeline-alert"
when=$(TZ=Europe/Rome date '+%-d.%-m.%Y %H:%M')

gh label create "$label" --color B60205 --description "A scheduled data job keeps failing" 2>/dev/null || true
issue=$(gh issue list --state open --label "$label" --limit 50 --json number,title \
  --jq "map(select(.title == \"$title\")) | .[0].number // empty")

case "$result" in
  success)
    if [ -n "$issue" ]; then
      gh issue comment "$issue" --body "✅ Back to normal: run of ${when} (Rome) succeeded — ${run_url}"
      gh issue close "$issue" --reason completed
      echo "Closed pipeline alert #$issue"
    fi
    exit 0 ;;
  failure) ;;
  *) echo "Run result '$result' — no alert change"; exit 0 ;;
esac

# Consecutive failures: this run plus the finished runs before it, newest
# first, until the first success (cancelled / skipped runs are passed over).
prev=$(gh run list --workflow "$wf_file" --limit 30 --json databaseId,status,conclusion \
  --jq "[.[] | select(.databaseId != ${GITHUB_RUN_ID} and .status == \"completed\" and .conclusion != \"cancelled\" and .conclusion != \"skipped\")]
        | (to_entries | map(select(.value.conclusion != \"failure\")) | .[0].key) // length")
streak=$(( prev + 1 ))
echo "Consecutive failures of ${wf_file}: ${streak} (threshold ${threshold})"

if [ -n "$issue" ]; then
  gh issue comment "$issue" --body "❌ Failed again: run of ${when} (Rome) — ${streak} failures in a row — ${run_url}"
elif [ "$streak" -ge "$threshold" ]; then
  gh issue create --label "$label" --title "$title" --body "$(cat <<EOF
**${GITHUB_WORKFLOW}** has failed **${streak} run(s) in a row**. Latest: ${when} (Rome) — ${run_url}

Open the run, read the red step and the run summary (drift report, freshness, validation). Data that was already published stays live; a failed run means something was not refreshed or a check did not pass.

This issue gets a comment for every further failure and closes itself on the next successful run.
EOF
)"
  echo "::warning::Opened pipeline alert — ${streak} failures in a row"
fi
