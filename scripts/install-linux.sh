#!/usr/bin/env bash
# Install ma-browser for the current Linux user from this checkout, so it keeps
# working whichever node (mise, nvm, system) the shell happens to have:
#
#   - copies one node binary to <prefix>/lib/ma-browser/node (ma-browser's own runtime)
#   - writes <prefix>/bin/ma-browser and ma-browser-mcp, which run this checkout's
#     dist/ with that node and need nothing else on PATH
#   - removes `npm link` installs of this checkout from mise's node versions (their
#     shims fail under any other active version); an absolute .../bin/ma-browser-mcp
#     path an MCP config may still name is kept as a link to the new command
#   - writes a read-only copy of skills/ma-browser to <prefix>/share/ma-browser/skills/ma-browser:
#     agents read their skill there (through magpie), so editing it cannot dirty this checkout
#   - in magpie's library (when there is one): the ma-browser skill comes from that copy, and
#     an MCP entry that runs `node <...mcp.js or ...ma-browser-mcp>` runs the wrapper instead
#     (node would read the shell wrapper as JavaScript); then `magpie library sync`
#   - writes the systemd user unit ma-browser-daemon.service, enables it (started
#     with the graphical session, once the desktop is up) and restarts it
#
# Run `pnpm build` first; rerun this script after changing its options. Rebuilding
# needs no reinstall: the commands run dist/ in place (restart the daemon to load it).
#
# Usage: scripts/install-linux.sh [options]
#   --node PATH        node binary to copy (default: the `node` on PATH)
#   --prefix DIR       install prefix (default: ~/.local)
#   --env KEY=VALUE    environment variable for the daemon unit (repeatable), e.g.
#                      --env WAYLAND_DISPLAY=wayland-1 --env DISPLAY=:0
#   --daemon-arg ARG   extra argument for the daemon (repeatable)
#   --no-systemd       do not write or touch the systemd unit
#   --no-start         write and enable the unit, but do not (re)start it now
#
# Environment: MA_BROWSER_SYSTEMCTL and MA_BROWSER_MAGPIE override the systemctl and
# magpie commands (tests). MA_BROWSER_INSTALL_DONE names a file that gets one line for each
# thing this run changed (deploy-linux.sh reports them when a later step fails).
set -euo pipefail

# What this run has changed so far. A run that fails after a change, at any step, says
# "Already done: ..." with all of it, so nobody has to guess what is half installed.
done_list=()
did() { done_list+=("$1"); [ -z "${MA_BROWSER_INSTALL_DONE:-}" ] || printf '%s\n' "$1" >> "$MA_BROWSER_INSTALL_DONE"; }
already() { if [ ${#done_list[@]} -eq 0 ]; then printf 'nothing'; else printf '%s; ' "${done_list[@]}" | sed 's/; $//'; fi; }
reported=0      # set by a failure that said what happened itself
handover=""
failed_at=""
on_exit() {
  [ -z "$handover" ] || rm -f "$handover"
  if [ "$1" != 0 ] && [ "$reported" = 0 ] && [ ${#done_list[@]} -gt 0 ]; then
    echo "install-linux: failed (exit $1${failed_at:+; the last command run: $failed_at}). Already done: $(already)." >&2
  fi
}
trap 'on_exit $?' EXIT
trap 'failed_at=$BASH_COMMAND' ERR

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node_src=""
prefix="${HOME}/.local"
envs=()
daemon_args=()
systemd=1
start=1

die() { echo "install-linux: $*" >&2; exit 1; }
# New directories are 755 whatever the caller's umask (systemd ignores units in world-writable directories).
mkdirs() { (umask 022 && mkdir -p "$@"); }

while [ $# -gt 0 ]; do
  case "$1" in
    --node) node_src="${2:?--node needs a path}"; shift 2 ;;
    --prefix) prefix="${2:?--prefix needs a directory}"; shift 2 ;;
    --env)
      [[ "${2:-}" == *=* ]] || die "--env needs KEY=VALUE"
      envs+=("$2"); shift 2 ;;
    --daemon-arg) daemon_args+=("${2:?--daemon-arg needs a value}"); shift 2 ;;
    --no-systemd) systemd=0; shift ;;
    --no-start) start=0; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

for f in cli.js daemon.js mcp.js; do
  [ -f "$repo/dist/$f" ] || die "$repo/dist/$f is missing; run pnpm build in $repo first"
done

# --- ma-browser's own node -------------------------------------------------
if [ -z "$node_src" ]; then
  node_src="$(command -v node || true)"
  [ -n "$node_src" ] || die "no node on PATH; pass --node /path/to/node"
fi
# Resolve shims and symlinks to the real binary by asking node itself.
node_real="$("$node_src" -p 'process.execPath')" || die "$node_src does not run"
node_major="$("$node_real" -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 18 ] || die "node $("$node_real" --version) is too old; ma-browser needs 18 or newer"

libdir="$prefix/lib/ma-browser"
bindir="$prefix/bin"
node_dst="$libdir/node"
mkdirs "$libdir" "$bindir"
if ! cmp -s "$node_real" "$node_dst" 2>/dev/null; then
  # Copy then rename: a running daemon keeps its old binary, nothing is half-written.
  cp "$node_real" "$node_dst.tmp.$$"
  chmod 755 "$node_dst.tmp.$$"
  mv -f "$node_dst.tmp.$$" "$node_dst"
  did "copied node $("$node_dst" --version) to $node_dst"
fi
echo "node: $("$node_dst" --version) copied from $node_real to $node_dst"

# Single-quote a value for sh.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

write_wrapper() {
  local name="$1" entry="$2" dst="$bindir/$1"
  cat > "$dst.tmp.$$" <<EOF
#!/bin/sh
# Generated by $repo/scripts/install-linux.sh; rerun it instead of editing.
exec $(shq "$node_dst") $(shq "$repo/dist/$entry") "\$@"
EOF
  chmod 755 "$dst.tmp.$$"
  mv -f "$dst.tmp.$$" "$dst"
  echo "command: $dst -> $repo/dist/$entry"
}
write_wrapper ma-browser cli.js
write_wrapper ma-browser-mcp mcp.js
did "wrote the commands $bindir/ma-browser and $bindir/ma-browser-mcp"

# --- old npm-link installs under mise ---------------------------------------
mise_installs="${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/node"
removed=0
if [ -d "$mise_installs" ]; then
  for ver in "$mise_installs"/*/; do
    ver="${ver%/}"
    link="$ver/lib/node_modules/ma-browser"
    [ -L "$link" ] || continue
    [ "$(readlink -f "$link")" = "$(readlink -f "$repo")" ] || continue
    rm -f "$link" "$ver/bin/ma-browser"
    # MCP configs may name this absolute path (magpie does); keep it working.
    ln -sfn "$bindir/ma-browser-mcp" "$ver/bin/ma-browser-mcp"
    echo "removed npm link from $ver (kept $ver/bin/ma-browser-mcp -> $bindir/ma-browser-mcp)"
    did "removed the npm link from $ver"
    removed=1
  done
fi
if [ "$removed" = 1 ] && command -v mise >/dev/null 2>&1; then
  mise reshim && echo "mise reshim: the ma-browser shim is gone"
fi

# --- read-only copy of the skill (batch 6, D1) ---------------------------------
skill_copy="$prefix/share/ma-browser/skills/ma-browser"
mkdirs "$(dirname "$skill_copy")"
rm -rf "$skill_copy.tmp.$$"
cp -R "$repo/skills/ma-browser" "$skill_copy.tmp.$$"
if [ -e "$skill_copy" ]; then
  # Read-only directories can be neither renamed nor emptied: make the old copy writable first.
  chmod -R u+w "$skill_copy"
  mv "$skill_copy" "$skill_copy.old.$$"
fi
mv "$skill_copy.tmp.$$" "$skill_copy"
did "replaced the read-only skill copy $skill_copy"
rm -rf "$skill_copy.old.$$"
chmod -R a-w "$skill_copy"
echo "skill: read-only copy at $skill_copy"

# --- magpie's library ----------------------------------------------------------
magpie_lib="${XDG_CONFIG_HOME:-$HOME/.config}/magpie/library.json"
if [ -f "$magpie_lib" ]; then
  magpie_changes="$("$node_dst" "$repo/scripts/install/magpie-library.mjs" "$magpie_lib" "$bindir/ma-browser-mcp" "$skill_copy")"
  if [ -z "$magpie_changes" ]; then
    echo "magpie: up to date"
  else
    printf '%s\n' "$magpie_changes" | sed 's/^/magpie: /'
    did "changed magpie's library $magpie_lib (the old one kept beside it as library.json.bak-*)"
    read -r -a magpie_cmd <<< "${MA_BROWSER_MAGPIE:-magpie}"
    if command -v "${magpie_cmd[0]}" >/dev/null 2>&1; then
      # On its own line: a failed sync ends the run (set -e) with the "Already done:" report.
      "${magpie_cmd[@]}" library sync >/dev/null
      echo "magpie library sync: the agents have the new entries"
      did "ran magpie library sync"
    else
      echo "note: run 'magpie library sync' so the agents get the new entries"
    fi
  fi
fi

# --- systemd user unit -------------------------------------------------------
unit_name="ma-browser-daemon"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
unit="$unit_dir/$unit_name.service"

# Quote one word for a systemd unit line (escapes \, ", $ and %).
sdq() {
  local v="$1"
  v="${v//\\/\\\\}"; v="${v//\"/\\\"}"; v="${v//\$/\$\$}"; v="${v//%/%%}"
  printf '"%s"' "$v"
}

if [ "$systemd" = 1 ]; then
  has_path=0
  for kv in ${envs[@]+"${envs[@]}"}; do [[ "$kv" == PATH=* ]] && has_path=1; done
  # The daemon's child processes (browser launchers) find ma-browser and the system tools.
  [ "$has_path" = 1 ] || envs+=("PATH=$bindir:/usr/local/bin:/usr/bin:/bin")

  exec_start="$(sdq "$node_dst") $(sdq "$repo/dist/daemon.js")"
  for a in ${daemon_args[@]+"${daemon_args[@]}"}; do exec_start+=" $(sdq "$a")"; done

  mkdirs "$unit_dir"
  # A function, so a failed write is reported as this command (the ERR trap's BASH_COMMAND);
  # a { ...; } > file group would name the command before it.
  unit_text() {
    echo "# Generated by $repo/scripts/install-linux.sh; rerun it instead of editing."
    echo "[Unit]"
    echo "Description=ma-browser daemon (lets agents drive the browser over CDP)"
    echo "Documentation=https://github.com/zzhan111/multi-agents-browser"
    # The browser needs the desktop's WAYLAND_DISPLAY/DISPLAY, which reach the user
    # manager only once the compositor runs: start after it, stop with it.
    echo "After=graphical-session.target"
    echo "PartOf=graphical-session.target"
    # At most 6 starts in 10 minutes, then systemd stops retrying (no restart storm).
    echo "StartLimitIntervalSec=600"
    echo "StartLimitBurst=6"
    echo
    echo "[Service]"
    echo "Type=simple"
    echo "ExecStart=$exec_start"
    for kv in "${envs[@]}"; do echo "Environment=$(sdq "$kv")"; done
    echo "Restart=on-failure"
    # Back off 2 s, 4 s, ... up to 2 min between crashes (systemd 254+; older ones keep 2 s).
    echo "RestartSec=2"
    echo "RestartSteps=6"
    echo "RestartMaxDelaySec=120"
    # Stop or restart only the daemon: a browser it launched keeps running and is
    # taken over again by the next daemon.
    echo "KillMode=process"
    echo "TimeoutStopSec=15"
    echo
    echo "[Install]"
    echo "WantedBy=graphical-session.target"
  }
  unit_text > "$unit.tmp.$$"
  # Fixed mode whatever the umask: systemd refuses world-writable unit files.
  chmod 644 "$unit.tmp.$$"
  mv -f "$unit.tmp.$$" "$unit"
  echo "unit: $unit"
  did "wrote the unit $unit"

  read -r -a systemctl <<< "${MA_BROWSER_SYSTEMCTL:-systemctl}"
  if ! "${systemctl[@]}" --user show-environment >/dev/null 2>&1; then
    echo "systemd user manager not reachable: unit written but not enabled; run" \
      "'systemctl --user daemon-reload && systemctl --user enable --now $unit_name' in your session"
  else
    # A unit started earlier with systemd-run is transient and shadows this file; stop it first.
    if [ "$("${systemctl[@]}" --user show -p Transient --value "$unit_name" 2>/dev/null || true)" = "yes" ]; then
      "${systemctl[@]}" --user stop "$unit_name"
      echo "stopped the transient $unit_name started by systemd-run"
      did "stopped the transient $unit_name"
    fi
    "${systemctl[@]}" --user daemon-reload
    # reenable, not enable: earlier versions hooked the unit into default.target.
    "${systemctl[@]}" --user reenable "$unit_name" >/dev/null
    did "enabled $unit_name"
    echo "enabled: $unit_name starts with your graphical session"
    if ! "${systemctl[@]}" --user is-active --quiet graphical-session.target; then
      echo "note: graphical-session.target is not active now. A desktop that never starts it will not start the daemon at login either;" \
        "in that case the first ma-browser command starts it"
    fi
    if [ "$start" = 1 ]; then
      # Until the unit's daemon answers, a ma-browser command waits for it instead of starting its
      # own (daemon-handover, read by the CLI): one started in the gap would take the port.
      handover="${BB_BROWSER_HOME:-$HOME/.bb-browser}/daemon-handover"
      mkdir -p "$(dirname "$handover")"
      echo $(( $(date +%s) + 60 )) > "$handover"
      if ! "${systemctl[@]}" --user is-active --quiet "$unit_name"; then
        # A daemon started outside systemd would hold the port; let it go first.
        if ! stopped="$("$bindir/ma-browser" daemon shutdown 2>&1)"; then
          reported=1
          echo "install-linux: the daemon running outside systemd did not stop, so $unit_name was not started (the old daemon still runs). Already done: $(already)." >&2
          printf '  ma-browser daemon shutdown: %s\n' "$stopped" >&2
          echo "  Stop that daemon, then run: systemctl --user restart $unit_name" >&2
          exit 1
        fi
        [ -n "$(printf '%s' "$stopped" | grep -v 'not running')" ] && did "stopped the daemon that ran outside systemd"
      fi
      "${systemctl[@]}" --user restart "$unit_name"
      did "restarted $unit_name"
      # Up once the daemon answering is the unit's own (its MainPID), says it runs and runs this
      # commit: an old daemon still on the port answers too, and the unit's then fails with EADDRINUSE.
      commit="$(git -C "$repo" rev-parse HEAD)"
      up=0
      for _ in $(seq 1 150); do
        main_pid="$("${systemctl[@]}" --user show -p MainPID --value "$unit_name" 2>/dev/null || true)"
        if [ -n "$main_pid" ] && [ "$main_pid" != 0 ] \
          && MA_BROWSER_CONNECT_ONLY=1 "$bindir/ma-browser" daemon status --json 2>/dev/null | "$node_dst" "$repo/scripts/install/daemon-up.mjs" "$main_pid" "$commit"; then
          up=1; break
        fi
        sleep 0.2
      done
      rm -f "$handover"
      if [ "$up" != 1 ]; then
        reported=1
        echo "install-linux: $unit_name was restarted but its own daemon (MainPID ${main_pid:-none}) did not answer as running commit $commit within 30 s. Already done: $(already)." >&2
        echo "  See: systemctl --user status $unit_name; journalctl --user -u $unit_name" >&2
        exit 1
      fi
      echo "restarted: $unit_name (systemctl --user status $unit_name)"
    fi
  fi
fi

# --- check -------------------------------------------------------------------
echo "installed: $("$bindir/ma-browser" --version)"
# Both commands must resolve to the wrappers. A mise shim that comes first (the
# kept .../bin/ma-browser-mcp link gives mise one) only works under that node version.
path_ok=1
for cmd in ma-browser ma-browser-mcp; do
  found="$(command -v "$cmd" 2>/dev/null || true)"
  [ "$found" = "$bindir/$cmd" ] && continue
  path_ok=0
  if [ -z "$found" ]; then
    echo "warning: $cmd is not on PATH ($bindir is missing from it)" >&2
  else
    echo "warning: $cmd resolves to $found, which comes before $bindir on PATH" >&2
  fi
done
if [ "$path_ok" = 0 ]; then
  cat >&2 <<EOF
  Fix: put $bindir first on PATH, after mise is set up. Add this as the last line
  of ~/.bashrc or ~/.zshrc (after any 'mise activate' line), then open a new shell:
    export PATH="$bindir:\$PATH"
  MCP configs that name the absolute path of ma-browser-mcp keep working either way.
EOF
fi
