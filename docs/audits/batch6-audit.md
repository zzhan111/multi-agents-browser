# Batch 6 audit: ma-browser @ 13dc4c5 (v0.14.4)

**What this is:** the audit list and baseline written before any batch 6 change (contract item 1), then the outcome of each finding and the before/after numbers (item 2). Every finding has a location and the search that proves it; every metric has the command that measured it.

## How to measure

`docs/audits/measure.sh --e2e` prints every metric below. It runs on a clean, installed checkout (`pnpm install --frozen-lockfile && pnpm build` first) with the desktop variables unset:

```bash
env -u DISPLAY -u WAYLAND_DISPLAY -u HYPRLAND_INSTANCE_SIGNATURE docs/audits/measure.sh --e2e
```

| metric | how it is measured (inside measure.sh) |
| --- | --- |
| ts_src_lines | `git ls-files 'packages/*/src/**/*.ts'` without `__tests__`, `wc -l` |
| ts_test_lines | `git ls-files 'packages/*/src/__tests__/*'`, `wc -l` |
| scripts_bin_lines / scripts_count | `git ls-files scripts bin`, `wc -l` / file count |
| docs_md_lines | `git ls-files '*.md'`, `wc -l` |
| tracked_files | `git ls-files \| wc -l` |
| dependencies | entries in dependencies + devDependencies + optional + peer of every tracked package.json |
| cli_commands | top-level `case "<name>": {` branches in `packages/cli/src/index.ts` |
| mcp_tools / mcp_tool_tokens | `listTools()` over stdio against `dist/mcp.js`; tokens = chars/4 of name + description + JSON schema |
| mcp_instr_tokens | chars/4 of the MCP server instructions |
| build_seconds | `pnpm turbo run build --force && pnpm build:release` (no cache) |
| unit_seconds / unit_tests | `pnpm turbo run test --force --concurrency=1`; totals of the `ℹ tests` and `ℹ fail` lines |
| e2e_seconds | `pnpm test:e2e` (headless, every suite) |

## Baseline (before)

| metric | value at 13dc4c5 |
| --- | --- |
| commit (`commit`) | 13dc4c5 |
| TS source lines (`ts_src_lines`) | 23093 |
| TS unit-test lines (`ts_test_lines`) | 10782 |
| scripts/ + bin/ lines (`scripts_bin_lines`) | 9405 |
| Markdown lines (`docs_md_lines`) | 4566 |
| tracked files (`tracked_files`) | 304 |
| scripts/ + bin/ files (`scripts_count`) | 70 |
| declared dependencies (`dependencies`) | 35 |
| CLI commands (`cli_commands`) | 40 |
| MCP tools (`mcp_tools`) | 48 |
| MCP tool tokens (`mcp_tool_tokens`) | 7421  (chars/4 of name+description+schema) |
| MCP instruction tokens (`mcp_instr_tokens`) | 1671  (chars/4 of server instructions) |
| build (`build_seconds`) | 6.5s exit=0 |
| unit tests (`unit_seconds`) | 58.9s exit=0 |
| unit test count (`unit_tests`) | 413 tests, 0 fail |
| headless e2e (`e2e_seconds`) | 561.4s exit=0 |

Measured on omega, 2026-12-30, idle machine. Timings move with load; the contract allows a 10% difference on a rerun.

## Audit list

Kinds: **dead** (code nothing reaches), **stale** (comment or doc that no longer matches the code), **unused** (script or file nothing references), **dup** (the same thing in two places).

| # | kind | file:line | evidence | action |
| --- | --- | --- | --- | --- |
| A1 | dead | packages/cli/src/cdp-discovery.ts:18 | `rg -w isManagedBrowserRunning packages scripts` finds only the definition | delete |
| A2 | dead | packages/cli/src/cdp-discovery.ts:8-10 | re-export of `findBrowserExecutable`; `rg -n "cdp-discovery" packages/cli/src` shows the only importers take `preferredCdpEndpoint` and `preferCdpEndpoint` | delete |
| A3 | dead | packages/daemon/src/__tests__/protocol-drift.test.ts:32 | `DAEMON_ENTRY` is `dist/daemon.js`, which the daemon build never writes (`ls packages/daemon/dist` has `index.js`); all 13 tests print `# Chrome CDP not available` and skip in every run, CI included | delete the file (the contract it meant to check is covered by `contracts.test.ts` and `scripts/e2e.mjs`) |
| A4 | dead | clip.json:1-9 | Pinix Edge Clip manifest (`@pinix/browser`, `main: index.ts`, runtime bun); Pinix was removed in 7fd3ce5, no `index.ts` at the root, `rg clip.json` finds nothing | delete |
| A5 | dead | packages/shared/buildDomTree.js:118, 940-955, 1102 | commented-out code (`// const viewportObserver`, `//   let currentEl`, `// return false`) | delete the commented lines |
| A6 | dead | package.json:72 `globals`; packages/cli/package.json:22 `@types/ws`, :26 `ws` | `rg -F globals` outside package.json/lockfile: 0 hits (eslint.config.mjs never imports it); `rg 'from "ws"' packages/cli/src`: 0 hits | remove the 3 dependencies |
| A7 | dead | packages/daemon/src/__tests__/site-autoheal.test.ts:41,54,66,95; file-upload.test.ts:48 | each run leaves `ma-autoheal-*` (4) and `ma-upload-*` (1) under /tmp: `ls /tmp` on omega showed 80 `ma-autoheal-*` and 20 `ma-upload-*` from 12-28..12-30 | remove the directories at the end of each test |
| A8 | stale | CLAUDE.md:17-58 | "Trace Export" section describes `ExportDialog` in the web panel; `rg -l ExportDialog packages` is empty (web panel removed in 7fd3ce5) | delete the section |
| A9 | stale | CLAUDE.md:75-151 | "线 C" P4 and "MVP 2" sections describe `BindingsPage.jsx`, Tauri, `src-panel/`; `rg -l 'BindingsPage\|tauri\|src-panel' packages` is empty | delete; keep the pointer to docs/vision-and-roadmap-discussion.md |
| A10 | stale | learnings.md:29 (item 15) | says screenshots write to `~/.pinix`; `rg -n pinix packages` is empty | delete the item |
| A11 | stale | packages/cli/src/index.ts:53 | `--help` install text says `npm link`; Linux installs with scripts/install-linux.sh (contract item 6) | rewrite (item 6) |
| A12 | stale | README.md:54-57, README.zh-CN.md:54-57 | Quick Start tells everyone to `npm link`, then says Linux uses install-linux.sh instead | one install path per platform (item 6) |
| A13 | stale | packages/daemon/src/__tests__/harness-scenarios.md:19-66, 146 | `fill --ref … --text`, `wait --ms` are not CLI arguments; line 146 runs `packages/daemon/dist/daemon.js`, which does not exist | rewrite in real CLI syntax (item 14) |
| A14 | stale | eslint.config.mjs:11 | ignores `output/**`; no `output/` directory exists or is written by any script (`rg -n "output/" scripts packages`) | delete the entry |
| A15 | stale | README.md:222, README.zh-CN.md:222 | describe scanning every loopback debugging port by default; item 8 makes scanning opt-in | rewrite (item 8) |
| A16 | unused | docs/system-tray-future.md (467 lines) | design of the Tauri tray app removed in 7fd3ce5; `rg system-tray-future` finds nothing | delete |
| A17 | unused | docs/slack-app-manifest.yaml (67 lines) | Slack manifest for a Hermes bot, not ma-browser; no reference | delete |
| A18 | unused | verification/ (35 files, 3024 lines) | batch 2 and 3 evidence logs; nothing in code, CI, docs or scripts names any of them (`rg --hidden verification/` outside the folder: 0 hits). The evidence is kept in the batch artifacts and in git history | delete the folder |
| A19 | dup | freePort(): packages/cli/src/__tests__/daemon-startup.test.ts:54; packages/daemon/src/__tests__/{background-tabs:97,browser-mode-hotswap:170,command-timeouts:84,daemon-lifecycle:51,http-security:54,tab-guard:86}.test.ts; scripts/{e2e.mjs:21,e2e-lifecycle.mjs:26,driveby-check.mjs:22,windows-ci-smoke.mjs:65} | 12 copies of the same "listen on port 0, close, return the port" helper; `scripts/lib/e2e-sessions-harness.mjs:14` already exports one | scripts import the harness one; daemon tests share one helper file; the CLI test keeps its own (another package, one copy) |
| A20 | dup | .github/workflows/ci.yml:48, 59 | `sudo apt-get update` runs twice in the e2e job | one install step |
| A21 | dup | packages/cli/src/deploy-check.ts:71 `shellQuote`, packages/shared/src/remote.ts:109 `quoteValue`, packages/shared/src/keyboard.ts:103 `shellArg` | three helpers quote a value for a shell command | one exported `shellArg` in shared, used by every action (item 10); deploy-check keeps its PowerShell branch |
| A22 | dup | packages/{cli,daemon,mcp,shared}/tsconfig.json | four near-identical files that only set outDir/rootDir/include over tsconfig.base.json | keep: TypeScript needs one per package for `tsc --noEmit` and tsup's dts; the shared part is already in the base |
| A23 | dup | packages/{cli,mcp}/tsup.config.ts and root tsup.config.ts | each package builds its own dist besides the root bundle | keep: package dists are what the unit tests run (`rg -n "dist/index.js" packages/*/src/__tests__` lists 9 users) |
| A24 | dup | MCP instructions and tool descriptions (packages/mcp/src/index.ts:529-560) | the covered-window and active-tab-click notes appear in the instructions and again in browser_screenshot, browser_click, browser_download | keep: batch 4 item 14 requires each surface to carry them word for word (scripts/e2e-b4-14-docs.mjs checks it) |
| A25 | dup | CLAUDE.md:3 and AGENTS.md:3 | both point to learnings.md; each is read by a different agent | keep |

## Before / after

(Filled in after the changes, with the same commands.)
