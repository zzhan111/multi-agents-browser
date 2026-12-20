# Item 14: one ma-browser skill, matching the real commands

Checked 2026-12-17 on omega and, over ssh, on WIN (zzhan111-work).

## Copies found

| Machine | Path | Now | After deployment |
|---|---|---|---|
| omega | `~/.pi/agent/skills/ma-browser` | link to `~/Projects/multi-agents-browser/skills/ma-browser` | same, written by `scripts/install/skill-links.sh` |
| omega | `~/.claude/skills/ma-browser` | relative link to `../../.pi/agent/skills/ma-browser` | absolute link to the repo skill |
| omega | `~/Projects/pi-config-workbench/agent/skills/ma-browser` | link to the repo skill | same |
| WIN | none (`.pi\agent\skills` holds only alma-*; no `.claude`, no `.agents\skills`) | | junctions `~\.pi\agent\skills\ma-browser` and `~\.config\agents\skills\ma-browser` (Amp) to `D:\ma-browser\skills\ma-browser`, by `scripts/install/skill-links.ps1` over ssh |

Other `SKILL.md` files named ma-browser on omega are review clones under `~/ma-verify/*/repo`, not installed skills. `~/.pi/agent/skills/ma-browser-design` is a separate skill.

WIN agents: pi and Amp are installed and in use. Codex, Gemini and Claude Desktop get nothing (decision 5).

## Examples run against a scratch daemon (headless orange browser, local test page)

Every command in SKILL.md ran and returned what the skill says: open, snapshot (`-i`, `-c`, `-d`, `-s`, `--json`), click, hover, fill, type, check, uncheck, select, upload (ref and selector), press, scroll, get text/url/title, wait (ms, ref, selector), eval, screenshot (auto and path), dialog accept/dismiss, back, forward, refresh, fetch (relative, absolute, `--output`, `--method/--body`, `--headers`), network requests/clear (`--with-body`), console, errors, trace start/status/stop, tab list/new/index/select/claim/release/close, close, cdp list, isolated start/stop with `open --browser` and `tab list --browser`, mode status, site list/search/info and `site arxiv/search`, history domains, `--mcp`.

Fixed in the skill because the real output differed:

- Snapshot format: real output is `button [ref=5] "提交"` (`-c`: `@5 button "提交"`), refs start at 0. SKILL.md and `references/snapshot-refs.md` showed `@1 [button] "提交"` and HTML tag names.
- `open <url> --tab current` fails with `Tab not found: current`; replaced by `--tab <id>`.
- Six adapters in `references/site-system.md` are not in the community library (bbc/headlines, npm/package, producthunt/trending, sogou/wechat, weibo/search, yahoo-finance/stock); removed. The library has 145 adapters on about 50 platforms, not "36 platforms".
- The "接管已有 Chrome" section told agents to have the user start Chrome with `--remote-debugging-port`; replaced by the tier table, isolated instances and the rules (never kill the user's browser, never write CDP scripts).
- MCP config pointed at `node /path/to/dist/mcp.js`; now `ma-browser-mcp` and `ma-browser-mcp --remote win`, and installs say not to use `npm install -g`.

Fixed after review R4b:

- `snapshot -s` is a keyword filter (tag, role, name, xpath, attribute values; case-insensitive), not a CSS scope. SKILL.md, `--help` and the MCP schema now say so; the example is `snapshot -i -s 登录`.
- `upload … --jq '.uploadedFiles'` now prints the filtered data (e2e.mjs asserts it).
- `skill-links.sh` is executable in git (100755).
- Request interception and mock are not claimed: `network route/unroute` are not implemented.

## After thread three merged (main f2dc544), 2026-12-20

`ma-browser --mcp` (item 14-2): initialize answered (`serverInfo` ma-browser 0.14.1, protocol 2025-06-18), tools/list returned 47 tools, and the process stayed up until stdin closed (3 s), no longer exiting after about 90 ms.

`--remote win` against the real WIN, from a scratch BB_BROWSER_HOME, read-only (no WIN tab touched):

```
$ ma-browser remote add win --ssh zzhan111-work
已登记远程 win（ssh zzhan111-work）→ <home>/remotes.json
$ ma-browser remote list
win      ssh zzhan111-work  daemon 127.0.0.1:19824  token <home>/remotes/win.token
$ ma-browser --remote win status        # 616 ms, first call opens the SSH connection
Daemon running: yes … Browsers (1): 19825 connected, default, managed … Tabs (5)
$ ma-browser --remote win tab list      # 107 ms
标签页列表（共 5 个，当前 #-1）：…
$ MA_BROWSER_REMOTE=win ma-browser tab list   # same list
$ ma-browser --remote nope tab list
错误：remote_not_configured: no remote "nope" in <home>/remotes.json … 下一步：ma-browser remote list
$ ma-browser --remote win daemon stop
错误："daemon stop" is not available with --remote win … 下一步：ma-browser --remote win status
```

remotes.json, win.token and the control socket are mode 600. The shared SSH connection closes itself after 300 s idle (thread three's design); SKILL.md now says that instead of "closed right after use", and that `--remote` takes the name immediately after it. The connection was closed with `ssh -O exit` and the scratch home removed.
