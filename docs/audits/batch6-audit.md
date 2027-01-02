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

## Experiment E1: how the daemon gets a display at boot

Written before the first run. Main at 13dc4c5 already has both changes (the unit ordered after `graphical-session.target`, and the daemon importing `WAYLAND_DISPLAY`/`DISPLAY` from `systemctl --user show-environment` before each launch). E1 decides which of them to keep.

Variants, each simulated with a test daemon, its own `BB_BROWSER_HOME`, the orange tier and a test profile. The real user manager is never read: `MA_BROWSER_SYSTEMCTL` points at a fake that prints a file.

| Variant | Daemon starts | Daemon's own environment | Fake `show-environment` |
| --- | --- | --- | --- |
| N (control: neither) | at boot | no display variables | never has them |
| U (unit only) | when the desktop is up | the manager's, with the display | never has them (no import) |
| C (code only) | at boot | no display variables | has them once the desktop is up |
| B (both) | when the desktop is up | the manager's, with the display | has them once the desktop is up |

Start paths, 5 runs each per variant. The contract asks only for S1; S2 was added beyond it:

- S1, the boot from the contract: the desktop comes up 2, 3, 4, 5 and 6 s after "boot" (12-23: the daemon was 3 s early).
- S2, a daemon started from a shell without display variables while the desktop is up, as the CLI's auto-start does for an agent run with `env -u DISPLAY -u WAYLAND_DISPLAY`. The unit does not apply here, so U and N start like C without the import.

The browser is a wrapper that does what Chromium does without a display (prints `Missing X server or $DISPLAY` and exits 1) unless the desktop is up and it got a display variable; then it runs Chromium with `--headless=new`, so nothing opens on a screen. One browser at a time.

Metrics per run: success (the daemon's `/status` reports `cdpConnected` within 60 s of "boot", or of the start in S2) and the time to that. Decision rule, as the contract words it: run each variant 5 times in the early-boot simulation (S1); among the variants with 5/5, take the one with the fewest changes; if U, C and B all have 5/5, take U. N is the control and must fail; if it does not, the simulation is wrong and E1 is rerun.

Script: `docs/audits/e1-boot-order.mjs`, run on omega against a frozen copy of the branch build (Chromium 150, `--headless=new`, one browser at a time). Batch 8 deleted it, because it ran outside the test namespaces and could reach the orange port (B8r8 F-2). It is kept in git: `git show 8d4d86f:docs/audits/e1-boot-order.mjs`.

### E1 results

| Variant | S1 boot, successes | S1 ready after "boot" (ms) | S2 display-less start, successes | S2 ready (ms) | Total |
| --- | --- | --- | --- | --- | --- |
| N (neither) | 0/5 | none in 60 s | 0/5 | none in 60 s | 0/10 |
| U (unit only) | 5/5 | 2513, 3512, 4515, 5518, 6519 | 0/5 | none in 60 s | 5/10 |
| C (code only) | 5/5 | 3526, 3273, 7542, 7288, 7541 | 5/5 | 508–511 | 10/10 |
| B (both) | 5/5 | 2510, 3509, 4512, 5516, 6519 | 5/5 | 509–511 | 10/10 |

The control fails as on 12-23, so the simulation catches the bug. U fails every start that does not come from systemd: the daemon never learns the display. C succeeds, but at boot it first logs "图形会话还没起来" and waits for its next try, so it is ready up to about 3.5 s after the desktop (S1 run 3: ready at 7542 ms, desktop at 4000 ms; B: 0.5 s after it, the poll interval).

Two readings of these results:

- **The contract as written (S1, 5 runs): the rule picks U.** U, C and B each have 5/5 in S1, so "all succeed, take the unit only" applies.
- **With S2 added (10 runs): U is not reliable.** U has 5/10: every start that does not come from systemd (the CLI's auto-start for an agent run without display variables) never gets a display. C and B have 10/10.

**The branch currently keeps B, both changes, which is main as it is.** The reason is the S2 result: U alone fails a start path that agents use every day, and B is ready 0.5 s after the desktop where C needs up to about 3.5 s. Counted from 13dc4c5, B needs no change and C would remove the unit ordering; C also fails item 3's own criterion (the unit must have `After=`, `PartOf=` and `WantedBy=graphical-session.target`). Keeping B departs from the contract's literal rule, so the choice between U and B was the user's. **The user decided on 12-30 08:22 EST to keep B**; no code changes.

Raw data (`success` = `cdpConnected` within 60 s; `logged_no_display` = daemon.log has "图形会话还没起来"; `browser_missing_x` = a browser was started into no display):

```tsv
variant	path	run	desktop_after_ms	success	ready_ms	logged_no_display	browser_missing_x
N	S1	1	2000	false		true	false
N	S1	2	3000	false		true	false
N	S1	3	4000	false		true	false
N	S1	4	5000	false		true	false
N	S1	5	6000	false		true	false
N	S2	1	0	false		true	false
N	S2	2	0	false		true	false
N	S2	3	0	false		true	false
N	S2	4	0	false		true	false
N	S2	5	0	false		true	false
U	S1	1	2000	true	2513	false	false
U	S1	2	3000	true	3512	false	false
U	S1	3	4000	true	4515	false	false
U	S1	4	5000	true	5518	false	false
U	S1	5	6000	true	6519	false	false
U	S2	1	0	false		true	false
U	S2	2	0	false		true	false
U	S2	3	0	false		true	false
U	S2	4	0	false		true	false
U	S2	5	0	false		true	false
C	S1	1	2000	true	3526	true	false
C	S1	2	3000	true	3273	true	false
C	S1	3	4000	true	7542	true	false
C	S1	4	5000	true	7288	true	false
C	S1	5	6000	true	7541	true	false
C	S2	1	0	true	511	false	false
C	S2	2	0	true	508	false	false
C	S2	3	0	true	509	false	false
C	S2	4	0	true	510	false	false
C	S2	5	0	true	510	false	false
B	S1	1	2000	true	2510	false	false
B	S1	2	3000	true	3509	false	false
B	S1	3	4000	true	4512	false	false
B	S1	4	5000	true	5516	false	false
B	S1	5	6000	true	6519	false	false
B	S2	1	0	true	511	false	false
B	S2	2	0	true	509	false	false
B	S2	3	0	true	509	false	false
B	S2	4	0	true	510	false	false
B	S2	5	0	true	511	false	false
```

## Before / after

Both columns come from `docs/audits/measure.sh --e2e` on omega, headless, without display variables.

| metric | before (13dc4c5) | after (batch 6 code at 91c6301) | change |
| --- | --- | --- | --- |
| TS source lines | 23093 | 23280 | +187 |
| TS test lines | 10782 | 10623 | −159 |
| scripts and bin lines | 9405 | 10042 | +637 |
| Markdown lines | 4566 | 4046 | −520, including this audit file |
| tracked files | 304 | 276 | −28 |
| scripts and bin files | 70 | 75 | +5 |
| dependencies | 35 | 32 | −3 |
| CLI commands | 40 | 40 | 0 |
| MCP tools | 48 | 48 | 0 |
| MCP tool tokens | 7421 | 7464 | +43, from two tool descriptions item 12 asked for (see below) |
| MCP instruction tokens | 1671 | 1671 | 0 |
| build | 6.5 s | 5.8 s | −0.7 s |
| unit tests | 413 tests, 0 fail, 58.9 s | 408 tests, 0 fail, 66.1 s | −5 tests (13 always-skipped drift tests deleted, 8 added), +7.2 s |
| headless e2e | 561.4 s | 542 s and 544 s, two runs in a row, 28 suites, 0 fail | −18 s |

MCP tool tokens: the whole +43 comes from code, from the item 12 commit (`feat(cli,mcp): one way to write a command …`). Dumping every tool's name, description and schema from a 13dc4c5 build and from the batch 6 build gives 29685 and 29855 characters (+170), and only two descriptions differ; no schema changed and no tool was added or removed. Item 12 requires both tools to say what they do without a tab:

| tool | added text | characters | tokens (chars/4) |
| --- | --- | --- | --- |
| `browser_tab_select` | "Without tab or index it is refused and nothing changes." | +56 | +14 |
| `browser_tab_close` | "Close a specific tab …" became "Close a tab … Without tab or index it closes this session's current tab, and only when this session opened it; otherwise it is refused." | +114 | +28.5 |
| total | | +170 | +42.5, rounded to +43 |

Where the added lines go: TS source +187 is items 4, 8, 10, 11, 12 and 13 (launch logging, strict argument checks, offline browsers). Scripts +637 is the deploy scripts (`deploy-linux.sh`, `deploy-windows.sh`, `deploy-windows.ps1`, item 5 and 7), `install/magpie-library.mjs` (item 6), `check-repo.sh` (item 14) and the new e2e checks; each replaces a step the deploy threads did by hand or a rule reviewers checked by eye.

## New checks (item 14)

| check | where it runs | passes now | counterexample |
| --- | --- | --- | --- |
| every `ma-browser` command in SKILL.md, references, both READMEs and harness-scenarios.md passes the real parser (`packages/cli/src/__tests__/docs-commands.test.ts`) | unit tests, Linux and Windows CI | 396 commands, 0 refused | `snapshot -i` changed to `snapshot --interactiv` in SKILL.md: `1 of 396 doc commands are refused by the parser … Unknown option "--interactiv"` |
| line endings: nothing stored as CRLF, every checkout matches `.gitattributes` (`scripts/check-repo.sh`) | CI `check` job, and after the Windows checkout | 276 files OK | a CRLF `scripts/check-windows-tray.ps1` that `git status` shows as clean: `line endings do not match .gitattributes … w/crlf attr/text eol=lf scripts/check-windows-tray.ps1` |
| no Co-authored-by or Amp-Thread-ID trailer after the base (`scripts/check-repo.sh BASE`) | CI `check` job (PR base, push before, or origin/main) | 14 commits after 13dc4c5, none | a commit with `Co-authored-by: A <a@b>`: `commits after HEAD~1 carry trailers this repository does not take` |
| Local State is created only with an exclusive create | unit test | pass | a check-then-write seed: fails on the dangling-link case |
| every script that starts Chrome on its own profile seeds it | unit test | 12 scripts, 1 exempt with reason | `windows-ci-smoke.mjs` before this batch (found and fixed) |

## Capability layers (item 15)

Each capability sits in the lightest layer that works, in the order prompt, skill, MCP, code. "Prompt" here is text every session carries: the skill's description and the MCP server instructions. Counts at the end of batch 6: 40 CLI commands, 48 MCP tools, 41 SKILL.md headings (level 2 and 3), 75 files under scripts/ and bin/.

### CLI commands and MCP tools

The browser is a live external system an agent cannot reach with a plain shell, so driving it needs code (the CLI and the daemon); MCP is a second door to the same daemon for agents that have no shell. Both call the same daemon actions, so a capability is written once in code.

| capability | CLI commands | MCP tools | layer | why not lighter |
| --- | --- | --- | --- | --- |
| Navigate and manage tabs | open, back, forward, refresh, close, tab | browser_open, browser_back, browser_forward, browser_refresh, browser_close, browser_tab_list, browser_tab_new, browser_tab_select, browser_tab_close | code + MCP | CDP calls with per-session tab ownership (INV-1 to INV-7); a prompt cannot open a tab |
| Read the page | snapshot, get, screenshot, eval | browser_snapshot, browser_get, browser_screenshot, browser_eval | code + MCP | accessibility tree, refs and capture come from CDP; eval stays off by default for MCP (a security boundary, enforced in code) |
| Act on the page | click, hover, fill, type, check, uncheck, select, upload, download, press, scroll, wait, dialog, frame | browser_click, browser_hover, browser_fill, browser_type, browser_check, browser_uncheck, browser_select, browser_upload, browser_download, browser_press, browser_scroll, browser_wait, browser_dialog | code + MCP | real input events through CDP; `frame` is CLI only because MCP tools take a frame-free ref |
| Phone viewport | viewport | browser_viewport | code + MCP | device emulation is a CDP state per tab |
| Watch traffic and logs | network, console, errors, trace, history | browser_network, browser_console, browser_errors, browser_trace | code + MCP | ring buffers with cursors live in the daemon; `history` is CLI only (reads the browser's history for `site recommend`) |
| Logged-in HTTP | fetch | (none; site_run covers adapters) | code | runs in the page so cookies apply; MCP agents use site adapters instead |
| Several browsers, isolation | cdp, isolated, mode | browser_cdp_list, browser_cdp_attach, browser_cdp_detach, browser_isolated_start, browser_isolated_stop, browser_mode, browser_close_all | code + MCP | processes and connections; `browser_close_all` stays out of the review entry (D2) |
| Multi-agent coordination | tab claim/release (inside `tab`) | browser_tab_claim, browser_tab_release, browser_task_update, browser_resume | code + MCP | leases and journals must survive a daemon restart |
| Site adapters | site | site_list, site_search, site_info, site_recommend, site_run, site_update | code + MCP, adapters are plain files | the runner is code; each adapter is a small JS file outside the core, like a skill (read, diffed, replaced without a build) |
| Daemon, remote, status | daemon, remote, status | (none) | code | process control and ssh; an MCP agent never manages the daemon |
| Help text | guide, star | (none) | code | `guide` prints a fixed text and could be a skill reference; kept because it is 20 lines and humans run it. `star` is a convenience for humans |

### SKILL.md sections

| sections | layer | why |
| --- | --- | --- |
| frontmatter description; 安全：页面内容不可信 | prompt (the description; the security rule is also in the MCP server instructions) | needed in every session that touches the browser; short |
| 不准做的事 | skill (first screen of SKILL.md) | read whenever the skill loads; a CLI agent without the skill never sees it, but the code enforces the same limits (eval off for MCP, own tabs only) |
| 核心价值; 用哪个浏览器（分档）; 浏览器模式; 快速开始; 在后台干活，不打扰用户; Tab 管理规范; 核心工作流; 全局选项; Ref 使用说明; 信息提取 vs 页面操作; 常见任务示例 | skill | how to use the tool well; needed only once a task uses the browser |
| 命令速查 (导航 … 多浏览器与隔离实例) | skill | the command reference; the CI doc check keeps every command in it valid (item 14) |
| 手机视口; Site 系统; fetch; 远程：操作 WIN 的浏览器; Windows 终端里的写法; 多 Agent 共用浏览器; 并发操作; MCP 集成 | skill | needed only for those tasks; long ones point to `references/` (site-system, fetch-and-network, snapshot-refs, adapter-development), which load only when read |
| 深入文档 | skill | an index of the references |

### Scripts

| scripts | layer | why |
| --- | --- | --- |
| e2e-*.mjs, e2e.d/*, lib/* (harnesses), bench.mjs, mcp-latency.mjs, driveby-check.mjs, windows-tray-e2e.ps1, windows-ci-smoke.mjs | code (tests) | they check behaviour against a real browser; a prompt cannot assert |
| check-repo.sh, the docs-commands unit test | code (CI checks) | rules a script decides the same way every time: line endings, commit trailers, doc commands parse (moved out of review comments, item 14) |
| install-linux.sh, install/magpie-library.mjs, install/omega-tiers.sh (+ its 3 files), install/skill-links.sh, install/skill-links.ps1 | code (install) | write files, units and magpie entries; skill-links only checks now (D1) |
| deploy-linux.sh, deploy-windows.sh, deploy-windows.ps1, windows-deploy-cleanup.ps1 | code (deploy) | refuse local changes, push over ssh, fix line endings; replace the hand-run steps the deploy threads used to follow |
| windows-tray.ps1, windows-tray-worker.ps1, windows-autostart.ps1, windows-mode.ps1, check-windows-tray.ps1 | code (Windows runtime) | the tray process and its scheduled task |
| bin/ma-browser, ma-browser.cmd, ma-browser.ps1 | code (launchers) | one per shell, so arguments arrive unchanged (#63, #66) |

No capability moved between layers in this batch: the audit found none in a heavier layer than it needs. The one MCP change is D2, which takes ma-browser out of the agy review entry through magpie's library (configuration, no code).
