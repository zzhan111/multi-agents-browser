#!/bin/bash
# Point every agent's ma-browser skill on this Linux machine at this checkout's
# skills/ma-browser, so there is one copy and it matches the installed commands.
#
# Usage: scripts/install/skill-links.sh [--dry-run] [TARGET...]
#   TARGET       skill paths to link (default: the omega agents below)
#   --dry-run    print what would change (lines starting with "would:"), change nothing
#   -h, --help   print this help
#
# Default targets:
#   ~/.pi/agent/skills/ma-browser
#   ~/.claude/skills/ma-browser
#   ~/Projects/pi-config-workbench/agent/skills/ma-browser   (only if that workbench exists)
# A target that is a real directory or file is moved to <target>.bak-<timestamp> first.
set -euo pipefail

die() { echo "skill-links: $*" >&2; exit 1; }

DRY=0
targets=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) targets+=("$1"); shift ;;
  esac
done

skill="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/skills/ma-browser"
[[ -f $skill/SKILL.md ]] || die "$skill/SKILL.md is missing"
if [ ${#targets[@]} -eq 0 ]; then
  targets=("$HOME/.pi/agent/skills/ma-browser" "$HOME/.claude/skills/ma-browser")
  [[ -d $HOME/Projects/pi-config-workbench/agent ]] && targets+=("$HOME/Projects/pi-config-workbench/agent/skills/ma-browser")
fi
stamp=$(date +%Y%m%d-%H%M%S)

for t in "${targets[@]}"; do
  if [[ -L $t && $(readlink "$t") == "$skill" ]]; then echo "  up to date: $t"; continue; fi
  if ((DRY)); then
    if [[ -L $t ]]; then echo "  would: relink $t -> $skill (was -> $(readlink "$t"))"
    elif [[ -e $t ]]; then echo "  would: move $t to $t.bak-$stamp, then link it -> $skill"
    else echo "  would: link $t -> $skill"; fi
    continue
  fi
  mkdir -p "$(dirname "$t")"
  if [[ -L $t ]]; then rm "$t"
  elif [[ -e $t ]]; then mv "$t" "$t.bak-$stamp"; echo "  moved: $t -> $t.bak-$stamp"; fi
  ln -s "$skill" "$t"
  echo "  linked: $t -> $skill"
done
