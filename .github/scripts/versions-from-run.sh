#!/usr/bin/env bash
# Only to recover from a published versions.json that lost its entries: takes versions.json and its signature from
# the Pages artifact of an earlier run of the publish workflow, in place of what Pages serves now. Nothing else
# changes: the signature is checked with keys/catalog-keys.json as for the file from Pages, so a file this repository's
# key did not sign is never used. Does nothing without a run id.
set -euo pipefail
run="${1:-}"
out="$2"
# Spaces around the id are dropped, and the link to the run (as copied from the browser) gives its id as well.
given="$run"
run="${run#"${run%%[![:space:]]*}"}"
run="${run%"${run##*[![:space:]]}"}"
[ -z "$run" ] && exit 0
if [[ "$run" =~ ^https://github\.com/([^/]+/[^/]+)/actions/runs/([0-9]{1,20})(/.*)?$ ]] && [ "${BASH_REMATCH[1]}" = "${GITHUB_REPOSITORY:-}" ]; then
  run="${BASH_REMATCH[2]}"
fi
# What was given goes on a line of its own, not in the error: the issues job opens one issue per error text. %q also
# shows a character that cannot be seen, and keeps the value on one line.
if ! [[ "$run" =~ ^[0-9]{1,20}$ ]]; then
  echo "versions_from_run was $(printf '%q' "$given"): give the number after /actions/runs/ of an earlier publish run, or its link."
  echo "::error::versions_from_run is not a run id"
  exit 1
fi
[ "$(gh run view "$run" --repo "$GITHUB_REPOSITORY" --json workflowName -q .workflowName)" = publish ] || { echo "::error::run $run is not a run of publish"; exit 1; }
dir=$(mktemp -d)
gh run download "$run" --repo "$GITHUB_REPOSITORY" -n github-pages -D "$dir"
tar -xf "$dir/artifact.tar" -C "$dir" ./versions.json ./versions.json.sig
cp "$dir/versions.json" "$out/previous.json"
cp "$dir/versions.json.sig" "$out/previous.json.sig"
# shellcheck disable=SC2016 # the backticks are JavaScript, not the shell's
echo "previous versions.json taken from run $run: $(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(`${j.versions.length} entries, generated ${j.generated_at}`)' "$out/previous.json")"
