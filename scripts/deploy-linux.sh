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
  # What this run has changed so far, install-linux.sh's steps included (it writes them to
  # $installed). A run that fails after a change, at any step, says "Already done: ..." with all of it.
  done_list=()
  did() { done_list+=("$1"); }
  already() { if [ ${#done_list[@]} -eq 0 ]; then printf 'nothing'; else printf '%s; ' "${done_list[@]}" | sed 's/; $//'; fi; }
  reported=0
  handover=""
  failed_at=""
  installed="$(mktemp "${TMPDIR:-/tmp}/ma-deploy-XXXXXX")"
  on_exit() {
    [ -z "$handover" ] || rm -f "$handover"
    take_installed
    rm -f "$installed"
    if [ "$1" != 0 ] && [ "$reported" = 0 ] && [ ${#done_list[@]} -gt 0 ]; then
      echo "deploy-linux: failed (exit $1${failed_at:+; the last command run: $failed_at}). Already done: $(already)." >&2
    fi
  }
  trap 'on_exit $?' EXIT
  trap 'failed_at=$BASH_COMMAND' ERR
  # Lines install-linux.sh has written so far, moved into the list once.
  take_installed() { if [ -s "$installed" ]; then while IFS= read -r l; do did "$l"; done < "$installed"; : > "$installed"; fi; }

  dirty="$(git -C "$repo" status --porcelain --untracked-files=all)"
  if [ -n "$dirty" ]; then
    echo "deploy-linux: $repo has local changes; nothing was deployed. Commit them elsewhere or discard them first:" >&2
    printf '%s\n' "$dirty" | sed 's/^/  /' >&2
    exit 1
  fi

  was="$(git -C "$repo" rev-parse --short HEAD)"
  git -C "$repo" pull --ff-only
  now="$(git -C "$repo" rev-parse --short HEAD)"
  [ "$was" = "$now" ] || did "pulled $repo from $was to $now"
  pnpm -C "$repo" install --frozen-lockfile
  did "installed the dependencies in $repo/node_modules"
  pnpm -C "$repo" build
  did "built $repo/dist"

  node_args=()
  [ -x "$prefix/lib/ma-browser/node" ] && node_args=(--node "$prefix/lib/ma-browser/node")
  MA_BROWSER_INSTALL_DONE="$installed" "$repo/scripts/install-linux.sh" --no-systemd --prefix "$prefix" ${node_args[@]+"${node_args[@]}"}
  take_installed
  unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/ma-browser-daemon.service"
  if [ -f "$unit" ]; then
    read -r -a systemctl <<< "${MA_BROWSER_SYSTEMCTL:-systemctl}"
    # Until the unit's daemon answers, a ma-browser command waits for it instead of starting its
    # own (daemon-handover, read by the CLI): one started in the gap would take the port.
    handover="${BB_BROWSER_HOME:-$HOME/.bb-browser}/daemon-handover"
    mkdir -p "$(dirname "$handover")"
    echo $(( $(date +%s) + 60 )) > "$handover"
    "${systemctl[@]}" --user restart ma-browser-daemon
    did "restarted ma-browser-daemon"
    # Up once the daemon answering is the unit's own (its MainPID), says it runs and runs this
    # commit: an old daemon still on the port answers too, and the unit's then fails with EADDRINUSE.
    commit="$(git -C "$repo" rev-parse HEAD)"
    up=0
    for _ in $(seq 1 150); do
      main_pid="$("${systemctl[@]}" --user show -p MainPID --value ma-browser-daemon 2>/dev/null || true)"
      if [ -n "$main_pid" ] && [ "$main_pid" != 0 ] \
        && MA_BROWSER_CONNECT_ONLY=1 "$prefix/bin/ma-browser" daemon status --json 2>/dev/null | "$prefix/lib/ma-browser/node" "$repo/scripts/install/daemon-up.mjs" "$main_pid" "$commit"; then
        up=1; break
      fi
      sleep 0.2
    done
    rm -f "$handover"
    if [ "$up" != 1 ]; then
      reported=1
      echo "deploy-linux: ma-browser-daemon was restarted but its own daemon (MainPID ${main_pid:-none}) did not answer as running commit $commit within 30 s. Already done: $(already)." >&2
      echo "  See: systemctl --user status ma-browser-daemon; journalctl --user -u ma-browser-daemon" >&2
      exit 1
    fi
    echo "restarted: ma-browser-daemon"
  else
    if ! stopped="$("$prefix/bin/ma-browser" daemon shutdown 2>&1)"; then
      reported=1
      echo "deploy-linux: the daemon did not stop, so it still runs the old build. Already done: $(already)." >&2
      printf '  ma-browser daemon shutdown: %s\n' "$stopped" >&2
      echo "  Stop it, then run any ma-browser command to start the new build." >&2
      exit 1
    fi
    echo "stopped the daemon; the next ma-browser command starts the new build"
  fi
  echo "deployed: $("$prefix/bin/ma-browser" --version)"
}
main
