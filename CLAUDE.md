# CLAUDE.md

经验见 [learnings.md](learnings.md)

## 项目改名 → MultiAgentsBrowser / `ma-browser`（2026-06-10）

本项目由 **bb-browser**（fork 自 epiral/bb-browser）改名为 **MultiAgentsBrowser**，CLI/MCP 名 **`ma-browser`**，迁到独立仓库 **github.com/zzhan111/multi-agents-browser**（保留 epiral credit，见 README/LICENSE）。本地工作目录仍是 `Z:\Apps\bb-browser`。

**作为历史兼容层有意保留、改动代码时勿动**：
- `BB_*` 环境变量（`BB_BROWSER_HOME` / `BB_SESSION_*` / `BB_TRACE_CAPACITY` 等）
- `~/.bb-browser` 数据目录、`x-bb-*` HTTP 头、`bbTabId` 协议字段
- `Z:\Apps\bb-browser-tray` 部署目录名（exe 已改 `ma-browser-tray.exe`）
- `epiral/bb-sites` 社区适配器仓库链接、CHANGELOG.md（带 legacy 注的历史条目）

新增改动应使用 `ma-browser` 命名。运维链路细节见用户记忆 `project-rename-ma-browser` / `bb-chain-guard` / `deployment-after-commit`。

## 精简与性能（2026-10，分支 slim/core）

- 已移除：`packages/web`、`packages/tray-app`、Pinix provider、OpenClaw 后端、CLI 静默 `git pull`。
- 适配器解析/参数/更新只在 `packages/shared/src/site-adapters.ts`；CLI/MCP 的 site run 都走 daemon `site_run`。
- 验收：`node scripts/e2e.mjs`（隔离 Chromium+daemon 跑核心契约）；性能：`node scripts/bench.mjs [daemon.js]`。

## 手机视口与后台标签（2026-12，第四批）

- 视口：预设和校验在 `packages/shared/src/viewport.ts`，按标签下发和落盘（`viewports.json`）在 `packages/daemon/src/viewport-emulation.ts` + `BrowserPool`；每个新 CDP 会话在 `CdpConnection.onSessionOpened` 里重新下发。
- 不抢前台：只有 `open --front` 和 `tab select` 调 `activateTarget`。截图、点击、按键、滚动套 `CdpConnection.withFrames`（screencast 保活）；页面自己开的新标签由 `new-tab-guard.ts` 拦下改后台开。
- 标签组：`packages/daemon/extension`（MV3）+ `tab-groups.ts`，每次连上浏览器用 `Extensions.loadUnpacked` 装；只装进 ma 自己起的浏览器（`BrowserPool.mayExtend`）；`cdp attach` 接入的一律不装，不管 profile 在哪，测试也不开例外。
- 有头检查只用 `pnpm test:e2e:headed`（私有 Xvfb，显示号 100–999；需要 xvfb、openbox、xdotool、xterm、imagemagick）。禁止拿用户的桌面（`DISPLAY=:0`、Wayland、hyprctl）跑测试，夹具里的 `PRIVATE_DISPLAY` 会拒绝。

> 状态持久面（线 C）的设计与背景见 [docs/vision-and-roadmap-discussion.md](docs/vision-and-roadmap-discussion.md) 第 4 节。
