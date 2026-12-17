# Batch 3, thread 1: items 1, 2, 3, 8, 16 (orb evidence)

- `e2e-all-branch.txt`: every e2e suite on this branch, including the new `e2e-b3-startup-logs.mjs` (items 1, 2, 3, 8) and `e2e-b3-hints.mjs` (item 16). All pass.
- `e2e-all-origin-main-1eb56f9.txt`: the same suites on origin/main before this branch (baseline). All pass.
- `item16-e2e-on-origin-main-fails.txt`: the item 16 timeout check run against origin/main's build fails on the batch 2 mixed-language hint.
- `item1-mise-sim.txt`: mise with node 26.7.0 (npm link, as on omega), 26.13.0 and latest. Before install, the shim failed with "ma-browser is not provided by the active node@26.15.0". After `scripts/install-linux.sh`: the mise-default shell, `mise exec node@26.13.0`, and a shell with no node on PATH all run `--version`, `status` and `tab list` on the same commit, and MCP through the old `.../node/26.7.0/bin/ma-browser-mcp` path answers `browser_tab_list`.
- `unit-tests.txt`: `pnpm test`.
- Review round 1 (item 16): daemon errors no longer carry the hint or `Run: <action>`; `e2e-b3-hints.mjs` now also covers no-eval, `--with-body` on another session's tab, a failed navigation, `fetch` usage, `site run` 401 (text mode prints one 提示/下一步), `site` text-mode messages, MCP `site_info`/`site_run` for a missing adapter, and a real MCP `unknown_ref`. Run against eb48247's build, it fails on the no-eval hint repeated in the error (CLI and MCP).

Only on omega: a real `systemctl --user enable/restart` and boot start (the orb has no user systemd bus; the e2e fakes systemctl and checks the unit with `systemd-analyze verify`), taking over the real browser, magpie's real MCP config, and status against omega's own origin/main fetch.

Review round 2 (items 2 and 16):
- Item 2: `install-linux.sh` writes the unit as 644 and the wrappers as 755 whatever the umask; `e2e-b3-startup-logs.mjs` installs once under umask 0000 and checks the modes and `systemd-analyze verify`.
- Item 16, the rule: error is English cause only (no Chinese, no advice), hint is Chinese said once and not in the error, action is a command. It lives in one place, `errorInfoProblems` in `packages/shared/src/errors.ts`. Thrown errors that carry recovery go through `hintedError` (or `responseError` to rethrow a daemon failure); every surface turns them into the error shape with `errorInfoOf`.
- `packages/shared/src/__tests__/error-texts.test.ts` parses every source file and checks each literal passed to errorResponse, HintedError, hintedError, usageError, exitJsonError, fail and new Error, and every `error`/`hint`/`action` property, against the rule. On 4a7ec1e it reports 98 violations.
- `e2e-b3-hints.mjs` applies the same rule to every error it triggers at runtime (CLI JSON, CLI text, MCP, connect-only MCP with no daemon), which covers text built at runtime that the scan cannot see. Against 4a7ec1e's build it fails on `Try: ma-browser cdp attach` in the error (CLI) and on the connect-only `site_list` error (MCP).
