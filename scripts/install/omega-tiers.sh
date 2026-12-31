#!/bin/bash
# Batch 3, browser tiers on omega: retire the red tier (Work profile with CDP
# on 19825) and make ma-browser's own login browser (orange) the daemon's only
# default browser. Run in the deployment phase, after scripts/install-linux.sh
# has installed the daemon unit and the PATH entry points.
#
# Usage: scripts/install/omega-tiers.sh [--dry-run]
#   --dry-run    print what would change (lines starting with "would:"), change nothing
#   -h, --help   print this help
#
# What it changes (each file it rewrites is first copied to <file>.bak-<timestamp>,
# skill files to ~/.bb-browser/backups/omega-tiers-<timestamp>/, and keeps its permissions):
#   ~/.bb-browser/browser/orange             marker: the daemon launches and keeps only
#                                            the orange browser, on a random loopback port
#   ~/.local/bin/chromium-ma                 launcher: opens a tab in the orange browser;
#                                            no longer starts Work with --remote-debugging-port
#   ~/.local/share/applications/chromium-ma.desktop
#   ~/.config/hypr/browser_tiers.lua         gray/green/yellow/orange borders, red removed
#   ~/.config/environment.d/ma-browser.conf  the MA_BROWSER_NO_LAUNCH line is removed (it would
#                                            stop the daemon from starting the orange browser);
#                                            other lines stay, an emptied file is removed; then
#                                            `systemctl --user daemon-reload`, since the user
#                                            manager keeps the variable until it reads the files again
#   magpie library (through `magpie library mcp`, which also writes into the agents):
#     ma-browser       drops MA_BROWSER_NO_LAUNCH; agents and command stay as they are
#     ma-browser-win   local entry `~/.local/bin/ma-browser-mcp --remote win`, the agents of
#                      ma-browser (an existing one with another command is replaced)
#   magpie skill querying-jindian-erp        uses the orange browser instead of 19825, and
#                                            plain `ma-browser` instead of `mise exec node@26.7.0`
#
# It does not restart the Work Chromium, the daemon, magpie or Hyprland, and does
# not touch any browser profile. The steps it prints at the end do that.
#
# Environment: MA_BROWSER_SYSTEMCTL and MA_BROWSER_MAGPIE override the systemctl and
# magpie commands (tests).
set -euo pipefail

die() { echo "omega-tiers: $*" >&2; exit 1; }

DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
src="$here/omega-tiers"
stamp=$(date +%Y%m%d-%H%M%S)
home_dir=${BB_BROWSER_HOME:-$HOME/.bb-browser}
read -r -a systemctl_cmd <<<"${MA_BROWSER_SYSTEMCTL:-systemctl}"
read -r -a magpie_cmd <<<"${MA_BROWSER_MAGPIE:-magpie}"

say() { printf '%s\n' "$*"; }
# Report a change: "would: ..." in a dry run, the past tense otherwise.
did() { if ((DRY)); then say "  would: $1 $2"; else say "  $1: $2"; fi; }
run() { if ((DRY)); then :; else "$@"; fi; }
backup() { [[ -e $1 ]] && run cp -p "$1" "$1.bak-$stamp"; return 0; }

# Replace dst's content with src's, keeping dst's mode when it exists.
install_file() { # src dst mode-for-new-files
  if [[ -f $2 ]] && cmp -s "$1" "$2"; then say "  up to date: $2"; return; fi
  if [[ -f $2 ]]; then
    backup "$2"; run cp "$1" "$2"; did "update" "$2"
  else
    run install -D -m "$3" "$1" "$2"; did "install" "$2"
  fi
}

say "== orange marker"
if [[ -e $home_dir/browser/orange ]]; then say "  present: $home_dir/browser/orange"
else run mkdir -p "$home_dir/browser"; run touch "$home_dir/browser/orange"; did "create" "$home_dir/browser/orange"; fi
# The orange profile holds agent logins: private to the user.
if [[ -d $home_dir/browser/profile ]] && [[ $(stat -c %a "$home_dir/browser/profile") != 700 ]]; then
  run chmod 700 "$home_dir/browser/profile"; did "chmod 700" "$home_dir/browser/profile"
fi

say "== launcher, desktop entry, Hyprland borders"
install_file "$src/chromium-ma" "$HOME/.local/bin/chromium-ma" 755
install_file "$src/chromium-ma.desktop" "$HOME/.local/share/applications/chromium-ma.desktop" 644
install_file "$src/browser_tiers.lua" "$HOME/.config/hypr/browser_tiers.lua" 644

say "== environment.d"
envd="$HOME/.config/environment.d/ma-browser.conf"
envd_changed=0
if [[ -f $envd ]] && grep -q '^[[:space:]]*MA_BROWSER_NO_LAUNCH=' "$envd"; then
  envd_changed=1
  rest=$(grep -v '^[[:space:]]*MA_BROWSER_NO_LAUNCH=' "$envd" || true)
  backup "$envd"
  if grep -qv '^[[:space:]]*\(#.*\)\{0,1\}$' <<<"$rest"; then
    # Rewrite in place so the file keeps its mode and owner.
    run eval 'printf "%s\n" "$rest" > "$envd"'
    did "remove the MA_BROWSER_NO_LAUNCH line from" "$envd"
  else
    run rm "$envd"; did "remove" "$envd"
  fi
else say "  nothing to do"; fi
# The user manager took the variable from environment.d's generator; it reads the
# files again only on daemon-reload (unset-environment alone is undone by that).
if ((envd_changed)); then
  run "${systemctl_cmd[@]}" --user daemon-reload
  did "reload the systemd user manager" "(environment.d read again)"
fi
if "${systemctl_cmd[@]}" --user show-environment 2>/dev/null | grep -q '^MA_BROWSER_NO_LAUNCH='; then
  run "${systemctl_cmd[@]}" --user unset-environment MA_BROWSER_NO_LAUNCH
  did "unset in the systemd user manager" "MA_BROWSER_NO_LAUNCH"
fi

say "== magpie library"
if ! command -v "${magpie_cmd[0]}" >/dev/null 2>&1; then
  say "  magpie not found; skipped"
elif ! entry=$("${magpie_cmd[@]}" library mcp show ma-browser 2>/dev/null); then
  say "  no ma-browser entry; skipped"
else
  lib="${XDG_CONFIG_HOME:-$HOME/.config}/magpie/library.json"
  backed_up=0
  backup_lib() { ((backed_up)) && return 0; backed_up=1; [[ -f $lib ]] || return 0; backup "$lib"; ((DRY)) || say "  backup: $lib.bak-$stamp"; }
  field() { python3 -c 'import json,sys; e=json.load(sys.stdin); k=sys.argv[1]
v=e.get(k)
if k=="agents": print(",".join(v or []) or "none")
elif k=="args": [print(a) for a in (v or [])]  # nothing for no args, not one empty line
elif k=="noLaunch": print(1 if "MA_BROWSER_NO_LAUNCH" in (e.get("env") or {}) else 0)
else: print(v or "")' "$1" <<<"$entry"; }
  agents=$(field agents)
  wrapper="$HOME/.local/bin/ma-browser-mcp"
  if [[ $(field noLaunch) == 1 ]]; then
    backup_lib
    run "${magpie_cmd[@]}" library mcp set ma-browser env-=MA_BROWSER_NO_LAUNCH >/dev/null
    did "drop MA_BROWSER_NO_LAUNCH from" "ma-browser"
  else say "  ma-browser: up to date"; fi
  win=""
  if win=$("${magpie_cmd[@]}" library mcp show ma-browser-win 2>/dev/null) &&
     [[ $(entry=$win field command) != "$wrapper" || $(entry=$win field args | tr '\n' ' ') != "--remote win " ]]; then
    # An older run copied ma-browser's command (`node <path>`), which breaks with it.
    backup_lib
    run "${magpie_cmd[@]}" library mcp rm ma-browser-win >/dev/null
    did "remove" "ma-browser-win ($(entry=$win field command) $(entry=$win field args | tr '\n' ' '))"
    win=""
  fi
  if [[ -n $win ]]; then
    if [[ $(entry=$win field agents) == "$agents" ]]; then say "  ma-browser-win: up to date"
    else
      backup_lib
      run "${magpie_cmd[@]}" library mcp agents ma-browser-win "$agents" >/dev/null
      did "set the agents of ma-browser-win to" "$agents"
    fi
  else
    backup_lib
    run "${magpie_cmd[@]}" library mcp add ma-browser-win "$wrapper" "agents=$agents" --local -- --remote win >/dev/null
    did "add" "ma-browser-win ($wrapper --remote win; agents: $agents)"
  fi
fi

say "== magpie skill querying-jindian-erp"
erp="${XDG_CONFIG_HOME:-$HOME/.config}/magpie/library/skills/querying-jindian-erp"
skill_backup="$home_dir/backups/omega-tiers-$stamp/querying-jindian-erp"
if [[ ! -d $erp ]]; then say "  not found; skipped"
else
  for f in "$erp/SKILL.md" "$erp/scripts/fetch_erp_detail.sh"; do
    [[ -f $f ]] || continue
    if grep -q '19825\|mise exec node@26.7.0' "$f"; then
      # Back up outside the skill folder: magpie hands that folder to every agent.
      run mkdir -p "$skill_backup"
      run cp -p "$f" "$skill_backup/"
      # Write in place (open "w"), so the file keeps its mode.
      run python3 - "$f" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
for old, new in [
    ("1. Uses `mise exec node@26.7.0 -- ma-browser` (workaround for `node@26.13.0` shim incompatibility) with an isolated `BB_SESSION_ID`.",
     "1. Uses `ma-browser` with an isolated `BB_SESSION_ID`."),
    ("reusing the active `it.jd86.com` session in browser `19825`.",
     "reusing the active `it.jd86.com` session in ma's orange browser (the one `chromium-ma` opens)."),
    ("in `omega`'s Chromium (`19825`).",
     "in `omega`'s orange browser: `chromium-ma https://it.jd86.com/core`."),
    ('if command -v mise >/dev/null 2>&1; then\n  MB=(mise exec node@26.7.0 -- ma-browser)\nelse\n  MB=(ma-browser)\nfi\n',
     "MB=(ma-browser)\n"),
]:
    s = s.replace(old, new)
open(p, "w").write(s)
PY
      did "update" "$f"
      if ((!DRY)) && grep -q '19825\|mise exec node@26.7.0' "$f"; then
        grep -n '19825\|mise exec node@26.7.0' "$f" | sed 's/^/  left for review: /'
      fi
    else say "  up to date: $f"; fi
  done
fi

say "== next steps (in this order)"
# ma-guard: allow — prints advice to restart the daemon; the daemon starts the browser, it does not end it
say "  systemctl --user restart ma-browser-daemon   # the daemon starts the orange browser"
say "  ma-browser status                     # default browser managed, not 19825"
say "  magpie daemon restart                 # the router restarts ma-browser-mcp without MA_BROWSER_NO_LAUNCH"
say "  hyprctl reload config-only            # new borders (the old Work window keeps the default border until it restarts)"
say "  chromium-ma https://erp.lingxing.com  # log in to Lingxing and it.jd86.com/core there"
