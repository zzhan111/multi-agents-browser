# e2e-23 headed screenshot on omega: a locked session gives no frames

Checked 2026-12-17 10:38–10:50Z on omega (Hyprland 0.56.2, eDP-1), with the same test script against the dist of origin/main 1eb56f9 and of fix/batch3-tiers.

| Run | Session | eDP-1 DPMS | 1eb56f9 dist | branch dist |
|---|---|---|---|---|
| 1 | locked (omarchy idle lock at 10:24Z) | off | after `tab select`: screenshot_timeout in 8.07 s | same |
| 2 | locked | on (switched on for the run, then off again) | same | same |

Both builds fail identically, so the branch did not change the screenshot path. The cause is the session lock: `hyprctl -j locked` → `{"locked": true}` and `omarchy-shell lock isLocked` → `true` (loginctl's LockedHint stays "no" with this locker). While locked, Hyprland draws only the lock surface, so no client window gets frames, even a front tab on a lit screen. The idle manager locks after 5 minutes without input and then turns the screen off.

The batch-2 deployment audit (323 ms after `tab select`) ran with the user at the desk. The tiers e2e item 15 accepts a fast `screenshot_timeout` by design, so it does not depend on frames.

Changes in `scripts/e2e-23-headed-screenshot.mjs`:
- On Hyprland the test checks `hyprctl -j locked` and DPMS first and fails at once with `precondition: the Hyprland session is locked …; unlock and wake the screen, then rerun this test`, rather than a misleading screenshot timeout. It fails rather than skips, so a locked desktop never counts as a pass.
- The headed Chromium gets its own class and a per-run window rule (float, `no_initial_focus`, `suppress_event = activate activatefocus`), so it never takes focus; the rule is disabled afterwards. Before, it opened as an ordinary focused window.

Headless (CI) behaviour is unchanged: without Hyprland none of this runs.

Still to do: one run with the session unlocked and the screen on, which needs the user at omega.
