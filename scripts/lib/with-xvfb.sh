#!/usr/bin/env bash
# Run a command on a private X server (Xvfb) with a window manager and one plain
# window in front, which stands for whatever the user is working in. Lets the
# headed e2e checks run anywhere without touching a real desktop:
#   scripts/lib/with-xvfb.sh env E2E_HEADED=1 node scripts/e2e-all.mjs dist
# Needs Xvfb, openbox, xdotool and xterm.
set -euo pipefail
for tool in Xvfb openbox xdotool xterm; do
  command -v "$tool" >/dev/null || { echo "with-xvfb: $tool is not installed" >&2; exit 1; }
done
pids=()
cleanup() { for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT

# A display number of our own, well away from a desktop's. Never let Xvfb pick one
# (-displayfd): it starts at :0 and removes the socket of a running XWayland.
display=""
for _ in $(seq 20); do
  n=$((100 + RANDOM % 900))
  if [ -e "/tmp/.X$n-lock" ] || [ -e "/tmp/.X11-unix/X$n" ]; then continue; fi
  # -noreset: otherwise the server restarts whenever its last client leaves, as the
  # probe below does, and can drop a window manager that is just connecting.
  Xvfb ":$n" -screen 0 1280x900x24 -nolisten tcp -noreset >/dev/null 2>&1 &
  xvfb=$!
  for _ in $(seq 100); do
    # Ask the server: its socket file is there a moment before it answers.
    if DISPLAY=":$n" xdotool getdisplaygeometry >/dev/null 2>&1; then display=$n; break; fi
    kill -0 "$xvfb" 2>/dev/null || break
    sleep 0.1
  done
  if [ -n "$display" ]; then pids+=("$xvfb"); break; fi
  kill "$xvfb" 2>/dev/null || true
done
[ -n "$display" ] || { echo "with-xvfb: Xvfb did not start" >&2; exit 1; }
export DISPLAY=":$display"
unset WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE
export E2E_BROWSER_ARGS="--ozone-platform=x11"
openbox >/dev/null 2>&1 & pids+=($!)
xterm -T user-window -geometry 60x12+640+500 -e sleep 3600 >/dev/null 2>&1 & pids+=($!)
focused=""
for _ in $(seq 100); do
  # Works once the window manager runs and has taken over the window.
  xdotool search --name '^user-window$' windowactivate >/dev/null 2>&1 || true
  [ "$(xdotool getactivewindow getwindowname 2>/dev/null)" = user-window ] && focused=1 && break
  sleep 0.1
done
[ -n "$focused" ] || { echo "with-xvfb: the window standing for the user's did not come up" >&2; exit 1; }
echo "with-xvfb: private X server on display $DISPLAY"
"$@"
