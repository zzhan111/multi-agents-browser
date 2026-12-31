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
# and refuses without one (batch 8 item 7): BrowserPool.hotSwapMainBrowser, reached by
# `ma-browser mode restart` and mode switches. Nothing else closes the managed browser.
closes="$(git grep -nE "['\"]Browser\.close['\"]" -- 'packages/*/src/*.ts' 'packages/*/src/**/*.ts' ':!**/__tests__/**' || true)"
guarded="$(awk '/private async hotSwapMainBrowser\(/ { f = 1 } f && /await this\.saveTabSnapshot\(/ { s = 1 }
  f && /"Browser\.close"/ { print (s ? "ok" : "unguarded"); exit }' packages/daemon/src/browser-pool.ts)"
scripted="$(git grep -niIE 'Browser\.close|browser-pid|pkill|killall|taskkill|(stop|kill|restart)[^#]*chrom|chrom[^#]*(stop|kill|restart)' -- \
  bin 'scripts/deploy-*' 'scripts/install*' 'scripts/windows-tray.ps1' 'scripts/windows-mode.ps1' 'scripts/windows-autostart.ps1' 'scripts/windows-deploy-cleanup.ps1' \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(#|//)' || true)"
if [ "$(printf '%s' "$closes" | grep -c .)" != 1 ] || [ "${closes%%:*}" != packages/daemon/src/browser-pool.ts ] || [ "$guarded" != ok ] || [ -n "$scripted" ]; then
  echo "check-repo: the managed browser must be restarted only by hotSwapMainBrowser, after saveTabSnapshot (ma-browser mode restart):"
  [ "$guarded" = ok ] || echo "  hotSwapMainBrowser sends Browser.close without saving a tab snapshot first"
  printf '%s\n' "$closes" | sed 's/^/  Browser.close: /'
  [ -z "$scripted" ] || printf '%s\n' "$scripted" | sed 's/^/  script stops the browser: /'
  fail=1
else
  echo "check-repo: the browser restarts only after a tab snapshot (hotSwapMainBrowser)"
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
