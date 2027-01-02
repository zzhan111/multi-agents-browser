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
#   - every line of a script or source file (.ts .mts .cts .js .mjs .cjs .ps1 .psm1 .cmd .bat .sh
#     .lua .py, bin/, everything under scripts/; tests aside) that ends a process (kill, pkill,
#     killall, taskkill, tskill, pskill, Stop-Process, spps, Remove-CimInstance, Remove-WmiObject,
#     .Kill(), Terminate, TerminateProcess, killTree, fuser -k, CloseMainWindow(), wmic ... delete)
#     or names Browser.close is registered, word for word, in scripts/kill-sites.txt with what it
#     ends. Only comments are skipped: code() drops every /* */ and <# #> block, the end of one
#     begun on an earlier line and the start of one left open, and a line is a comment only when
#     what is left is empty or starts with #, //, *, rem or ::. A line that prints text counts too,
#     since `echo x; kill y` or `Write-Output (Stop-Process ...)` end processes.
code_awk='
  function drop(s, op, cl,   a, b) {
    b = index(s, cl); a = index(s, op)
    if (b && (!a || b < a)) s = substr(s, b + length(cl))
    while ((a = index(s, op)) > 0) {
      b = index(substr(s, a + length(op)), cl)
      if (!b) return substr(s, 1, a - 1)
      s = substr(s, 1, a - 1) " " substr(s, a + length(op) + b - 1 + length(cl))
    }
    return s
  }
  function code(s) {
    s = tolower(drop(drop(s, "/*", "*/"), "<#", "#>"))
    return s ~ /^[[:space:]]*(#|\/\/|\*|rem([[:space:]]|$)|::|$)/ ? "" : s
  }'
closes="$(git grep -nE "['\"\`]Browser\.close['\"\`]" -- packages bin ':!**/__tests__/**' \
  | awk -F: -v lo="$(grep -n 'private async closeManagedBrowser(' packages/daemon/src/browser-pool.ts | cut -d: -f1)" \
      -v hi="$(awk '/private async closeManagedBrowser\(/ { f = 1 } f && /^  }$/ { print NR; exit }' packages/daemon/src/browser-pool.ts)" \
      "$code_awk"'
      { t = $0; sub(/^[^:]+:[0-9]+:/, "", t) }
      code(t) ~ /browser\.close/ && !($1 == "packages/daemon/src/browser-pool.ts" && $2 > lo && $2 < hi)' || true)"
kill_files="$(git ls-files -- '*.ts' '*.mts' '*.cts' '*.js' '*.mjs' '*.cjs' '*.ps1' '*.psm1' '*.cmd' '*.bat' '*.sh' '*.lua' '*.py' \
    'bin/*' 'scripts/**' ':!**/__tests__/**' ':!scripts/check-repo.sh' ':!scripts/kill-sites.txt')"
found="$(printf '%s\n' "$kill_files" | while IFS= read -r f; do [ -f "$f" ] && printf '%s\0' "$f"; done | xargs -0 -r awk "$code_awk"'
  {
    line = code($0)
    if (line ~ /fuser[^|;]*-k|(^|[^a-z0-9_-])spps([^a-z0-9_-]|$)|closemainwindow[[:space:]]*\(|wmic[^|;]*[[:space:]]delete|browser\.close|(^|[^a-z0-9_-])(pkill|killall|taskkill|tskill|pskill|kill|stop-process|remove-ciminstance|remove-wmiobject|terminate|terminateprocess|killtree)([^a-z0-9_-]|$)/) {
      t = $0; sub(/^[[:space:]]+/, "", t); sub(/[[:space:]]+$/, "", t); print FILENAME "\t" t
    }
  }' | sort -u || true)"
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
  echo "check-repo: Browser.close only in closeManagedBrowser; $(printf '%s\n' "$kill_files" | wc -l | tr -d ' ') files scanned, $(printf '%s\n' "$found" | sed '/^$/d' | wc -l | tr -d ' ') lines that end a process, all registered"
fi

# Every test entry point on Linux runs in its own namespaces (scripts/lib/own-namespaces.mjs): its
# first statement after the imports is `await useOwnNamespaces();`, which refuses to run outside them.
# An import ends at its module name (`from "x"` or `import "x"`), with or without a semicolon; the
# lines of a multi-line one may hold only names, so no statement hides among them.
unsandboxed="$(git ls-files -- 'scripts/e2e*.mjs' 'scripts/driveby-check.mjs' ':!scripts/e2e.d/**' | while IFS= read -r f; do
  awk -v f="$f" '
    function ends(s) { return s ~ /(^import|from)[[:space:]]*["\047][^"\047]*["\047][[:space:]]*;?[[:space:]]*$/ }
    imp {
      if (ends($0)) { imp = 0; next }
      if ($0 ~ /^[[:space:]]*(type[[:space:]]+)?[A-Za-z_$][A-Za-z0-9_$]*([[:space:]]+as[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]*)?[[:space:]]*,?[[:space:]]*$/) next
      print "  " f ": an import holds a line that is not a name: " $0; found = 1; exit
    }
    /^[[:space:]]*$/ || /^[[:space:]]*\/\// || /^#!/ { next }
    /^import[[:space:]]/ { if (!ends($0)) { if ($0 !~ /[{][^}]*$/) { print "  " f ": an import that does not end at its module name: " $0; found = 1; exit } imp = 1 } next }
    { if ($0 != "await useOwnNamespaces();") print "  " f ": the first statement is not await useOwnNamespaces(); but: " $0; found = 1; exit }
    END { if (!found) print "  " f ": no statement after the imports" }' "$f"
done)"
if [ -n "$unsandboxed" ]; then
  echo "check-repo: every scripts/e2e*.mjs and driveby-check.mjs starts with await useOwnNamespaces(); after its imports:"
  printf '%s\n' "$unsandboxed"
  fail=1
else
  echo "check-repo: $(git ls-files -- 'scripts/e2e*.mjs' 'scripts/driveby-check.mjs' ':!scripts/e2e.d/**' | wc -l | tr -d ' ') test entry points start in their own namespaces"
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
