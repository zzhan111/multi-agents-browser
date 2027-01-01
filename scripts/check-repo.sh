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

# Restarting the user's browser goes through one path, which saves a tab snapshot first
# and refuses without one (batch 8 item 7). The real check is the behavior test
# scripts/e2e-b8-restart-behavior.mjs; this grep only catches the obvious mistakes early:
# a second Browser.close sender, or a script that ends a browser: a kill verb and a browser
# name in either order, on one line or up to four lines apart (a command split over lines), or
# a verb that ends whatever it finds with no name at all (fuser -k, spps, CloseMainWindow(),
# wmic ... delete). Comment lines and lines that only print text (echo, Write-Output, ...) do
# not count.
closes="$(git grep -nE "['\"\`]Browser\.close['\"\`]" -- packages bin ':!**/__tests__/**' ':!packages/daemon/src/browser-pool.ts' \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' || true)"
kill_files="$(git ls-files -- '*.ps1' '*.psm1' '*.cmd' '*.bat' '*.sh' 'bin/*' 'scripts/deploy-*' 'scripts/install*' \
  ':!scripts/windows-tray-e2e.ps1' ':!scripts/lib/with-xvfb.sh' ':!scripts/check-repo.sh' | sort -u)"
kills="$(printf '%s\n' "$kill_files" | while IFS= read -r f; do [ -f "$f" ] && printf '%s\0' "$f"; done | xargs -0 -r awk '
  function flush(   i, j, lo, hi) {
    for (i = 1; i <= n; i++) if (k[i]) {
      if (k[i] == 2) { print "  " file ":" ln[i] ": " txt[i]; continue }
      lo = i > 4 ? i - 4 : 1; hi = i + 4 < n ? i + 4 : n
      for (j = lo; j <= hi; j++) if (b[j]) { print "  " file ":" ln[i] ": " txt[i]; break }
    }
    n = 0
  }
  FNR == 1 { if (NR > 1) flush(); file = FILENAME }
  {
    line = tolower($0)
    if (line ~ /^[[:space:]]*(#|\/\/|rem[[:space:]]|::|<#)/) next
    if (line ~ /^[[:space:]]*(echo|printf|write-(output|host|warning|error|verbose|information)|throw)([[:space:]]|$)/) next
    n++; ln[n] = FNR; txt[n] = $0
    k[n] = line ~ /fuser[^|;]*-k|(^|[^a-z0-9_-])spps([^a-z0-9_-]|$)|closemainwindow[[:space:]]*\(|wmic[^|;]*[[:space:]]delete/ ? 2 : \
      line ~ /(^|[^a-z0-9_-])(pkill|killall|taskkill|kill|stop-process|terminate|terminateprocess)([^a-z0-9_-]|$)/
    b[n] = line ~ /chrom|msedge|brave|browser/
  }
  END { flush() }' || true)"
if [ -n "$closes$kills" ]; then
  echo "check-repo: only hotSwapMainBrowser (after saveTabSnapshot) may end the managed browser:"
  [ -z "$closes" ] || printf '%s\n' "$closes" | sed 's/^/  Browser.close: /'
  [ -z "$kills" ] || printf '%s\n' "$kills" | sed 's/^/  script ends a browser:/'
  fail=1
else
  echo "check-repo: no Browser.close outside browser-pool.ts, no script ends a browser"
fi

# Reopening the user's tabs with a plain `open` put them all into the folder's group
# (v0.14.6 deploy). SKILL.md must keep the rule: restore or --no-group, nothing else.
if ! grep -q '重开用户自己的标签时，只能用 `tab restore <快照文件>`，或者 `open --no-group`' skills/ma-browser/SKILL.md; then
  echo "check-repo: SKILL.md must say the user's tabs are reopened only with tab restore or open --no-group"
  fail=1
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
