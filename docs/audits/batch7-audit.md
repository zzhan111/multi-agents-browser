# Batch 7 audit: the orange browser's debugging port

The orange tier now starts its login browser on the fixed port 19901 instead of `--remote-debugging-port=0`, so `navigator.webdriver` is false there again. Contract: https://ampcode.com/artifacts/ma-browser-0509383d-822b-489b-9e2a-1e245923d5e2 (version 2). Base: `v0.14.5` (`368cc81`).

Chromium sets `navigator.webdriver=true` when it starts with `--remote-debugging-port=0`, `--remote-debugging-pipe`, `--enable-automation` or headless, but not with a fixed non-zero port. The live orange on omega ran with port 0 (pid 28538, Chromium's pick 36539), so sign-in pages could tell it apart from a normal browser.

## How to measure

`docs/audits/measure.sh` from batch 6, unchanged, on omega without display variables. It prints each metric with the command that produced it. Every unit-test process now gets a throwaway `BB_BROWSER_HOME` by itself (see "Unit tests read the real home" below), so nothing needs to be set around the command.

## Baseline (before, 368cc81)

| metric | value |
| --- | --- |
| TS source lines (`ts_src_lines`) | 23280 |
| TS test lines (`ts_test_lines`) | 10623 |
| scripts and bin lines | 10051 |
| unit tests | 408 tests, 0 fail |
| unit test time (`turbo run test --force`) | 68.5 s |
| build | 6.7 s |

## Where each browser's launch arguments and port come from (at 368cc81)

All three go through `packages/shared/src/browser-launcher.ts`; the daemon chooses the port.

| browser | port source | launch arguments |
| --- | --- | --- |
| orange (omega, `~/.bb-browser/browser/orange` marker) | `packages/daemon/src/index.ts:250` `launchPort: orange ? 0 : options.cdpPort`; `browser-launcher.ts:307` `anyPort = port === 0` skips the probe (311) and the free-port check (351); Chromium picks the port, written to `cdp-port` only after its announcement (421, 429) | `browser-launcher.ts:375-401`: `--remote-debugging-port=0` (381), headed unless the mode is headless (`--headless=new`, 341 and 376), `--class=ma-browser-orange` |
| WIN managed (tray, `MA_BROWSER_TRAY_MANAGED=1`, Chrome 27320) | `packages/daemon/src/index.ts:54` and 94: `DEFAULT_CDP_PORT = 19825`, or `--cdp-port`; a taken port falls back to the next free odd one (351) | same array; Windows "headless" is the stealth window (`--window-position=-32000,-32000`, 377-379), not `--headless`, unless `MA_BROWSER_NATIVE_HEADLESS=1` or `mode headless --native` |
| gray (`isolated start`) | `browser-launcher.ts:589` `--remote-debugging-port=0`, a fresh temp profile per instance | `browser-launcher.ts:587-601`: `--headless=new` unless `headed` (588) |

## Every path that produces port 0, a pipe, `--enable-automation` or headless (at 368cc81)

| flag | path | who | status after batch 7 |
| --- | --- | --- | --- |
| port 0 | `packages/daemon/src/index.ts:250` → `browser-launcher.ts:307`, 381 | orange default launch | removed: fixed 19901 |
| port 0 | `packages/daemon/src/browser-pool.ts:1816` `launcher(previousPort, …)` on a Linux `mode` switch | orange restart | previousPort was Chromium's pick; the launcher now overrides it with 19901 in the orange tier |
| port 0 | `browser-launcher.ts:589` | gray | kept, exempt (below) |
| port 0 | `packages/shared/src/__tests__/browser-launcher.test.ts:109-140`, `chrome-local-state.test.ts:93`, 103 | unit tests with a stand-in browser | replaced with real ports; `launchManagedBrowser(0)` now throws outside the orange tier |
| `--headless=new` | `browser-launcher.ts:341`, 376: managed browser in headless mode on Linux (`mode headless`, `MA_BROWSER_HEADLESS=1`, persisted `mode.json`), or on Windows with `--native` / `MA_BROWSER_NATIVE_HEADLESS=1` | orange or WIN managed, only when someone asks for headless | unchanged: out of scope (D1). omega's orange runs headed; 27320 uses the stealth window. Switching orange to headless brings `webdriver=true` back for as long as it stays headless |
| `--headless=new` | `browser-launcher.ts:588` | gray | kept, exempt |
| `--headless=new` | e2e scripts (`scripts/e2e*.mjs`, `scripts/lib/e2e-sessions-harness.mjs:69`, `driveby-check.mjs`, `bench.mjs`, `windows-ci-smoke.mjs`, `windows-tray-e2e.ps1:178`) | test browsers on temp profiles | not product code; unchanged |
| `--remote-debugging-pipe` | none (`rg` over the repository: 0 matches) | — | — |
| `--enable-automation` | none (`rg` over the repository: 0 matches) | — | — |

## The fixed port: 19901

- Not 19825: WIN's Chrome 27320 uses it, and on omega the user's own browser held it before the orange tier.
- Outside 19825-19865, the odd ports that discovery scans (`packages/shared/src/cdp-discovery.ts:209`), so a scan never mistakes orange for a user browser.
- Below Linux's ephemeral range (32768-60999 on omega), so a random outgoing connection never holds it.
- Not in use on omega (`ss -ltn` on 12-30: nothing on 19900-19910) and not a well-known service.
- Odd, like 19825: when it is taken, the existing fallback tries 19903, 19905 … and logs why.

## What changed

All in `packages/shared/src/browser-launcher.ts` unless noted.

- `ORANGE_CDP_PORT = 19901`. In the orange tier `launchManagedBrowser` uses it whatever port the caller passes, so the daemon's first launch and the Linux mode-switch restart agree. The daemon passes it too (`packages/daemon/src/index.ts:251`), which keeps its "is this endpoint usable" check on the right port.
- Removed: the `anyPort` (port 0) branch in three places. A managed launch with port 0 now throws `RangeError`; only the gray tier uses port 0.
- The orange tier no longer adopts a debuggable browser it finds on its port unless it is its own (the `debugger-url` it recorded). Before, port 0 skipped that probe; with a fixed port, a test daemon in the orange tier would otherwise drive the user's real orange once that holds 19901.
- A taken port is logged with its holder: `port 19901 is occupied (by another process)` or `(by a debuggable browser that is not this managed browser); using 19903 instead`.
- The orange tier restores its last session on every start (`--restore-last-session`), not only once `mode.json` exists. omega's orange has no `mode.json`, so a restart used to open `about:blank` and lose its tabs, which item 5 forbids.
- The argument list moved into `managedBrowserArgs()`, a pure function with the platform as a parameter, so one test checks the Linux and the Windows stealth arguments on any machine (item 6).

## Side effect of restoring the session

After the browser is killed hard (SIGKILL), `--restore-last-session` also brings back the page that hung it, so every restart hangs again on that page. No new mechanism for it in this batch. The way out is to start the daemon once with `MA_BROWSER_RESTORE_SESSION=0`, which opens `about:blank` instead of the old tabs; on omega `systemctl --user set-environment MA_BROWSER_RESTORE_SESSION=0`, `systemctl --user restart ma-browser-daemon`, and `systemctl --user unset-environment MA_BROWSER_RESTORE_SESSION` afterwards. SKILL.md has the same steps under 故障排查, as something the agent tells the user to do.

Why the additions cannot be dropped: the constant is the change itself; without the ownership check the fixed port makes tests and second daemons attach to the user's browser; without the restore default the upgrade restart loses tabs; the log reason is item 4.

## Unit tests read the real home (found and fixed)

`MA_BROWSER_NO_LAUNCH=1 makes launchManagedBrowser a no-op` ran without its own `BB_BROWSER_HOME`. On omega the real `~/.bb-browser/browser/orange` marker made it an orange launch, which with this batch's first draft started the real Chromium on the real orange profile (12-30 20:06 EST). Chromium handed the command line to the running orange (pid 28538) and exited; the launcher had already written `cdp-port`/`browser-pid` into the real directory and created `chrome-config/`. Those three were restored or removed at once (cdp-port 36539, browser-pid 28538); 28538 kept running and the daemon stayed connected. The handover probably opened one `chrome://newtab` tab in the real orange, which was left for the user to close.

Setting `BB_BROWSER_HOME` around `pnpm test` did not protect anything afterwards: `turbo.json` runs tasks in strict env mode, which drops `BB_BROWSER_HOME`, `TMPDIR`, `XDG_CONFIG_HOME` and `MA_BROWSER_NO_LAUNCH` before the tests start. Two fixes:

- `turbo.json` passes these four through to the `test` task (`passThroughEnv`; they do not change the cache key).
- `scripts/lib/test-home.mjs` is preloaded into every unit-test process (`tsx --import` in each package's `test` script). Without `BB_BROWSER_HOME` the run gets a fresh temporary home, removed when the runner exits; `BB_BROWSER_HOME` set to the real `~/.bb-browser` fails before any test starts (`unit tests refuse BB_BROWSER_HOME=/home/omega/.bb-browser: that is the real ma-browser home`). Test files inherit the runner's home, and `DAEMON_DIR`, the fallback when a test deletes the variable, is read from it at import time, so no test can reach the real home.

Check: the full unit suite run twice on omega, once with an outer `BB_BROWSER_HOME` and once with none, left `~/.bb-browser/browser/` the same (file list, and the hashes of `browser-pid`, `cdp-port`, `debugger-url` and `orange`; `profile/` belongs to the running browser and is not compared). A passing run leaves no `ma-test-home-*` on omega or WIN. A run that turbo stops part-way (one package fails, the others are killed) skips their exit handlers and can leave an empty `ma-test-home-*` and a test daemon behind; that happened once on WIN in the negative check above and was cleaned by hand.

The test that started it now also uses a temporary home of its own.

## The new check (item 6)

Two tests in `packages/shared/src/__tests__/browser-launcher.test.ts`:

- "the managed browser's command line has a fixed port and no automation flags, on Linux and in each Windows mode" runs on every platform. It builds the argument list with `managedBrowserArgs()` for linux, win32 and darwin, headed and headless, with and without session restore, and fails on port 0, a pipe, `--enable-automation` or headless; native headless must add exactly `--headless=new`. It covers the Windows stealth branch on Linux CI too, which the launcher itself only takes on win32.
- "the orange and the default managed browser start without automation flags; only the gray tier may use port 0 and headless" runs the real launcher against a stand-in browser that records its arguments:

- orange, called with port 0: no `--remote-debugging-port=0`, pipe, `--enable-automation` or headless; the port is 19901 (or the next free odd one) and equals `cdp-port`; it restores its session.
- the default managed browser (the WIN tray's): no automation flags; keeps the port it is given; port 0 is refused.
- gray, exempt by name: exactly `--headless=new` and `--remote-debugging-port=0`. It is a throwaway profile nobody signs in to; port 0 gives each instance its own free port and headless keeps it off the user's screen.

Skipped on Windows: the launcher test above, 1 of the 2 new tests, because its stand-in browser is a shell script and Windows cannot spawn a script as an executable; the argument list it would check is covered there by the first test. The WIN unit run (`cmd /c pnpm.cmd test`) skips 5 tests in all, every one in `@ma-browser/shared` and every one for the same reason, a shell-script stand-in or a POSIX-only path: this launcher test, "a browser that ends before its port opens …", "both launchers have Local State in place …", "without a display the user manager is asked again …" and "bin/ma-browser runs the CLI next to it …" (#66). The first four existed before this batch.

Counterexamples: changing the port argument back to `"--remote-debugging-port=0"` fails both tests on Linux (`+ [ '--remote-debugging-port=0' ]  - []`). Putting `"--remote-debugging-port=0"` into the Windows stealth branch only fails the first test on Linux (`win32 headed restore=false: …  + [ '--remote-debugging-port=0' ]`) and fails the WIN unit run too (`@ma-browser/shared:test: ✖ the managed browser's command line has a fixed port and no automation flags … win32 headed restore=false: … + [ '--remote-debugging-port=0' ]`, `ℹ fail 1`, exit 1). CI's `windows` job runs the same unit tests (`turbo run test --concurrency=1` on windows-latest), and the Linux `check` job now fails on it too; neither was triggered with the broken code, since the branch is not pushed before review. The orange e2e (`scripts/e2e-batch3-tiers.mjs`) also checks the live command line: fixed odd port ≥ 19901, no `=0`, pipe or `--enable-automation`.

## Before / after

Both columns from `docs/audits/measure.sh` on omega. Timings are from one back-to-back pair (base worktree, then branch); a lone run varied between 42 s and 76 s on this machine, the pair within 0.3 s. The baseline re-measured at 68.2 s against 68.5 s first, within the contract's 10 %. Timings are from 57d2714; the later commit only adds a test that takes under 3 ms and the test-home preload.

| metric | before (368cc81) | after (batch 7 code) | change |
| --- | --- | --- | --- |
| TS source lines | 23280 | 23315 | +35 (fixed port, ownership check, port-0 guard, log reason, restore default, the argument builder's signature; minus the port-0 branch) |
| TS test lines | 10623 | 10718 | +95 (the two item 6 tests and a free-port helper) |
| scripts and bin lines | 10051 | 10075 | +24 (orange e2e asserts the port; `scripts/lib/test-home.mjs`) |
| unit tests | 408, 0 fail | 410, 0 fail (omega 9 skipped, WIN 5 skipped) | +2 |
| unit test time | 68.2 s | 68.5 s | +0.3 s |
| build | 6.0 s | 6.4 s | +0.4 s |
| dependencies, CLI commands, MCP tools, tool tokens | 32, 40, 48, 7464 | 32, 40, 48, 7464 | 0 |
| headless e2e (omega) | 542 s and 544 s (batch 6 head) | 549 s, 28 suites, 0 fail | about the same |
