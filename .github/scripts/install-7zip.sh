#!/usr/bin/env bash
# Installs 7-Zip from Ubuntu's own archive. A third-party apt source that the runner image brings along (such as
# packages.microsoft.com, which answered 403 for ubuntu/26.04) makes `apt-get update` end with exit code 100 even
# though Ubuntu's own lists were fetched; that source has nothing to do with 7-Zip, so its failure is only logged here.
# The line is plain text on purpose: a ::warning:: would open a "run warning" issue for a problem this repository cannot fix.
# If 7-Zip really cannot be installed, apt-get install or the check at the end still fails the step.
set -euo pipefail
if ! command -v 7zz >/dev/null && ! command -v 7z >/dev/null; then
  if ! sudo apt-get update -qq; then
    echo "apt-get update reported a failing source (see above); installing 7-Zip from the lists that did update."
  fi
  sudo apt-get install -y --no-install-recommends 7zip
fi
command -v 7zz || command -v 7z
