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

# Closing the managed browser has one place, closeManagedBrowser in browser-pool.ts, which checks
# the tab snapshot on disk first (batch 8). Two rules keep it the only one:
#   - a quoted `Browser.close` appears in packages/ and bin/ only inside that function;
#   - every line of a script or source file (.ts .mts .cts .tsx .js .mjs .cjs .jsx .ps1 .psm1 .cmd
#     .bat .sh .bash .zsh .lua .py, bin/, everything under scripts/; tests aside) that ends a process
#     (kill, pkill, killall, taskkill, tskill, pskill, Stop-Process, spps, Remove-CimInstance,
#     Remove-WmiObject, .Kill(), Terminate, TerminateProcess, killTree, fuser -k, CloseMainWindow(),
#     wmic ... delete) or names Browser.close, Browser.crash or chrome.windows.remove is registered,
#     word for word, in scripts/kill-sites.txt with what it ends.
# Only comments are skipped, each language's own (code_view): JavaScript and TypeScript through
# TypeScript's parser (scripts/lib/code-lines.mjs), so a /* in a string, a template or a regular
# expression starts no comment; PowerShell's <# #> blocks followed from line to line, so a #> outside
# one hides nothing; shell keeps /* (a glob) and */ as code. A line is then a comment only when what
# is left is empty or starts with the language's line comment (# in PowerShell, shell and Python,
# rem or :: in cmd). A line that prints text counts too, since `echo x; kill y` or
# `Write-Output (Stop-Process ...)` end processes.
# code_view FILE...: one "file \x1f line \x1f code in lower case \x1f the line as written" per line of code.
code_view() {
  local js=() other=() f
  for f in "$@"; do
    [ -f "$f" ] || continue
    case "$f" in *.ts|*.mts|*.cts|*.tsx|*.js|*.mjs|*.cjs|*.jsx) js+=("$f") ;; *) other+=("$f") ;; esac
  done
  # Not through xargs: a failed parser run must fail the check, not read as no code.
  [ ${#js[@]} -eq 0 ] || node scripts/lib/code-lines.mjs "${js[@]}"
  [ ${#other[@]} -eq 0 ] || awk '
    FNR == 1 { inblk = 0; ps = FILENAME ~ /\.(ps1|psm1)$/; cmd = FILENAME ~ /\.(cmd|bat)$/ }
    {
      s = $0; sub(/\r$/, "", s); line = s
      if (ps) {
        out = ""
        while (s != "") {
          if (inblk) { b = index(s, "#>"); if (!b) { s = ""; break } s = substr(s, b + 2); inblk = 0; continue }
          a = index(s, "<#"); if (!a) { out = out s; break }
          out = out substr(s, 1, a - 1) " "; s = substr(s, a + 2); inblk = 1
        }
        s = out
      }
      s = tolower(s)
      if (s ~ /^[[:space:]]*$/ || (cmd ? s ~ /^[[:space:]]*@?(rem([[:space:]]|$)|::)/ : s ~ /^[[:space:]]*#/)) next
      print FILENAME "\037" FNR "\037" s "\037" line
    }' "${other[@]}"
}
files_of() { git ls-files -- "$@" | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done; }
mapfile -t close_files < <(files_of packages bin ':!**/__tests__/**')
close_view="$(code_view "${close_files[@]}")"
closes="$(printf '%s\n' "$close_view" | awk -F'\037' \
      -v lo="$(grep -n 'private async closeManagedBrowser(' packages/daemon/src/browser-pool.ts | cut -d: -f1)" \
      -v hi="$(awk '/private async closeManagedBrowser\(/ { f = 1 } f && /^  }$/ { print NR; exit }' packages/daemon/src/browser-pool.ts)" '
      $3 ~ /["\047`]browser\.close["\047`]/ && !($1 == "packages/daemon/src/browser-pool.ts" && $2 > lo && $2 < hi) { print $1 ":" $2 ":" $4 }')"
mapfile -t kill_files < <(files_of '*.ts' '*.mts' '*.cts' '*.tsx' '*.js' '*.mjs' '*.cjs' '*.jsx' '*.ps1' '*.psm1' '*.cmd' '*.bat' '*.sh' '*.bash' '*.zsh' '*.lua' '*.py' \
    'bin/*' 'scripts/**' ':!**/__tests__/**' ':!scripts/check-repo.sh' ':!scripts/kill-sites.txt')
kill_view="$(code_view "${kill_files[@]}")"
found="$(printf '%s\n' "$kill_view" | awk -F'\037' '
  $3 ~ /fuser[^|;]*-k|(^|[^a-z0-9_-])spps([^a-z0-9_-]|$)|closemainwindow[[:space:]]*\(|wmic[^|;]*[[:space:]]delete|browser\.(close|crash)|chrome\.windows\.remove|(^|[^a-z0-9_-])(pkill|killall|taskkill|tskill|pskill|kill|stop-process|remove-ciminstance|remove-wmiobject|terminate|terminateprocess|killtree)([^a-z0-9_-]|$)/ {
    t = $4; sub(/^[[:space:]]+/, "", t); sub(/[[:space:]]+$/, "", t); print $1 "\t" t
  }' | sort -u)"
registered="$(grep -vE '^[[:space:]]*(#|$)' scripts/kill-sites.txt | cut -f1,2 | sort -u)"
kills="$(comm -23 <(printf '%s\n' "$found" | sed '/^$/d') <(printf '%s\n' "$registered"))"
stale="$(comm -13 <(printf '%s\n' "$found" | sed '/^$/d') <(printf '%s\n' "$registered"))"
if [ -n "$closes$kills$stale" ]; then
  echo "check-repo: the managed browser is closed only by closeManagedBrowser, and every line that ends a process is in scripts/kill-sites.txt:"
  [ -z "$closes" ] || printf '%s\n' "$closes" | sed 's/^/  Browser.close outside closeManagedBrowser: /'
  [ -z "$kills" ] || printf '%s\n' "$kills" | sed 's/^/  ends a process, not registered: /'
  [ -z "$stale" ] || printf '%s\n' "$stale" | sed 's/^/  registered, no longer in the file: /'
  fail=1
else
  echo "check-repo: Browser.close only in closeManagedBrowser; ${#kill_files[@]} files scanned, $(printf '%s\n' "$found" | sed '/^$/d' | wc -l | tr -d ' ') lines that end a process, all registered"
fi

# Every test entry point on Linux runs in its own namespaces: its first import is
# scripts/lib/own-namespaces.mjs, which on import runs the script again inside them, synchronously,
# before any other import or statement of the script runs. Only the shebang, blank lines and //
# comments may come before it, and the module must still call enter() at its top level.
entries="$(git ls-files -- 'scripts/e2e*.mjs' 'scripts/driveby-check.mjs' 'scripts/lib/unit-test.mjs' ':!scripts/e2e.d/**')"
unsandboxed="$(printf '%s\n' "$entries" | while IFS= read -r f; do
  case "$f" in scripts/lib/*) want='import "./own-namespaces.mjs";' ;; *) want='import "./lib/own-namespaces.mjs";' ;; esac
  awk -v f="$f" -v want="$want" '
    (FNR == 1 && /^#!/) || /^[[:space:]]*$/ || /^[[:space:]]*\/\// { next }
    { if ($0 != want) print "  " f ": the first import is not " want " but: " $0; found = 1; exit }
    END { if (!found) print "  " f ": no import of own-namespaces.mjs" }' "$f"
done)"
grep -qx 'enter();' scripts/lib/own-namespaces.mjs || unsandboxed+=$'\n  scripts/lib/own-namespaces.mjs: it no longer calls enter(); at its top level'
if [ -n "$unsandboxed" ]; then
  echo "check-repo: every scripts/e2e*.mjs, driveby-check.mjs and unit-test.mjs imports own-namespaces.mjs first:"
  printf '%s\n' "$unsandboxed" | sed '/^$/d'
  fail=1
else
  echo "check-repo: $(printf '%s\n' "$entries" | wc -l | tr -d ' ') test entry points import own-namespaces.mjs first"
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
