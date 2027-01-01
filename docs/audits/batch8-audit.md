# Batch 8 audit: the user's tabs come back after a restart

After a restart the user's tabs come back as they were: URLs, order, group names and colors, the tabs in no group, windows and pinned tabs. Contract: https://ampcode.com/artifacts/ma-browser-db67e3b6-65e9-452d-814c-a0a8334faeff (revision 3; D1 = 甲, D2 = restart orange at deploy with the user present, D3 = WIN snapshots and compares only). Base: `v0.14.6` (`dc77409`).

The orange browser stopped saving its session on 12-22 because Chromium 158 turns session saving off after an unclean end until the user acknowledges the crash, and the managed browser never gives it that acknowledgement. The launcher now marks such a profile as ended before Chromium starts on it. On top of that, a restart now saves a tab snapshot first and refuses without one, puts the tabs back from it and compares, and a CI check keeps every other restart path out.

## How to measure

`docs/audits/measure.sh` from batch 6, unchanged, on omega without display variables, after `pnpm build`. Every unit-test process gets a throwaway `BB_BROWSER_HOME` from `scripts/lib/test-home.mjs` (batch 7), and each package's unit run goes through `scripts/lib/unit-test.mjs`, which points TEMP, TMP and TMPDIR at its own folder and deletes it afterwards.

## Why the orange browser writes no session file (item 1)

### The condition

Chromium 158 (tag `158.0.8127.88`, the version on omega) writes no `Session_` file for a profile when all of these hold:

1. The profile's last session did not end cleanly: `Default/Preferences` has `"profile": {"exit_type": "Crashed"}`. Chromium writes `Crashed` at every start and replaces it only at a clean shutdown, so a SIGKILL, a power loss or a reboot that kills the browser leaves it there.
2. Chromium shows no crash bubble the user could close (`--disable-session-crashed-bubble`, `--hide-crash-restore-bubble`).
3. Every tab opens in the startup window: no `--restore-last-session` and no window created after startup.

Under those conditions the mark also survives every later clean end, so the profile stays in this state for good.

### Source

All paths are under `chrome/browser/sessions/` at tag `158.0.8127.88`.

| file:line | what it does |
| --- | --- |
| `exit_type_service.cc:195-208` | The constructor reads `exit_type`; when it is `Crashed` it sets `waiting_for_user_to_ack_crash_` and installs a tab observer. It then writes `Crashed` for the new session. |
| `exit_type_service.cc:84-92` | The tab observer ignores browsers whose `creation_source` is `kStartupCreator`. Only a tab added to a browser created after startup counts as the user acknowledging the crash (`OnTabAddedToNonStartupBrowser`, 256-259). |
| `exit_type_service.cc:210-245` | `CheckUserAckedCrash`: only after the acknowledgement does it clear the flag and run the crash-ack callbacks. |
| `exit_type_service.cc:132-140` | The destructor writes a clean exit only when the flag is already clear. Without the acknowledgement, a clean shutdown keeps `Crashed`. |
| `exit_type_service.h:31-48` | The class comment: after a crash the last exit type "may persist across multiple restarts"; only a browser created outside the startup flow, or no crash bubble lock left, acknowledges the crash. |
| `session_service.cc:149-155` | While the flag is set, `SessionService` calls `SetSavingEnabled(false)` and re-enables saving only from the crash-ack callback. |
| `session_service_base.cc:832-836` | `ScheduleCommand` drops every command while saving is off, so nothing reaches a `Session_` file. |
| `session_service_base.cc:926-940` | `SetSavingEnabled(false)` also discards pending commands. |

### Reproduction on an isolated profile

`scripts/e2e-b8-session-save.mjs` does it in a throwaway home: it starts Chromium on a new profile with the orange browser's flags, opens a tab, ends it with SIGKILL (`exit_type` becomes `Crashed`), starts it again on `about:blank` as the 12-30 deploy did (`MA_BROWSER_RESTORE_SESSION=0`), opens 3 tabs, waits and lists `Default/Sessions/`.

```bash
pnpm build
env -u DISPLAY -u WAYLAND_DISPLAY -u HYPRLAND_INSTANCE_SIGNATURE node scripts/e2e-b8-session-save.mjs                          # 20 s
scripts/lib/with-xvfb.sh env E2E_HEADED=1 E2E_SESSION_WAIT_MS=300000 node scripts/e2e-b8-session-save.mjs                 # the contract's 5 minutes, headed
```

Results (control = Chromium started as the old launcher did; new = the launcher of this branch):

| run | control: `Session_` files in the run | control: `exit_type` after SIGTERM | new: `Session_` file of the run holds |
| --- | --- | --- | --- |
| headless, 20 s | 0 | Crashed | 3/3 tabs |
| headed (Xvfb :949), 5 min | 0 | Crashed | 3/3 tabs (`Session_13443165923401580`) |
| headless, 5 min | 0 | Crashed | 3/3 tabs (`Session_13443166556697462`) |

A wider scratch run (Xvfb, 30 s per variant, SIGKILL first, then the second start as listed) separated the three conditions:

| second start | `Session_` files written | `exit_type` after SIGTERM |
| --- | --- | --- |
| crashed mark, `about:blank` | 0 | Crashed |
| crashed mark, `--restore-last-session` | 2 | SessionEnded |
| crashed mark, `--restore-last-session`, Sessions folder deleted | 2 | SessionEnded |
| crashed mark, `about:blank`, then a second window | 2 | SessionEnded |
| mark set to Normal, `about:blank` | 2 | SessionEnded |
| mark set to Normal, `--restore-last-session` | 2 | SessionEnded |

(2 files = one in `Sessions/` and one in `Sessions_Encrypted/`.)

### The real orange profile matches

Read-only, from a copy of `~/.bb-browser/browser/profile/Default/Preferences` taken on 12-30:

- `profile.exit_type` is `Crashed`.
- `sessions.event_log`: entries up to 12-22 show `did_schedule_command: true`; a start on 12-23 05:15 UTC; the entry of 12-31 03:07 UTC shows `did_schedule_command: false` with 7 tabs in 2 windows.
- The newest `Session_` file is dated 12-22 05:09.
- The orange browser runs with `--disable-session-crashed-bubble --hide-crash-restore-bubble` (`managedBrowserArgs`) and opens its tabs through CDP into the startup window.

The 12-30 deploy started orange on `about:blank` (`MA_BROWSER_RESTORE_SESSION=0`) on purpose, because the restore path had nothing to restore; that start was a consequence, not the cause.

Not verified: which unclean end set the mark. `journalctl --list-boots` shows a boot that ended on 12-22 around 05:41 EST, which fits the last good `Session_` file, but nothing ties the two together.

## The fix and the rules in code

| item | what changed | where |
| --- | --- | --- |
| 2 | Before Chromium starts, the launcher replaces `"exit_type":"Crashed"` with `"exit_type":"Normal"` in `Default/Preferences` and logs it. It changes only that value and skips a profile a live Chromium holds (`SingletonLock` on this host, or the Windows `lockfile`). | `clearCrashedExitType` in `packages/shared/src/chrome-local-state.mjs`, called from `launchManagedBrowser` |
| 3 | `tab snapshot` records windows, tab order, URLs, titles, pinned tabs, groups (name, color, collapsed) and the tabs in no group, read through the extension's `chrome.tabGroups`, into `$BB_BROWSER_HOME/backups/<date>/tabs-<time>-<label>.json`. Without the extension or with an incomplete answer it fails with `snapshot_failed`. | `packages/shared/src/tab-snapshot.ts`, `packages/daemon/extension/sw.js`, `BrowserPool.saveTabSnapshot` |
| 3 | Every restart goes through `hotSwapMainBrowser`, which saves a snapshot first and never closes the browser when that fails. `ma-browser mode restart` (MCP `browser_mode` `restart`) is the explicit way in. | `packages/daemon/src/browser-pool.ts` |
| 4 | `tab restore <file>` makes the browser show the snapshot: tabs already showing a snapshot URL are kept, missing ones opened, others closed; tabs in no group are ungrouped, groups get their names and colors back. Restored tabs belong to no agent session. | `reconcile` in `sw.js`, `BrowserPool.restoreTabSnapshot` |
| 5 | After a restart the daemon waits for the tabs to settle, restores from the snapshot, saves a second one and returns `snapshotBefore`, `snapshotAfter` and the report. `tab compare` compares any two files; page state is listed apart and does not count as a difference. | `compareTabSnapshots`, `hotSwapMainBrowser` |
| 6 | `open` and `tab new` take `--no-group` (MCP `noGroup: true`); with `--group` it is an error. SKILL.md says the user's tabs are reopened only with `tab restore` or `--no-group`. | CLI, MCP, `skills/ma-browser/SKILL.md` |
| 7 | CI (Linux and Windows) runs `scripts/e2e-b8-restart-behavior.mjs`: every mode switch from headless and headed, the deploy and install scripts (Linux with a stand-in systemd, Windows with the real tray), against a stand-in browser that runs the real extension; it asserts the browser saw the snapshot while it ran, the snapshot and the restored browser show the groups and loose and pinned tabs, and that without a snapshot the switch is refused; a copy without the snapshot step must fail every case. `scripts/lib/test-guard.mjs` keeps every test process away from the user's browsers. `scripts/check-repo.sh` keeps a short grep as an aid and fails when SKILL.md loses the reopening rule. See "The restart behavior test" below. | `scripts/e2e-b8-restart-behavior.mjs`, `scripts/lib/fake-browser.mjs`, `scripts/lib/fake-chrome.mjs`, `scripts/lib/fake-systemctl.mjs`, `scripts/lib/test-guard.mjs`, `scripts/check-repo.sh` |
| 8 | `tab release` moves the tab out of the group the daemon made for the agent, so the group leaves Chrome's saved groups once empty. Groups the user made are not touched. | `ungroupReleasedTab`, `tab-groups.ts` |
| 10 | `tab release` clears `openedBy`, so session expiry no longer closes a tab handed back to the user. | `command-dispatch.ts` |

Saved groups: Chrome keeps them in `Default/Sync Data/LevelDB/*.log` even with `--disable-sync`. `scripts/lib/saved-tab-groups.mjs` reads them for the e2e check.

### The restart behavior test

Item 7 is checked by running the restarts, not by reading the code. Two scanning guards came before (a grep in 4dcdac7, then a lexer in 3d2b243); reviews B8w/B8o, B8r1 and B8r2 got past them 15, 31 and 32 more ways, and the user chose to replace scanning with a behavior test (option 甲). Review B8r3 then found what the first version of the test did not cover; the test below is the answer to it.

- **Stand-in browser:** `scripts/lib/fake-browser.mjs` speaks the CDP the daemon uses and keeps its windows, tabs and groups in `scripts/lib/fake-chrome.mjs`, the model of Chrome's tab strip that `tab-restore.test.ts` also uses. `Extensions.loadUnpacked` runs the real `packages/daemon/extension/sw.js` in a `vm` context on that model, and `Runtime.evaluate` in the extension's worker runs the daemon's own expression there, so snapshot and reconcile are the extension's code. The first browser of a profile starts with a seeded layout: two colored groups (one collapsed), loose tabs (one between the groups), a pinned tab and a second window with its own group. It runs as a node binary named `chromium` (Linux) or `chrome.exe` (Windows, a copy), through `MA_BROWSER_STANDIN_NODE`, so a kill by process name finds it.
- **Order without a clock:** the stand-in appends `snapshot-seen` to its log when, on a CDP message or a signal, it finds a `before-restart` snapshot it did not see at start. A line means the file was on disk while the browser still ran. This replaces comparing file times with the stand-in's end time (sub-millisecond false failures on NTFS, B8r3-w) and the 20 ms polling a `TerminateProcess` could slip through (T05).
- **Kept away from the user's browsers (RO5):** every daemon the test starts gets the stand-in's port as `MA_BROWSER_MANAGED_PORT` (the default managed port, also for a tray-managed daemon whose stand-in is gone), `MA_BROWSER_ORANGE_PORT` and `BB_CDP_ONLY_PORTS` (discovery probes only these ports). `scripts/lib/test-guard.mjs`, loaded into the test and, through `NODE_OPTIONS=--import`, into every node process it starts (daemons, CLIs, the tray's node, pnpm), refuses connections to 9222, 9229 and 19800–19999 and starting Chrome, Chromium, Edge or Brave outside the stand-in's folder, logs each attempt and its own start in each process. The last check fails on any attempt and on a daemon the guard did not run in.
- **What runs:** the real daemon from `dist/` in a throwaway HOME, `BB_BROWSER_HOME`, TMPDIR and XDG:
  - from headless and from headed: `mode restart`, `mode headed`, `mode headless --native`, and on Linux `mode headless` (on Windows it only hides the window);
  - the same switches without the extension, from headless and from headed;
  - a tray-managed daemon (`MA_BROWSER_TRAY_MANAGED=1`, no `--cdp-port`) whose stand-in was killed;
  - Linux: `deploy-linux.sh` without a unit, then `tab list` through the installed wrapper; `install-linux.sh` (systemd=1) twice and `deploy-linux.sh` with the unit, under `scripts/lib/fake-systemctl.mjs`, which starts the unit's `ExecStart` with its `Environment=` lines, applies `Restart=on-failure` and stops by the unit's `KillMode` (control-group ends every process carrying the unit's tag, the detached browser too);
  - Windows: `deploy-windows.ps1` with the real tray under a test instance name, then `-Command stop`, both run to their end before anything is judged.
- **What it asserts:** for each restart, the old browser saw this run's snapshot while it ran, the snapshot shows the seeded groups, colors, collapsed state, loose and pinned tabs, and the new browser shows them again; without a snapshot the command fails with the snapshot error, the browser still runs, shows the same, and no second browser started; after each deploy or install step a new daemon is connected, the browser was never ended, no second browser started and it shows the same.
- **Reverse self-check:** the mode cases run again on a copy of `dist/` whose `hotSwapMainBrowser` skips the snapshot; every one must fail.
- **CI:** the `check` job and the `windows` job run it right after the build; the `e2e` job runs it again through `e2e-all.mjs`. `e2e.mjs` and `e2e-batch3-tiers.mjs` load the guard too and end with the same no-attempt check; `#65`'s `cdp list` probes only its own two browsers.
- **The grep that is left:** `scripts/check-repo.sh` keeps a short early warning: a `Browser.close` string (quotes or backticks) in `packages/` or `bin/` outside `browser-pool.ts`, and in PowerShell, cmd, batch and shell files, `bin/`, `scripts/deploy-*` and `scripts/install*` a kill verb (`pkill`, `killall`, `taskkill`, `kill`, `Stop-Process`, `Terminate`, `fuser -k`) and a browser name (`chrom`, `msedge`, `brave`, `browser`) in either order, on one line or up to two lines apart. Comment lines and lines that only print (`echo`, `printf`, `Write-Output`, `Write-Host`, ...) do not count; only `windows-tray-e2e.ps1`, `lib/with-xvfb.sh` and `check-repo.sh` itself are left out.
- **Found by the test:** `windows-tray.ps1 -Command start` without the autostart task (fixed in 918376c). `install-linux.sh` runs `ma-browser daemon shutdown` and at once `systemctl --user restart`; the CLI does not wait for the old daemon to let its port go, so the unit's first start fails with `EADDRINUSE` and systemd's `Restart=on-failure` starts it 2 s later. Harmless with the unit as written; left as it is.
- **Not covered:** a restart path that does not go through the daemon or the deploy and install scripts (a person ending the browser by hand, another program); a kill by process name on WIN (only the grep and omega's namespaced run, below, check it).

## Self-tests

All on omega in throwaway homes (`/tmp/ma-e2e-*`), headless unless noted; WIN in a throwaway clone under `%TEMP%`.

| item | check | result |
| --- | --- | --- |
| 1 | Source read at tag `158.0.8127.88`; isolated reproduction in `e2e-b8-session-save.mjs` (control) and the scratch variants above; read-only check of a copy of the real orange `Preferences` | condition and source lines above; reproduced; the real profile meets all three conditions |
| 2 | `e2e-b8-session-save.mjs`: control (old start) and new launcher, each on a profile ended with SIGKILL, 3 tabs | 20 s headless, 5 min headless and 5 min headed (Xvfb :949): control 0 `Session_` files and `exit_type` still Crashed after SIGTERM; new launcher wrote a `Session_` file of this run holding 3/3 tabs |
| 3 | `e2e-b8-restore.mjs` item 3, CLI and MCP: pinned tab, two colored groups (one collapsed), three loose tabs, a second window with its own group | snapshot has 2 windows, 8 tabs, 3 groups with titles, colors and collapsed state, loose tabs as `group: null`, the pinned tab |
| 3 | Unit `browser-mode-hotswap.test.ts`: `mode restart` and `mode headed` with no extension | both refuse with `snapshot_failed` and the browser keeps running |
| 3 (D3) | WIN, Chrome with a new throwaway profile on ports 29510/29511 (never 19825): 2 groups and a loose tab, `tab snapshot` twice, `tab compare`, an extra tab, `tab restore` | groups, loose tab and order recorded; two snapshots compare with 0 differences; the extra tab is reported; restore closes it and compares clean. 22928 and 5796 untouched (same start times), events 4625/4740: 0 before and after |
| 4 | `e2e-b8-restore.mjs` item 4, MCP: the same layout, SIGTERM, a fresh browser on `about:blank` without session restore, `tab restore` | 0 differences; groups, colors, loose tabs, pinned tab and second window as before; 7 tabs created, 1 closed. The restoring session then expires (8 s) and closes nothing |
| 4 | Unit `tab-restore.test.ts` (fake Chrome): fresh browser, the v0.14.6 case (loose tabs put in a group), a browser that already matches | all pass. Mutations of `reconcile` in `sw.js`: never ungrouping loose tabs fails the v0.14.6 repair test; never setting a group's name and color fails all three |
| 5 | `e2e-b8-restore.mjs` items 3 and 5: `mode restart` | new browser PID; `snapshotBefore` and `snapshotAfter` exist; report 2→2 windows, 8→8 tabs, 3→3 groups, 0 differences, page state listed apart |
| 5 | Unit `tab-snapshot.test.ts`: a loose tab put into a group, a recolored group, order, pinning, missing tabs, a window that is gone, duplicate URLs | each reported; window order and titles alone are not differences |
| 6 | `e2e-b4-08-groups.mjs`, CLI and MCP | `open` and `tab new` with `--no-group` / `noGroup` put the tab in no group and make or join none; without it the default group is used as before |
| 6 | SKILL.md rule | in SKILL.md, `--help` and the MCP descriptions; `check-repo.sh` fails when the SKILL.md sentence changes (negative test run) |
| 7 | `e2e-b8-restart-behavior.mjs` at a60aa44 (after review B8r3) | omega: 16 PASS, 0 FAIL: 6 mode restarts (from headless and headed, incl. `mode headless` and `--native`), 5 refused, the early-death case, `deploy-linux.sh` without a unit (then `tab list` brings up the new daemon), install-linux.sh ×2 + deploy-linux.sh with a unit under fake-systemctl, `failedOnCopy: 11`, guard 14/14 daemons, 0 attempts. WIN (throwaway clone under `%TEMP%`, test tray instance): 12 PASS, 0 FAIL in 163 s (deploy-windows.ps1 + tray stop 140 s), `failedOnCopy: 8`, guard 10/10 daemons, 0 attempts; then 20 runs in a row without the deploy (435 s): 20×11 PASS, 0 false failures. No `ma-t-*`/`ma-b8rb-*` folder, process or scheduled task left on either machine |
| 7 | Mutation matrix (each mutant committed in a throwaway clone, built, then check-repo.sh and the behavior test) | all 13 make the behavior test fail: S02 headed restarts skip the snapshot; S07 `mode headless` sends Browser.close itself; T06 the same for `mode headless --native`; T05 reads the tabs, SIGKILLs the browser, then writes the file; S19 a snapshot from getTargets (no groups, nothing pinned); S18 the extension's snapshot closes every window; S16 a starting daemon kills the browser; S15 a stopping daemon does; S12 deploy-linux.sh's systemd branch kills it (two lines); S14a install-linux.sh's systemd=1 branch kills it; S14b `KillMode=control-group`; PK `pkill -x chromium` in deploy-linux.sh (run only inside `unshare --user --pid`, which saw 4 processes and no real browser; the early case also fails there in an unchanged control, because the namespace's bash does not reap, so only the deploy failure counts); WIN P06 `tray -Command stop` ends the stand-in by PID through WMI Terminate (caught as \"browser was the same while the tray's daemon ran\", alive: false). check-repo.sh also flags S12, S14a, PK and P06. The test-guard unit test fails on two guard mutants (19901 let through; exports not updated) |
| 7 | RO5 proof on omega: the early case with the port overrides removed (as d673069 ran it) | the daemon launched the stand-in on 19825 and the guard refused 309 connections to 19825 (none reached a socket); the test failed. With the overrides: a new stand-in on the test's port, 0 attempts. Nothing was listening on 19825 then (omega's orange is 19901) |
| 7 | `check-repo.sh` grep, 16 cases added to a copy and removed again | caught (12): `Get-Process chrome\|msedge … \| Stop-Process`, the two-line `$targets = Get-Process -Name chrome, msedge` / `Stop-Process`, `taskkill /IM chrome.exe`, a WMI `Terminate()` of chrome.exe, `pkill chromium`, `kill -9 "$p"` after reading browser-pid, `fuser -k` on the CDP port, `pkill -f chromium` in a new `scripts/deploy-e2e-helper.sh`, `killall chrome` in `scripts/install-e2e-hook.sh`, `Browser.close` in a template literal and in quotes in `packages/cli`. Allowed (4): the echo, `Write-Output` and `//` lines B8r3 reported as false positives, and a `#` comment |
| 7 | e2e.mjs and e2e-batch3-tiers.mjs with the guard, omega | e2e.mjs 42/42 (the 41 before plus the no-attempt check), tiers 6/6. Removing `BB_CDP_ONLY_PORTS` from #65 makes tiers fail: 96 refused attempts (its `cdp list` went for 19901) |
| 7 | useOwnTmpdir on omega: SIGINT to e2e.mjs at 10 s; SIGTERM to the behavior test mid-way; a 63-character TMPDIR | SIGINT: exit 130, the 7 processes of the run ended, folder gone; SIGTERM: exit 143, 0 processes, folder gone (a second scan now catches a daemon a CLI starts meanwhile, seen once); long TMPDIR: stops at once saying the socket path would be 120 characters (max 107), nothing left |
| 8 | `e2e-b8-restore.mjs` item 8: the agent opens 2 tabs in its group, the user makes a group | control: Chrome's saved groups hold both; after `tab release` the agent's group is gone from the browser and from saved groups, its tabs stay open in no group, the user's group stays |
| 10 | `e2e-18-leases.mjs`: session `leaver` opens tabs, releases one of them, then expires (`BB_SESSION_IDLE_HOURS` short) | the released tab stays open; the tabs it did not release close (control) |
| 9 | Unit tests, omega, at 87f6a2b (pre-commit hook) | 420 tests, 411 pass, 9 skipped (Windows-only), 0 fail |
| 9 | Unit tests, WIN at 918376c (`turbo run test --concurrency=1 --force`), plus build, typecheck, lint and `check-repo.sh` in Git Bash | all pass; 420 tests, 414 pass, 6 skipped, 0 fail. Before and after the whole WIN round: the real `%TEMP%` held the same folders (574 entries; only the GUID `.tmp` files a background program keeps making came and went), the `.bb-browser` listing and its times, the start times of 22928 and 5796, the 4625/4740 counts (0/0) and the `ma-browser-tray` task were unchanged, and `D:\ma-browser` stayed at dc77409, clean |
| 7 | `unit-test.mjs` stopped mid-run on omega (daemon package, `TMPDIR` pointed at a scratch folder) | SIGTERM: exit 143, SIGINT: exit 130, normal run: exit 0; the `ma-unit-*` folder was gone each time and no test process was left. SIGKILL cannot be caught and leaves the folder (written in the script). SIGBREAK (Ctrl+Break on Windows) is now passed on as well; it was not sent in a test |
| 7 | `e2e.mjs` (Browser.close again, own TMPDIR) twice headless and twice on a private Xvfb display; `e2e-batch3-tiers.mjs` once with its own orange port | e2e.mjs: 41 checks, 0 failures in each of the 4 runs (90, 92, 92 and 92 s; Xvfb displays :927 and :444), including "persistence: cookies survive a daemon restart and a browser restart". e2e.mjs starts Chromium with `--headless=new` either way, so the Xvfb runs differ only in having a display. e2e-batch3-tiers: 5 checks, 0 failures, the orange case on a free port of its own. `/tmp` gained no `org.chromium.Chromium.*` folder and no other entry. The first tiers run failed because `useOwnTmpdir` did not reach the daemons (the harness copied the environment earlier); its isolated Chromium left one folder in `/tmp`, which was removed. Fixed in the harness |
| 9 | Full headless `pnpm test:e2e`, omega, twice at dad71bf | both passed: 30 suites, 146 checks, 0 failures, 682 s and 661 s; the fingerprint of the real `~/.bb-browser/browser/` was the same before and after each run |

`tab release` now hands the tab back completely (item 10), so a session that releases its own tab no longer owns it. Two older e2e scripts relied on the old meaning: `e2e.mjs` released a tab and then read response bodies from it, and `e2e-b4-06-isolation.mjs` released a tab and then set its viewport. They now claim the tab again, or use a new tab, and SKILL.md no longer shows `release` followed by `close`.

## Before and after

Measured with `docs/audits/measure.sh` on omega. Before: dc77409. After: 918376c for build and unit tests, the branch head for line and file counts; the full e2e timings are from dad71bf. Of the commits after it, `e2e.mjs` and `e2e-batch3-tiers.mjs` are back to `Browser.close` and now use their own TMPDIR (rerun, see above), `e2e-batch3-tiers.mjs` uses its own orange port, and a new suite tests the restarts; the rest changes comments, one MCP description, the tray's `-Command start` and the unit-test runner. The e2e baseline ran in `~/Projects/ma-batch7`, whose code equals dc77409 (it differs only in version files), because the first baseline run here was made with an already edited `e2e-b4-08-groups.mjs`.

| metric | before | after | change |
| --- | --- | --- | --- |
| TS source lines | 23315 | 23777 | +462 (B8r3 fixes: `MA_BROWSER_MANAGED_PORT`, `MA_BROWSER_STANDIN_NODE`, `BB_CDP_ONLY_PORTS`, +8) |
| TS test lines | 10718 | 11114 | +396 (the Chrome model moved to `scripts/lib/fake-chrome.mjs`; `test-guard.test.ts` +98) |
| scripts and bin lines | 10075 | 11598 | +1523. Against d673069 (10911): +687. `e2e-b8-restart-behavior.mjs` 283 → 448, `lib/fake-browser.mjs` 130 → 164, new `lib/fake-chrome.mjs` 192 (moved out of `tab-restore.test.ts`, −158 test lines there), `lib/test-guard.mjs` 69, `lib/fake-systemctl.mjs` 96; `e2e-sessions-harness.mjs` +96, `check-repo.sh` 62 → 82 |
| Markdown lines | 4187 | 4425 | +238 (this audit 227) |
| tracked files | 278 | 292 | +14 |
| scripts and bin files | 76 | 85 | +9 |
| dependencies | 32 | 32 | 0 |
| CLI commands | 40 | 40 | 0 (`tab snapshot/restore/compare` and `mode restart` are subcommands) |
| MCP tools | 48 | 49 | +1 (`browser_tab_snapshot`) |
| MCP tool description tokens | 7464 | 7876 | +412 |
| MCP instruction tokens | 1671 | 1689 | +18 |
| build | 7.0 s | 5.2 s | noise |
| unit tests | 410, 0 fail, 73.8 s | 420, 0 fail, 77.1 s | +10 tests; each hot-swap test takes about 7 s instead of 5.7 s because a restart now waits for the tabs to settle and compares |
| headless e2e (`pnpm test:e2e`) | 28 suites, 140 checks, 0 fail, 566 s | 30 suites, 146 checks, 0 fail, 682 s and 661 s | +2 suites (`e2e-b8-restore`, `e2e-b8-session-save`) |

What was removed: `hotSwapMainBrowser` no longer backfills tabs by URL after a restart (its old "pass 2"); `reconcile` in the extension does that job and also restores groups, order, pinning and windows. What was added and why it stays: `tab-snapshot.ts` and the extension's snapshot and reconcile code are items 3 to 5; `clearCrashedExitType` is item 2; `scripts/lib/saved-tab-groups.mjs` reads Chrome's saved groups for the item 8 check, which no API exposes; `scripts/e2e-b8-restart-behavior.mjs` and `scripts/lib/fake-browser.mjs` are item 7: scanning the code for ways to end the browser was bypassed 78 ways across three reviews, and a stand-in browser is the only way to run the real restart and deploy paths in CI without a real profile; `MA_BROWSER_ORANGE_PORT` lets `e2e-batch3-tiers.mjs` start its orange browser on a port of its own instead of 19901; `scripts/lib/unit-test.mjs` gives each unit-test run its own temporary folder, because PowerShell `Add-Type` and tsx otherwise left directories in the real `%TEMP%` on every run.

## Not done or not verified

- **Main CI 3 times, the read-only 8-step regression on orange and 22928, and orange's `navigator.webdriver`** (item 9): these belong to review and deploy, after the branch is pushed and merged. Not run.
- **The restart of the real orange browser** (D2, items 3 and 5 on the real profile): at deploy, with the user present. The first start of this version clears the real profile's crash mark, so from then on orange writes `Session_` files again; the snapshot taken before the restart is what protects the tabs that day. On that first restart the newest `Session_` file is still the one from 12-22, so Chromium may reopen those old tabs for a moment before the restore closes them, and today's tabs come back from the snapshot by URL, without their back and forward history.
- **The restart behavior test on GitHub Actions** (item 7): the branch is local only; the test ran on omega and on WIN, and the CI steps are written but have not run.
- **Kill by process name on WIN** (B8r3 RO1/RO2/RO4): not run as a behavior mutant on the real WIN, where `Get-Process chrome | Stop-Process` would end the user's Chrome; the stand-in runs as `chrome.exe` so it would be found in CI, and the grep catches all three forms.
- **Chromium's `/tmp/org.chromium.Chromium.*` folders on omega**: 16 were left on 12-31 between 03:02:38 and 03:04:40 by the e2e runs that ended Chromium with SIGTERM. The user approved removing them if nothing used them: none was held by a process, had a listening socket, or was the target of a running profile's `SingletonSocket` (orange points to `IqCRJX`, magpie to `iR0c0o`, `~/.config/chromium` to `1yEo2P`), so all 16 were deleted. With `Browser.close` and a TMPDIR of their own, the e2e runs of this round added none.
- **Which unclean end set the crash mark on 12-22**: not verified (see above; out of scope per the contract).
- **MCP with both `group` and `noGroup`**: done in `b8c7f30`, as the user decided on 12-31. `browser_open` and `browser_tab_new` now refuse the pair with `bad_request` and send nothing to the daemon, like the CLI with `--group` and `--no-group`; `group` with `noGroup: false` still works. `new-tab-arguments.test.ts` checks both tools (it fails on the old build and passes on the new one); mcp 6/6 and shared 119 pass, 9 skipped, 0 fail, including the error-texts check.
- **Folders earlier runs left in WIN's real `%TEMP%`**: 283 folders with 8-character random names (the kind `Add-Type` makes) were already there before this round. Some come from unit runs before `unit-test.mjs`, but other programs make the same kind, so they were left alone; deleting them is the user's call.
- **WIN e2e**: `e2e-b8-restore.mjs` and the e2e harness start the browser through a `#!/bin/sh` wrapper and do not run on Windows; D3 was checked with the WIN steps listed under item 3 instead.
