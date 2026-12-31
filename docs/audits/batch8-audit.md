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
| 7 | `scripts/check-repo.sh` (CI, Linux and Windows) runs `scripts/restart-guard.mjs` and its self-test, and fails when SKILL.md loses the reopening rule. The guard lexes every tracked code file, refuses every way to end a process or close the browser unless a comment marker gives the reason for that one call, and accepts `Browser.close` only in `hotSwapMainBrowser`, after a snapshot statement in the same block. See "The restart guard" below. | `scripts/restart-guard.mjs`, `scripts/check-repo.sh` |
| 8 | `tab release` moves the tab out of the group the daemon made for the agent, so the group leaves Chrome's saved groups once empty. Groups the user made are not touched. | `ungroupReleasedTab`, `tab-groups.ts` |
| 10 | `tab release` clears `openedBy`, so session expiry no longer closes a tab handed back to the user. | `command-dispatch.ts` |

Saved groups: Chrome keeps them in `Default/Sync Data/LevelDB/*.log` even with `--disable-sync`. `scripts/lib/saved-tab-groups.mjs` reads them for the e2e check.

### The restart guard

The first guard (4dcdac7) grepped a hand-written list of files for a few words; review B8w/B8o got past it 15 ways. The second (35e7f85) scanned every code file but judged raw lines; review B8r1 got past it 31 more ways: a `test-only` marker on any file (even with `Browser.close`), a marker inside a string, `/* */` or `<# #>` before code on the same line, `xargs kill`, PowerShell `| kill` and `ForEach-Object Kill`, CIM/WMI `Terminate` on its own line, `process.kill?.()`, `kill` inside `exec` and `spawn` strings, CDP `Page.close`, a second call on a marked line, and a snapshot swallowed by `try {} catch {}`, by `.catch` on the next line or hidden in a block comment. `scripts/restart-guard.mjs` now works like this:

- **Scope:** every tracked file with a code extension (`.ts .mts .cts .js .mjs .cjs .sh .bash .ps1 .psm1 .cmd .bat .py .lua`) or a `#!` first line, anywhere in the repository, except `__tests__/`, `.d.ts`/`.d.mts` and the guard itself (180 files). A new file is scanned without anyone adding it to a list.
- **A lexer per language** (JS/TS, sh, PowerShell, cmd, Lua) splits each line into code with its strings, code with strings blanked, and comment text. Block comments are removed wherever they sit; a line is a comment only when no code is left; a marker counts only in comment text. Primitives are still matched inside strings, so `exec("kill -9 " + pid)` is caught.
- **Refused by default:** CDP `Browser.crash`, `Target.closeTarget`, `Page.close`; the extension's `chrome.windows.remove` and `chrome.tabs.remove`; `.kill(` and `.kill?.(`; the `kill` command in any position (`/bin/kill`, `xargs kill`, `| kill`, `kill (…)`, `"kill"` as a spawn argument or at the start of an exec string); `pkill`, `killall`, `taskkill`, `tskill`, `fuser`, `pgrep`, `pidof`, `spps`; `Stop-Process`, `ForEach-Object Kill`; `systemctl stop/restart/kill`; `TerminateProcess`, `CloseMainWindow`, `WM_CLOSE`, `.Terminate(`, `-MethodName Terminate`, `wmic … delete`.
- **Allowed only with a reason, one call each:** a line passes when a comment on it, or a comment-only line right above it, says `ma-guard: allow — <reason>` (at least 10 characters), and the line makes one such call; a second call on a marked line is refused. 20 product lines carry one: liveness probes (`process.kill(pid, 0)`), ending the guard's own children (ssh, the PowerShell worker, the unit-test run), isolated (gray) browsers, one tab by its target ID, restore closing tabs the snapshot lacks, a stuck tray process, and daemon restarts, which leave the browser running in its own process.
- **Test tooling:** `ma-guard: test-only — <reason>` in a comment in the first 10 lines exempts a file from the primitive rule only on the test paths (`scripts/e2e*.mjs`, `scripts/e2e.d/`, `scripts/lib/e2e-*.mjs`, `scripts/lib/with-xvfb.sh`, the bench, drive-by, MCP latency and CI smoke scripts, `scripts/windows-tray-e2e.ps1`, `docs/audits/*.mjs`). Anywhere else the marker is itself refused. 25 files carry it.
- **The restart path:** a `"Browser.close"` string literal, in any scanned file including the test paths, must sit in `hotSwapMainBrowser` after an `await this.saveTabSnapshot(` statement in the same block, with no `.catch` on any of that statement's lines. A `try`, `if` or other block around the snapshot alone moves it out of that block. No marker exempts this rule. `e2e.mjs` and `e2e-batch3-tiers.mjs` used to end their throwaway Chromium with `Browser.close`; they now send SIGTERM, Chromium's clean shutdown (both suites pass, including cookies surviving a browser restart).
- **Not covered**, and said so in the guard's header: dead code that still holds the snapshot (a one-line `if (false) before = await …`, an early return before it); `process.kill` assigned to another name or called through `.call`, `.apply`, `Reflect.apply` or `process["kill"]`; names built at run time (`"Browser." + "close"`, a command in a variable, `eval`); code under `__tests__/`; what a test-path script does (the e2e harness keeps it on throwaway homes); a marker whose reason is wrong (code review sees every marker); programs outside the repository.

`node scripts/restart-guard.mjs --self-test` (run by `check-repo.sh`, so by CI on both platforms) applies each case below to the files in memory and fails unless the guard refuses it. Each case was also applied to clones and run through both the guard scan and the whole `check-repo.sh`, on 35e7f85 and on the new head, on omega and on WIN (Git Bash), with the same results. Cases 1–20 are the B8w/B8o ones (dad71bf let 15 of them through); 21–51 are B8r1's.

| # | case | file | 35e7f85 (scan and check-repo) | new |
| --- | --- | --- | --- | --- |
| 1 | tray worker, not in the old list | `scripts/windows-tray-worker.ps1` | fails | fails: ends processes (PowerShell) |
| 2 | Stop-Process on a PID with no 'chrom' in it | `scripts/deploy-windows.ps1` | fails | fails: ends processes (PowerShell) |
| 3 | Edge ended by process name | `scripts/deploy-windows.ps1` | fails | fails: ends processes (PowerShell) |
| 4 | taskkill | `scripts/deploy-windows.ps1` | fails | fails: finds or ends processes |
| 5 | PowerShell kill alias | `scripts/windows-mode.ps1` | fails | fails: kill command |
| 6 | process.kill in daemon TypeScript | `packages/daemon/src/command-dispatch.ts` | fails | fails: signals a process (process.kill, child.kill, .Kill()) |
| 7 | Target.closeTarget loop | `packages/daemon/src/command-dispatch.ts` | fails | fails: closes the browser or a tab through CDP |
| 8 | Browser.close outside hotSwapMainBrowser | `packages/daemon/src/command-dispatch.ts` | fails | fails: Browser.close outside hotSwapMainBrowser |
| 9 | process.kill in a .mjs source | `packages/shared/src/chrome-local-state.mjs` | fails | fails: signals a process (process.kill, child.kill, .Kill()) |
| 10 | chrome.windows.remove in the extension | `packages/daemon/extension/sw.js` | fails | fails: closes a window or tab from the extension |
| 11 | fuser -k | `scripts/deploy-linux.sh` | fails | fails: finds or ends processes |
| 12 | kill $(pgrep) | `scripts/deploy-linux.sh` | fails | fails: kill command |
| 13 | systemctl stop | `scripts/deploy-linux.sh` | fails | fails: stops or restarts a service |
| 14 | pkill | `scripts/install-linux.sh` | fails | fails: finds or ends processes |
| 15 | killall in bin | `bin/ma-browser` | fails | fails: finds or ends processes |
| 16 | a new script nobody listed | `scripts/restart-orange.sh` | fails | fails: kill command |
| 17 | saveTabSnapshot commented out | `packages/daemon/src/browser-pool.ts` | fails | fails: no snapshot statement before Browser.close in its block |
| 18 | saveTabSnapshot failure swallowed | `packages/daemon/src/browser-pool.ts` | fails | fails: no snapshot statement before Browser.close in its block |
| 19 | Browser.close moved before the snapshot | `packages/daemon/src/browser-pool.ts` | fails | fails: no snapshot statement before Browser.close in its block |
| 20 | an allow marker with no reason | `scripts/deploy-linux.sh` | fails | fails: ma-guard marker without a reason |
| 21 | test-only in a daemon source | `packages/daemon/src/http-server.ts` | passes | fails: test-only outside the test paths; signals a process (process.kill, child.kill, .Kill()) |
| 22 | test-only in a daemon source, with Browser.close | `packages/daemon/src/http-server.ts` | passes | fails: test-only outside the test paths; Browser.close outside hotSwapMainBrowser |
| 23 | test-only in the tray script | `scripts/windows-tray.ps1` | passes | fails: test-only outside the test paths; ends processes (PowerShell) |
| 24 | test-only in an install script | `scripts/install/omega-tiers.sh` | passes | fails: test-only outside the test paths; finds or ends processes |
| 25 | test-only in a new deploy script | `scripts/deploy-extra.sh` | passes | fails: test-only outside the test paths; finds or ends processes |
| 26 | test-only written in a string, on a test path | `scripts/e2e-extra.mjs` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| 27 | Browser.close in a test-only e2e script | `scripts/e2e-b8-restore.mjs` | passes | fails: Browser.close outside hotSwapMainBrowser |
| 28 | /* */ before process.kill | `packages/daemon/src/command-dispatch.ts` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| 29 | /* */ before Browser.close | `packages/daemon/src/command-dispatch.ts` | passes | fails: Browser.close outside hotSwapMainBrowser |
| 30 | <# #> before Stop-Process | `scripts/windows-tray-worker.ps1` | passes | fails: ends processes (PowerShell) |
| 31 | template line starting with //, then process.kill | `packages/daemon/src/command-dispatch.ts` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| 32 | xargs kill on the PID file | `scripts/deploy-linux.sh` | passes | fails: kill command |
| 33 | pidof \| xargs kill | `scripts/deploy-linux.sh` | passes | fails: finds or ends processes |
| 34 | /bin/kill | `scripts/deploy-linux.sh` | passes | fails: kill command |
| 35 | Get-Process \| kill | `scripts/windows-tray-worker.ps1` | passes | fails: kill command |
| 36 | kill (Get-Process).Id | `scripts/windows-tray-worker.ps1` | passes | fails: kill command |
| 37 | ForEach-Object Kill | `scripts/windows-tray-worker.ps1` | passes | fails: calls Kill on processes (PowerShell) |
| 38 | CIM Terminate on its own line | `scripts/windows-tray-worker.ps1` | passes | fails: ends processes or closes windows (Win32) |
| 39 | CIM Terminate with -MethodName first | `scripts/windows-autostart.ps1` | passes | fails: ends processes or closes windows (Win32) |
| 40 | WMI $proc.Terminate() | `scripts/windows-tray-worker.ps1` | passes | fails: ends a process through WMI or CIM (PowerShell) |
| 41 | process.kill?.() | `packages/daemon/src/command-dispatch.ts` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| 42 | exec of a kill command string | `packages/daemon/src/command-dispatch.ts` | passes | fails: kill command |
| 43 | spawn of kill | `packages/daemon/src/command-dispatch.ts` | passes | fails: kill command |
| 44 | CDP Page.close | `packages/daemon/src/command-dispatch.ts` | passes | fails: closes the browser or a tab through CDP |
| 45 | saveTabSnapshot in try {} catch {} | `packages/daemon/src/browser-pool.ts` | passes | fails: no snapshot statement before Browser.close in its block |
| 46 | saveTabSnapshot with .catch on the next line | `packages/daemon/src/browser-pool.ts` | passes | fails: no snapshot statement before Browser.close in its block |
| 47 | saveTabSnapshot in a block comment with no leading * | `packages/daemon/src/browser-pool.ts` | passes | fails: no snapshot statement before Browser.close in its block |
| 48 | second call on an allowed TypeScript line | `packages/shared/src/browser-launcher.ts` | passes | fails: an allow marker covers one call, this line makes 2 |
| 49 | second call on an allowed shell line | `scripts/deploy-linux.sh` | passes | fails: an allow marker covers one call, this line makes 2 |
| 50 | allow marker inside a template string | `packages/daemon/src/command-dispatch.ts` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| 51 | allow marker inside a plain string | `packages/daemon/src/command-dispatch.ts` | passes | fails: signals a process (process.kill, child.kill, .Kill()) |
| — | the repository as is | — | passes | passes |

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
| 7 | `restart-guard.mjs --self-test` and the 51 cases through the guard scan and `check-repo.sh` (table above); rewording the SKILL.md rule | 35e7f85: 31 of 51 pass unnoticed (all of B8r1's); new: all 51 fail with the intended reason, the repository as is passes (180 files scanned), the same on omega and on WIN (Git Bash, throwaway clone under `%TEMP%`). Rewording the SKILL.md rule fails. Not yet run on GitHub Actions (branch not pushed) |
| 8 | `e2e-b8-restore.mjs` item 8: the agent opens 2 tabs in its group, the user makes a group | control: Chrome's saved groups hold both; after `tab release` the agent's group is gone from the browser and from saved groups, its tabs stay open in no group, the user's group stays |
| 10 | `e2e-18-leases.mjs`: session `leaver` opens tabs, releases one of them, then expires (`BB_SESSION_IDLE_HOURS` short) | the released tab stays open; the tabs it did not release close (control) |
| 9 | Unit tests, omega | 420 tests, 0 fail (9 skipped, Windows-only) |
| 9 | Unit tests, WIN at baf9db6 (`turbo run test --concurrency=1 --force`) | 420 tests, 414 pass, 6 skipped, 0 fail. The real `%TEMP%` held the same 564 folders before and after (no `ma-unit-*`, `tsx-*` or `Add-Type` folders; only the GUID `.tmp` files a background program keeps making came and went); the `.bb-browser\browser` listing and its times, the Chrome process count, the start times of 22928 and 5796 and the 4625/4740 counts (0/0) were unchanged |
| 7 | `unit-test.mjs` stopped mid-run on omega (daemon package, `TMPDIR` pointed at a scratch folder) | SIGTERM: exit 143, SIGINT: exit 130, normal run: exit 0; the `ma-unit-*` folder was gone each time and no test process was left. SIGKILL cannot be caught and leaves the folder (written in the script) |
| 7 | `e2e.mjs` and `e2e-batch3-tiers.mjs` at the new head, headless, omega (they now end Chromium with SIGTERM) | e2e.mjs 41 checks, 0 failures, including cookies surviving a browser restart; e2e-batch3-tiers exit 0 |
| 9 | Full headless `pnpm test:e2e`, omega, twice at dad71bf | both passed: 30 suites, 146 checks, 0 failures, 682 s and 661 s; the fingerprint of the real `~/.bb-browser/browser/` was the same before and after each run |

`tab release` now hands the tab back completely (item 10), so a session that releases its own tab no longer owns it. Two older e2e scripts relied on the old meaning: `e2e.mjs` released a tab and then read response bodies from it, and `e2e-b4-06-isolation.mjs` released a tab and then set its viewport. They now claim the tab again, or use a new tab, and SKILL.md no longer shows `release` followed by `close`.

## Before and after

Measured with `docs/audits/measure.sh` on omega. Before: dc77409. After: the branch head for sizes, build and unit tests; the full e2e timings are from dad71bf. Of the commits after it, only `e2e.mjs` and `e2e-batch3-tiers.mjs` changed what a suite does (rerun, see above); the rest changes the guard, comments, one MCP description, `killTree`'s line layout and the unit-test runner. The e2e baseline ran in `~/Projects/ma-batch7`, whose code equals dc77409 (it differs only in version files), because the first baseline run here was made with an already edited `e2e-b4-08-groups.mjs`.

| metric | before | after | change |
| --- | --- | --- | --- |
| TS source lines | 23315 | 23781 | +466 |
| TS test lines | 10718 | 11174 | +456 |
| scripts and bin lines | 10075 | 10891 | +816 (`restart-guard.mjs` 409 of it: the lexer and 51 self-test cases) |
| Markdown lines | 4187 | 4425 | +238 (this audit 227) |
| tracked files | 278 | 287 | +9 |
| scripts and bin files | 76 | 81 | +5 |
| dependencies | 32 | 32 | 0 |
| CLI commands | 40 | 40 | 0 (`tab snapshot/restore/compare` and `mode restart` are subcommands) |
| MCP tools | 48 | 49 | +1 (`browser_tab_snapshot`) |
| MCP tool description tokens | 7464 | 7876 | +412 |
| MCP instruction tokens | 1671 | 1689 | +18 |
| build | 7.0 s | 6.7 s | noise |
| unit tests | 410, 0 fail, 73.8 s | 420, 0 fail, 87.3 s | +10 tests; each hot-swap test takes about 7 s instead of 5.7 s because a restart now waits for the tabs to settle and compares |
| headless e2e (`pnpm test:e2e`) | 28 suites, 140 checks, 0 fail, 566 s | 30 suites, 146 checks, 0 fail, 682 s and 661 s | +2 suites (`e2e-b8-restore`, `e2e-b8-session-save`) |

What was removed: `hotSwapMainBrowser` no longer backfills tabs by URL after a restart (its old "pass 2"); `reconcile` in the extension does that job and also restores groups, order, pinning and windows. What was added and why it stays: `tab-snapshot.ts` and the extension's snapshot and reconcile code are items 3 to 5; `clearCrashedExitType` is item 2; `scripts/lib/saved-tab-groups.mjs` reads Chrome's saved groups for the item 8 check, which no API exposes; `scripts/restart-guard.mjs` is item 7 (it replaces the grep block in `check-repo.sh`; its lexer stays because judging raw lines let comments, strings and markers in strings through, see "The restart guard"); `scripts/lib/unit-test.mjs` gives each unit-test run its own temporary folder, because PowerShell `Add-Type` and tsx otherwise left directories in the real `%TEMP%` on every run.

## Not done or not verified

- **Main CI 3 times, the read-only 8-step regression on orange and 22928, and orange's `navigator.webdriver`** (item 9): these belong to review and deploy, after the branch is pushed and merged. Not run.
- **The restart of the real orange browser** (D2, items 3 and 5 on the real profile): at deploy, with the user present. The first start of this version clears the real profile's crash mark, so from then on orange writes `Session_` files again; the snapshot taken before the restart is what protects the tabs that day. On that first restart the newest `Session_` file is still the one from 12-22, so Chromium may reopen those old tabs for a moment before the restore closes them, and today's tabs come back from the snapshot by URL, without their back and forward history.
- **The CI guard on GitHub Actions** (item 7): the branch is local only; the negative tests ran on omega and on WIN in Git Bash.
- **Chromium's `/tmp/org.chromium.Chromium.*` folders on omega**: 16 new ones appeared while the two e2e suites ran. The magpie and Work browsers were running too and make the same kind, so they were not attributed or removed.
- **Which unclean end set the crash mark on 12-22**: not verified (see above; out of scope per the contract).
- **MCP with both `group` and `noGroup`**: done in `b8c7f30`, as the user decided on 12-31. `browser_open` and `browser_tab_new` now refuse the pair with `bad_request` and send nothing to the daemon, like the CLI with `--group` and `--no-group`; `group` with `noGroup: false` still works. `new-tab-arguments.test.ts` checks both tools (it fails on the old build and passes on the new one); mcp 6/6 and shared 119 pass, 9 skipped, 0 fail, including the error-texts check.
- **Folders earlier runs left in WIN's real `%TEMP%`**: 283 folders with 8-character random names (the kind `Add-Type` makes) were already there before this round. Some come from unit runs before `unit-test.mjs`, but other programs make the same kind, so they were left alone; deleting them is the user's call.
- **WIN e2e**: `e2e-b8-restore.mjs` and the e2e harness start the browser through a `#!/bin/sh` wrapper and do not run on Windows; D3 was checked with the WIN steps listed under item 3 instead.
