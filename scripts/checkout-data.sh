#!/usr/bin/env bash
# Put the `data` branch (site + all saved races) in out/. Create it on the first run.
set -euo pipefail
URL="https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
if git ls-remote --exit-code --heads "$URL" data >/dev/null 2>&1; then
  git clone -q --depth 1 --branch data --single-branch "$URL" out
else
  mkdir -p out && cd out && git init -q -b data && git remote add origin "$URL"
fi
