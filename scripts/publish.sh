#!/usr/bin/env bash
# Copy the page into out/ and commit to the data branch (normal commits, history kept; only new files add size).
set -euo pipefail
cp index.html handicappers.js config.js out/
mkdir -p out/config && cp config/scan.json out/config/
touch out/.nojekyll
cd out
git config user.name "github-actions[bot]"
git config user.email "41898699+github-actions[bot]@users.noreply.github.com"
git add -A
if git diff --cached --quiet; then echo "Nothing changed."; exit 0; fi
git commit -q -m "$1 $(date -u +%Y-%m-%dT%H:%MZ)"
for i in 1 2 3; do
  if git push -q origin HEAD:data; then echo "Published."; exit 0; fi
  echo "Push failed, rebasing and retrying ($i)"; git pull -q --rebase origin data || true; sleep 5
done
exit 1
