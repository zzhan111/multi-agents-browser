# Batch 7 audit: the orange browser's debugging port

The orange tier now starts its login browser on the fixed port 19901 instead of `--remote-debugging-port=0`, so `navigator.webdriver` is false there again. Contract: https://ampcode.com/artifacts/ma-browser-0509383d-822b-489b-9e2a-1e245923d5e2 (version 2). Base: `v0.14.5` (`368cc81`).

Chromium sets `navigator.webdriver=true` when it starts with `--remote-debugging-port=0`, `--remote-debugging-pipe`, `--enable-automation` or headless, but not with a fixed non-zero port. The live orange on omega ran with port 0 (pid 28538, Chromium's pick 36539), so sign-in pages could tell it apart from a normal browser.

## How to measure

`docs/audits/measure.sh` from batch 6, unchanged, on omega without display variables. It prints each metric with the command that produced it. Unit tests run with `BB_BROWSER_HOME` pointing at a throwaway directory on omega (see "Unit tests read the real home" below); CI has no real home, so it needs nothing.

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

Why the additions cannot be dropped: the constant is the change itself; without the ownership check the fixed port makes tests and second daemons attach to the user's browser; without the restore default the upgrade restart loses tabs; the log reason is item 4.

## Unit tests read the real home (found and fixed)

`MA_BROWSER_NO_LAUNCH=1 makes launchManagedBrowser a no-op` ran without its own `BB_BROWSER_HOME`. On omega the real `~/.bb-browser/browser/orange` marker made it an orange launch, which with this batch's first draft started the real Chromium on the real orange profile (12-30 20:06 EST). Chromium handed the command line to the running orange (pid 28538) and exited; the launcher had already written `cdp-port`/`browser-pid` into the real directory and created `chrome-config/`. Those three were restored or removed at once (cdp-port 36539, browser-pid 28538); 28538 kept running and the daemon stayed connected. The handover probably opened one `chrome://newtab` tab in the real orange, which was left for the user to close. The test now uses a temp home, and the local unit runs in this batch set `BB_BROWSER_HOME` to a throwaway directory.

## The new check (item 6)

`packages/shared/src/__tests__/browser-launcher.test.ts`, "the orange and the default managed browser start without automation flags; only the gray tier may use port 0 and headless". A stand-in browser records its arguments:

- orange, called with port 0: no `--remote-debugging-port=0`, pipe, `--enable-automation` or headless; the port is 19901 (or the next free odd one) and equals `cdp-port`; it restores its session.
- the default managed browser (the WIN tray's): no automation flags; keeps the port it is given; port 0 is refused.
- gray, exempt by name: exactly `--headless=new` and `--remote-debugging-port=0`. It is a throwaway profile nobody signs in to; port 0 gives each instance its own free port and headless keeps it off the user's screen.

Counterexample: changing the argument back to `"--remote-debugging-port=0"` fails the test with `+ actual - expected  + [ '--remote-debugging-port=0' ]  - []`. The orange e2e (`scripts/e2e-batch3-tiers.mjs`) also checks the live command line: fixed odd port ≥ 19901, no `=0`, pipe or `--enable-automation`.

## Before / after

Both columns from `docs/audits/measure.sh` on omega. Timings are from one back-to-back pair (base worktree, then branch); a lone run varied between 42 s and 76 s on this machine, the pair within 0.3 s. The baseline re-measured at 68.2 s against 68.5 s first, within the contract's 10 %.

| metric | before (368cc81) | after (batch 7 code) | change |
| --- | --- | --- | --- |
| TS source lines | 23280 | 23295 | +15 (fixed port, ownership check, port-0 guard, log reason, restore default; minus the port-0 branch) |
| TS test lines | 10623 | 10698 | +75 (the item 6 check and a free-port helper) |
| scripts and bin lines | 10051 | 10055 | +4 (orange e2e asserts the port) |
| unit tests | 408, 0 fail | 409, 0 fail (omega and WIN) | +1 |
| unit test time | 68.2 s | 68.5 s | +0.3 s |
| build | 6.0 s | 6.4 s | +0.4 s |
| dependencies, CLI commands, MCP tools, tool tokens | 32, 40, 48, 7464 | 32, 40, 48, 7464 | 0 |
| headless e2e (omega) | 542 s and 544 s (batch 6 head) | 549 s, 28 suites, 0 fail | about the same |
