# Item 13: workflows that used the Work browser's login through ma

Collected 2026-12-17, read-only, from ~/Projects/ma-research/2026-12-15 and the Claude Code, pi, Antigravity and Codex session stores on omega. Times are UTC; session IDs are the first 8 characters. No cookies, tokens or passwords were read.

**The Work profile had a debug port only from 2026-12-12 07:08** (9222, when agent 5c310c48 restarted it) **and on 19825 from 12-13 00:49** (agent 43951d06). Before that, 19825 was ma's own managed browser on `~/.bb-browser/browser/profile`, which is the orange profile. The Slack and DingTalk runs before 12-12 therefore never touched Work.

## Orange checklist: re-run each read-only in the orange browser

Standard check for a URL: `T=$(ma-browser open <URL> --json | jq -r .data.tab)`, then `ma-browser get url --tab $T` (not a login page), `ma-browser get title --tab $T`, `ma-browser snapshot -i -c --tab $T | head -60` (look for the expected content), `ma-browser tab close --id $T`. No writing `eval`, no clicks on action buttons, no `--with-body`.

| # | Workflow | Site, login | R/W originally | Agent, session, date | How it reached the browser | Read-only check (URL, expected content) |
|---|---|---|---|---|---|---|
| O1 | Pull bracelet orders, tag orders | erp.lingxing.com, 领星 | W and R | Claude 5c310c48, 12-12 | Own CDP on 9222; `~/Projects/lingxing/scripts/tag_orders.mjs` still on disk | `https://erp.lingxing.com/erp/mmulti/mpOrderManagement`, order table; do not run `tag_orders.mjs` |
| O2 | Read orders, download customization images | erp.lingxing.com, 领星 | R | pi 01a2692b, 12-12 | Own CDP (inline node, 9222) | same as O1 |
| O3 | Restore login, tour modules, eBay integration research | erp.lingxing.com, 领星 | R | Claude 43951d06, 12-13 to 12-14 | ma CLI on Work 19825 | `https://erp.lingxing.com/erp/home`, top menu |
| O4 | Warehouse and product lists | erp.lingxing.com, 领星 | R | Claude c5911f15, 12-14 | ma MCP | `https://erp.lingxing.com/erp/productManage`, product list |
| O5 | Store authorizations, sales statistics | erp.lingxing.com, 领星 | R | agy 8142fa07, 12-15 | ma MCP via magpie | `https://erp.lingxing.com/erp/storeAuthorization`, store rows |
| O6 | Slack voice memo over 10 MB | cloudlarkdev.slack.com, Slack | R | Claude 7abc87b5, 12-05 (managed profile) | Own CDP; now `~/Projects/reeng/adapters/slack_fallback/cdp_download.mjs` on 19825 | `https://cloudlarkdev.slack.com/`, workspace sidebar; no download |
| O7 | Read a DingTalk document form | alidocs.dingtalk.com, 钉钉 | R | Claude f28767b9, 12-07 (managed profile, stopped at login) | ma CLI | `https://alidocs.dingtalk.com/i/nodes/QBnd5ExVEqkzdlpdSaz2E4KdVyeZqMmz`, document body; URL not `login.dingtalk.com` |
| O8 | Browse the DingTalk team space | alidocs.dingtalk.com, 钉钉 | R | Claude 66b30ba4, 12-06 (managed profile, failed) | ma CLI | `https://alidocs.dingtalk.com/i/desktop/spaces`, space list |
| O9 | 金典 ERP inventory and QC lookups | it.jd86.com, 金典 ERP | R | agy eaae45d7 12-14; Claude 6825bc6b 12-16; Amp threads 12-17 | ma MCP and CLI; skill `querying-jindian-erp` says "log in in omega's Chromium (19825)" | `https://it.jd86.com/core`, ERP menu; `https://it.jd86.com/AnalysisInventory`, inventory table |

**O9 moves to orange too** (user decision, 2026-12-17): the user logs in to 金典 ERP once in omega's orange browser, and the WIN managed Chrome keeps its own login. `scripts/install/omega-tiers.sh` points the `querying-jindian-erp` skill at the orange browser.

## Excluded

| # | Workflow | Reason |
|---|---|---|
| X1–X3 | eBay store setup, listing, eDIS, Seller Hub checks (c5911f15, b0927b1e 12-14; an Amp thread 12-17 03:20) | Magpie: high-risk seller account. The 12-17 check ran after the 12-15 move and must not move to orange |
| X4 | eBay sold-price research (8 Claude subagents 12-14; Amp 12-16) | Gray: public pages |
| X5–X7 | Amazon, YouTube, Amazon product pages | Gray: public pages |
| X8 | Leica Wiki | Gray |
| X9 | WorldForge local UI shot runner | Gray: localhost |
| X10 | browserleaks, ChatGPT project page, claude.ai artifact (11-10 to 11-19, managed profile) | Gray or retired |
| X11 | camera-muse and sparrow UI checks | Gray: own headless CDP with temp profiles |
| X12 | BOSS直聘 page closing | The user's own browsing, not an agent workflow |

WIN, not Work (through the former 29825 tunnel or WIN-local 19825): W1 ERP item pick (c5911f15 12-14), W2 tray start and ERP image download (8a482a0a 12-10), W3 lens number lookups (867f2277 12-11). The 29825 tunnel was not listening on 12-17.

## Files that point at 19825, 9222 or chromium-ma and need retargeting after deployment

Apart from the jd86 skill, not changed by this branch (outside ma's scope); the deployment thread or the user updates them.

- `~/Projects/reeng/adapters/slack_fallback/cdp_download.mjs:2,13`, `memo_push.py:53`, `~/.config/reeng/slack_fallback.json:7`, `~/.config/recall/slack_fallback.json:7`, `~/Projects/reeng/config/slack_fallback.example.json:7`: CDP 19825
- `~/.claude/skills/voice-memo-fuse/SKILL.md:27-28`: tells agents to log in to Slack in "ma-browser 的 Chromium，CDP 19825"
- `~/.config/magpie/library/skills/querying-jindian-erp/SKILL.md:59,60,65`: "browser `19825`", "omega's Chromium (19825)" and `mise exec node@26.7.0`; `scripts/fetch_erp_detail.sh:19-23`: `mise exec node@26.7.0 -- ma-browser`. **Retargeted by `omega-tiers.sh`**; the other files below are not
- `~/.claude/projects/-home-omega-Projects-lingxing/memory/lingxing-erp-login-browser.md`, `MEMORY.md`: "attach on CDP port 19825"
- `~/.claude/projects/-home-omega-Projects-kuajing/memory/agent-browser-setup.md`, `MEMORY.md`: green/yellow/red table
- `~/Projects/lingxing/scripts/tag_orders.mjs:3,16`: direct CDP, write-capable
- `~/.local/bin/chromium-plain:8` comment mentions the red tier (cosmetic)
