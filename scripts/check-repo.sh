#!/usr/bin/env bash
# Repository rules CI enforces (batch 6 item 14):
#   - line endings: no file is stored with CRLF, and every checked-out file has the line
#     endings .gitattributes asks for (git status hides a stale CRLF file)
#   - commit messages after BASE carry no Co-authored-by or Amp-Thread-ID trailer
#
# Usage: scripts/check-repo.sh [BASE]   (without BASE only the line endings are checked)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
fail=0

eol="$(git ls-files --eol | awk -F'\t' '{
  split($1, f, / +/); want = ""
  if (match($1, /eol=(lf|crlf)/)) want = substr($1, RSTART + 4, RLENGTH - 4)
  if (f[1] == "i/crlf" || f[1] == "i/mixed" || (want != "" && f[2] != "w/" && f[2] != "w/" want)) print "  " $1 "\t" $2
}')"
if [ -n "$eol" ]; then
  echo "check-repo: line endings do not match .gitattributes (stored CRLF, or a stale checkout):"
  printf '%s\n' "$eol"
  fail=1
else
  echo "check-repo: line endings OK ($(git ls-files | wc -l | tr -d ' ') files)"
fi

base="${1:-}"
if [ -n "$base" ]; then
  # A new branch's push has no "before" commit; compare with main then.
  git rev-parse --verify -q "$base^{commit}" >/dev/null || base=origin/main
  bad="$(git log --format='%h %s%n%(trailers:key=Co-authored-by,key=Amp-Thread-ID)' "$base..HEAD" | awk '/^[0-9a-f]+ / { c = $0; next } NF { print "  " c "\n    " $0 }')"
  if [ -n "$bad" ]; then
    echo "check-repo: commits after $base carry trailers this repository does not take:"
    printf '%s\n' "$bad"
    fail=1
  else
    echo "check-repo: $(git rev-list --count "$base..HEAD") commits after $base, none with Co-authored-by or Amp-Thread-ID"
  fi
fi
exit "$fail"
