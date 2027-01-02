#!/usr/bin/env bash
# Update this Linux deployment to origin's branch and run it:
#   1. stop, listing the files, when the checkout has local changes (an agent that
#      edited its skill in place, say): a deployment only ever runs a commit as it is
#   2. git pull --ff-only, pnpm install --frozen-lockfile, pnpm build
#   3. scripts/install-linux.sh --no-systemd with the node it installed before: new
#      wrappers, the read-only skill copy and magpie's library; the unit and its
#      --env options stay as they are (rerun install-linux.sh yourself to change those)
#   4. restart the daemon: the systemd unit when there is one, else `ma-browser daemon shutdown`
#
# Usage: scripts/deploy-linux.sh [--prefix DIR]
#   --prefix DIR   install prefix used by install-linux.sh (default: ~/.local)
#
# Environment: MA_BROWSER_SYSTEMCTL overrides the systemctl command (tests).
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
prefix="$HOME/.local"
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) prefix="${2:?--prefix needs a directory}"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) echo "deploy-linux: unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

# One function, parsed whole before it runs: `git pull` may replace this very file.
main() {
  dirty="$(git -C "$repo" status --porcelain --untracked-files=all)"
  if [ -n "$dirty" ]; then
    echo "deploy-linux: $repo has local changes; nothing was deployed. Commit them elsewhere or discard them first:" >&2
    printf '%s\n' "$dirty" | sed 's/^/  /' >&2
    exit 1
  fi

  git -C "$repo" pull --ff-only
  pnpm -C "$repo" install --frozen-lockfile
  pnpm -C "$repo" build

  node_args=()
  [ -x "$prefix/lib/ma-browser/node" ] && node_args=(--node "$prefix/lib/ma-browser/node")
  "$repo/scripts/install-linux.sh" --no-systemd --prefix "$prefix" ${node_args[@]+"${node_args[@]}"}

  unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/ma-browser-daemon.service"
  if [ -f "$unit" ]; then
    read -r -a systemctl <<< "${MA_BROWSER_SYSTEMCTL:-systemctl}"
    # Until the unit's daemon answers, a ma-browser command waits for it instead of starting its
    # own (daemon-handover, read by the CLI): one started in the gap would take the port.
    handover="${BB_BROWSER_HOME:-$HOME/.bb-browser}/daemon-handover"
    mkdir -p "$(dirname "$handover")"
    echo $(( $(date +%s) + 60 )) > "$handover"
    trap 'rm -f "$handover"' EXIT
    "${systemctl[@]}" --user restart ma-browser-daemon
    for _ in $(seq 1 150); do
      MA_BROWSER_CONNECT_ONLY=1 "$prefix/bin/ma-browser" daemon status --json 2>/dev/null | grep -q '"running": true' && break
      sleep 0.2
    done
    rm -f "$handover"
    echo "restarted: ma-browser-daemon"
  else
    "$prefix/bin/ma-browser" daemon shutdown >/dev/null 2>&1 || true
    echo "stopped the daemon; the next ma-browser command starts the new build"
  fi
  echo "deployed: $("$prefix/bin/ma-browser" --version)"
}
main
