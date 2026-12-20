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

## Waiting on thread three

The `--remote win`, `remote add/list`, `download` and `browser_download` lines use the names on `origin/fix/batch3-remote`. They are run against WIN after that branch is in main and this branch is rebased.
