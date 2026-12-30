#!/bin/bash
# Check where every agent's ma-browser skill on this Linux machine finally leads.
# magpie manages the links (batch 6, D1): each agent's skill links to magpie's
# library, which links to the read-only copy scripts/install-linux.sh writes. This
# script only reports; it never changes a link.
#
# Usage: scripts/install/skill-links.sh [--expect DIR] [TARGET...]
#   TARGET        skill paths to check (default: every ~/.*/skills/ma-browser,
#                 ~/.*/agent/skills/ma-browser, ~/.*/config/skills/ma-browser and
#                 ~/.config/*/skills/ma-browser that exists, magpie's library included)
#   --expect DIR  where they must lead (default: ~/.local/share/ma-browser/skills/ma-browser)
#   -h, --help    print this help
# Exit status: 0 when all lead to DIR, 1 when one does not (each is listed).
set -euo pipefail

die() { echo "skill-links: $*" >&2; exit 2; }

expect="$HOME/.local/share/ma-browser/skills/ma-browser"
targets=()
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) expect="${2:?--expect needs a directory}"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) targets+=("$1"); shift ;;
  esac
done

if [ ${#targets[@]} -eq 0 ]; then
  shopt -s nullglob
  for t in "$HOME"/.*/skills/ma-browser "$HOME"/.*/agent/skills/ma-browser "$HOME"/.*/config/skills/ma-browser "$HOME"/.config/*/skills/ma-browser "$HOME"/.config/magpie/library/skills/ma-browser; do
    [[ " ${targets[*]} " == *" $t "* ]] || targets+=("$t")
  done
fi
[ ${#targets[@]} -gt 0 ] || die "no ma-browser skill found under $HOME"
want="$(readlink -m "$expect")"  # -m: the copy may not exist yet

bad=0
for t in "${targets[@]}"; do
  final="$(readlink -f "$t" 2>/dev/null || true)"
  if [[ -n $final && $final == "$want" ]]; then echo "  ok: $t -> $final"
  else echo "  WRONG: $t -> ${final:-(missing)}"; bad=1; fi
done
if ((bad)); then echo "skill-links: not every skill leads to $want; run scripts/install-linux.sh (it points magpie there)" >&2; exit 1; fi
echo "skill-links: ${#targets[@]} skills lead to $want"
