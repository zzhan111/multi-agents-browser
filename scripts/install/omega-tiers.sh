#!/bin/bash
# Batch 3, browser tiers on omega: retire the red tier (Work profile with CDP
# on 19825) and make ma-browser's own login browser (orange) the daemon's only
# default browser. Run in the deployment phase, after the daemon unit and the
# PATH entry point from thread one are installed.
#
#   scripts/install/omega-tiers.sh [--dry-run]
#
# What it changes (each original is kept as <file>.bak-<timestamp>):
#   ~/.bb-browser/browser/orange           marker: the daemon launches and keeps only
#                                           the orange browser, on a random loopback port
#   ~/.local/bin/chromium-ma               launcher: opens a tab in the orange browser;
#                                           no longer starts Work with --remote-debugging-port
#   ~/.local/share/applications/chromium-ma.desktop
#   ~/.config/hypr/browser_tiers.lua       gray/green/yellow/orange borders, red removed
#   ~/.config/environment.d/ma-browser.conf  removed (MA_BROWSER_NO_LAUNCH=1 would stop
#                                           the daemon from starting the orange browser)
#   ~/.config/magpie/library.json          the ma-browser MCP entry drops MA_BROWSER_NO_LAUNCH;
#                                           agents and command are left as they are
#
# It does not restart the Work Chromium, the daemon or Hyprland, and does not
# touch any profile. The user restarts Work Chromium themselves (see the report).
set -euo pipefail

DRY=0
[[ ${1:-} == --dry-run ]] && DRY=1
here=$(cd "$(dirname "$0")" && pwd)
src="$here/omega-tiers"
stamp=$(date +%Y%m%d-%H%M%S)
home_dir=${BB_BROWSER_HOME:-$HOME/.bb-browser}

say() { printf '%s\n' "$*"; }
run() { if ((DRY)); then say "  would: $*"; else "$@"; fi; }

backup() { [[ -e $1 ]] && run cp -p "$1" "$1.bak-$stamp"; return 0; }

install_file() { # src dst mode
  if [[ -f $2 ]] && cmp -s "$1" "$2"; then say "  up to date: $2"; return; fi
  backup "$2"
  run install -D -m "$3" "$1" "$2"
  say "  installed: $2"
}

say "== orange marker"
if [[ -e $home_dir/browser/orange ]]; then say "  present: $home_dir/browser/orange"
else run mkdir -p "$home_dir/browser"; run touch "$home_dir/browser/orange"; say "  created: $home_dir/browser/orange"; fi
# The orange profile holds agent logins: private to the user.
[[ -d $home_dir/browser/profile ]] && run chmod 700 "$home_dir/browser/profile"

say "== launcher, desktop entry, Hyprland borders"
install_file "$src/chromium-ma" "$HOME/.local/bin/chromium-ma" 755
install_file "$src/chromium-ma.desktop" "$HOME/.local/share/applications/chromium-ma.desktop" 644
install_file "$src/browser_tiers.lua" "$HOME/.config/hypr/browser_tiers.lua" 644

say "== environment.d"
envd="$HOME/.config/environment.d/ma-browser.conf"
if [[ -f $envd ]] && grep -q '^MA_BROWSER_NO_LAUNCH=' "$envd"; then
  backup "$envd"; run rm "$envd"; say "  removed: $envd (MA_BROWSER_NO_LAUNCH)"
else say "  nothing to do"; fi
# environment.d is read at login: also drop it from the running user manager.
if systemctl --user show-environment 2>/dev/null | grep -q '^MA_BROWSER_NO_LAUNCH='; then
  run systemctl --user unset-environment MA_BROWSER_NO_LAUNCH
  say "  unset in the systemd user manager: MA_BROWSER_NO_LAUNCH"
fi

say "== magpie library: ma-browser entry"
lib="$HOME/.config/magpie/library.json"
if [[ -f $lib ]]; then
  # Only the ma-browser entry's env changes; the file keeps its 2-space layout.
  if python3 - "$lib" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
e = next((m for m in d.get("mcp", []) if m.get("name") == "ma-browser"), None)
sys.exit(0 if e and "MA_BROWSER_NO_LAUNCH" in (e.get("env") or {}) else 1)
PY
  then
    backup "$lib"
    if ((DRY)); then say "  would drop MA_BROWSER_NO_LAUNCH from the ma-browser entry"
    else
      python3 - "$lib" <<'PY'
import json, os, sys
p = sys.argv[1]
d = json.load(open(p))
for m in d.get("mcp", []):
    if m.get("name") == "ma-browser":
        m.get("env", {}).pop("MA_BROWSER_NO_LAUNCH", None)
tmp = p + ".tmp"
with open(tmp, "w") as f:
    f.write(json.dumps(d, indent=2, ensure_ascii=False) + "\n")
os.replace(tmp, p)
PY
      say "  updated: $lib"
    fi
  else say "  nothing to do"; fi
else say "  not found: $lib"; fi

say "== next steps"
say "  hyprctl reload config-only            # new borders"
say "  systemctl --user restart ma-browser-daemon   # daemon starts the orange browser"
say "  ma-browser status                     # default browser managed, not 19825"
say "  chromium-ma https://erp.lingxing.com  # log in to Lingxing, DingTalk docs, Slack there"
