<div align="center">

# MultiAgentsBrowser

### `ma-browser` — 多 agent 共享的浏览器即 API

**你的浏览器就是 API。不需要密钥，不需要爬虫，不需要模拟。**

[![Node.js](https://img.shields.io/badge/Node.js-18+-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · [中文](README.zh-CN.md)

</div>

---

你已经登录了微博、知乎、B站、小红书、Twitter、GitHub、LinkedIn — ma-browser 让 AI Agent **直接用你的登录态**。

```bash
ma-browser site twitter/search "AI agent"       # 搜索推文
ma-browser site zhihu/hot                        # 知乎热榜
ma-browser site arxiv/search "transformer"       # 搜论文
ma-browser site eastmoney/stock "茅台"            # 实时股票行情
ma-browser site boss/search "AI 工程师"           # 搜职位
ma-browser site wikipedia/summary "Python"       # 维基百科摘要
ma-browser site youtube/transcript VIDEO_ID      # YouTube 字幕全文
ma-browser site stackoverflow/search "async"     # 搜 StackOverflow
```

**36 个平台，103 个命令，全部用你真实浏览器的登录态。** [完整列表 →](https://github.com/epiral/bb-sites)

## 核心理念

互联网是为浏览器构建的。AI Agent 一直试图通过 API 访问它 — 但 99% 的网站不提供 API。

ma-browser 翻转了这个逻辑：**不是让网站适配机器，而是让机器使用人的界面。** adapter 在你的浏览器 tab 里跑 `eval`，用你的 Cookie 调 `fetch()`，或者直接调用页面的 webpack 模块。网站以为是你在操作。因为**就是你**。

| | Playwright / Selenium | 爬虫库 | ma-browser |
|---|---|---|---|
| 浏览器 | 无头、隔离环境 | 没有浏览器 | 你的真实 Chrome |
| 登录态 | 没有，要重新登录 | 偷 Cookie | 已经在了 |
| 反爬检测 | 容易被识别 | 猫鼠游戏 | 以你的身份、用你的真实会话运行 |
| 复杂鉴权 | 无法复制 | 需要逆向 | 页面自己处理 |

## 快速开始

### 安装

```bash
git clone https://github.com/zzhan111/multi-agents-browser
cd multi-agents-browser
pnpm install && pnpm build
```

然后按平台做一步：

- **Linux：** 运行 `scripts/install-linux.sh`。它给 ma-browser 复制一份自己的 node（用 mise 或 nvm 换 node 版本不会坏），写好 `~/.local/bin/ma-browser` 和 `ma-browser-mcp`，并启用 systemd 用户单元 `ma-browser-daemon`（随图形会话启动）。daemon 的环境变量用 `--env KEY=VALUE` 传，详见 `--help`。`ma-browser status` 会显示 daemon 运行的提交，以及是否落后 `origin/main`；更新用 `scripts/deploy-linux.sh`，仓库有本地改动时它会停下。agent 读的是脚本写出的只读 skill 副本（装了 magpie 时经由 magpie），改不到仓库。
- **Windows：** 把仓库的 `bin` 目录加进 `PATH`（里面有 `ma-browser.cmd`、`ma-browser.ps1`，Git Bash 用 `ma-browser`），托盘按下面「Windows 无头托盘」一节运行。
- **macOS 等其他平台：** `npm link` 把本仓库的 `ma-browser` 和 `ma-browser-mcp` 放到 `PATH`。

npm 上的 `ma-browser` 是本仓库的保留名，不含代码；请按上面的方式从源码安装。

### 使用

```bash
ma-browser site update        # 拉取社区适配器
ma-browser site recommend     # 看看哪些和你的浏览习惯匹配
ma-browser site zhihu/hot     # 开搞
```

示例都按 bash 写。Windows 的 Git Bash 里可以原样用，参数以 `/` 开头时在命令前加 `MSYS_NO_PATHCONV=1`。PowerShell 和 cmd 里 `&&`、`export`、`@5`、批处理里的 `call`，以及 `--body`、`--headers`、`--jq`、`eval`、`fill` 的引号写法都不同（JSON 照抄可能只送出半截），见 SKILL.md 的 [Windows 终端里的写法](skills/ma-browser/SKILL.md#windows-终端里的写法)。

### Windows 无头托盘

从源码构建后，在仓库目录运行：

```powershell
Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', "`"$PWD\scripts\windows-tray.ps1`"")
```

托盘会启动并监视后台进程，新启动的受管浏览器默认以无头模式（Windows 零重启后台隐身）运行。左键点击托盘图标即可**一键秒弹出**受管浏览器窗口：无二次确认弹窗，无头模式下会即时显示窗口并置于前台，有头模式下直接将窗口置前，失败时以气泡提示原因。右键托盘图标可在有头（显示窗口）／无头（隐藏窗口）模式间无损切换，所选模式在下次登录时保留；切换过程不重启浏览器与后台进程，打开的标签页、页面内未保存内容及短 tab ID 均完整保留。需要交互登录或完成人机验证时切到有头模式，完成后切回无头即可。右键菜单也可打开日志或退出托盘（后台继续运行）。托盘之外可设置 `MA_BROWSER_HEADLESS=1` 以无头模式启动受管浏览器。

右键 →「发现并接管已有 Chrome」会列出本机所有可调试浏览器（打勾 = 已接管）；点击某一项即可接管，或点「全部接管」。失败时以气泡提示原因。

Agent 可调用 `ma-browser mode status|headed|headless [--focus] --json` 或 MCP `browser_mode`（`mode` 参数同名）。切换不重启 daemon，原有标签页、独占租约与短 tab ID 保持有效。Windows 上默认也不重启浏览器，只是隐藏或显示窗口；Linux 上会重启浏览器，PID 会变，页面重新加载，填了没提交的内容会丢。别人的浏览器不能切换：用 `cdp attach` 接管的，或默认浏览器不是 ma 自己起的，`mode headed` 和 `mode headless` 会报 `unsupported`；只有一种例外，Windows 上用独立配置目录启动的本机浏览器，可以加 `--browser <id>` 隐藏或显示窗口。窗口已经是有头时，`--focus`（MCP 的 `focus: true`）只在 Windows 上生效。`mode restart` 重启受管浏览器；会重启浏览器的切换都先拍标签快照（`tab snapshot`），拍不出就不重启。重启后先等 Chrome 自己的会话恢复，再拍一张快照和重启前比对：一样就到此为止，每个标签的前进/后退历史和窗口状态都留着；不一样才按快照重开标签，这时历史会没，报告里的 `lost` 列出丢了什么，`confirm` 请用户确认。

手工验证左键流程：托盘处于无头模式时，先运行 `.\scripts\check-windows-tray.ps1 -Mode headed -ExpectForeground -DelaySeconds 10`，再左键点击托盘图标，窗口即时弹出置前后检查通过。用其他程序盖住窗口后以 `-DelaySeconds 10` 重复一次。

右键 →「开机自启」可切换 Windows 登录自启：注册计划任务 `ma-browser-tray`，登录时启动托盘，之后每 5 分钟检查一次，托盘不在就拉起；互斥锁保证同时只有一个托盘。右键 →「隐藏托盘图标（Ctrl+Alt+Shift+M 恢复）」可进入隐藏模式（隐藏任务栏托盘图标，后台和浏览器继续运行）；按全局快捷键 **Ctrl+Alt+Shift+M**（或再次运行 `windows-tray.ps1`）即可恢复为任务栏常驻模式。

也可以在仓库目录用 PowerShell 配置（同时删掉旧的 Run 自启项）；`-Action Report` 查看当前状态。请在普通终端或经 ssh 运行，不要在 MSIX 应用（如 Amp）拉起的进程里运行，那里的注册表写入登录后不生效：

```powershell
.\scripts\windows-autostart.ps1 -Action Enable
```

后台反复启动失败时，托盘按 15、30、60、120 秒逐次拉长重试间隔，连续 5 次失败后停止重试，显示「已停止」和原因；修好后右键点「重启后台」。命令持续超时时托盘显示「降级」，右键「重新连接」只重连浏览器连接，不重启浏览器（命令行：`ma-browser daemon reconnect`）。托盘日志在 `~\.bb-browser\logs\tray.log`，满 1 MB 滚动，保留 3 份旧文件。

把 `bin` 目录加进用户 PATH 后，新开的终端里可以直接运行 `ma-browser`（`scripts\windows-deploy-cleanup.ps1` 会做这一步）。

### MCP 接入（Claude Code / Cursor）

```json
{
  "mcpServers": {
    "ma-browser": {
      "command": "node",
      "args": ["/path/to/multi-agents-browser/dist/mcp.js"]
    }
  }
}
```

## 36 个平台，103 个命令

社区驱动，通过 [bb-sites](https://github.com/epiral/bb-sites) 维护。每个命令一个 JS 文件。

| 类别 | 平台 | 命令 |
|------|------|------|
| **搜索引擎** | Google、百度、Bing、DuckDuckGo、搜狗微信 | search |
| **社交媒体** | Twitter/X、Reddit、微博、小红书、即刻、LinkedIn、虎扑 | search、feed、thread、user、notifications、hot |
| **新闻资讯** | BBC、Reuters、36氪、今日头条、东方财富 | headlines、search、newsflash、hot |
| **技术开发** | GitHub、StackOverflow、HackerNews、CSDN、博客园、V2EX、Dev.to、npm、PyPI、arXiv | search、issues、repo、top、thread、package |
| **视频平台** | YouTube、B站 | search、video、transcript、popular、comments、feed |
| **影音娱乐** | 豆瓣、IMDb、Genius、起点中文网 | movie、search、top250 |
| **财经股票** | 雪球、东方财富、Yahoo Finance | stock、hot-stock、feed、watchlist、search |
| **求职招聘** | BOSS直聘、LinkedIn | search、detail、profile |
| **知识百科** | Wikipedia、知乎、Open Library | search、summary、hot、question |
| **消费购物** | 什么值得买 | search |
| **实用工具** | 有道翻译、GSMArena、Product Hunt、携程 | translate、手机参数、热门产品 |

## 10 分钟，CLI 化任何网站

```bash
ma-browser guide    # 完整教程
```

跟你的 AI Agent 说：*「帮我把 XX 网站 CLI 化」*。它会读 guide，用 `network --with-body` 抓包逆向，写 adapter，测试，然后提 PR 到社区仓库。全程自动。

三种 adapter 复杂度：

| 层级 | 认证方式 | 代表 | 耗时 |
|------|----------|------|------|
| **Tier 1** | Cookie（直接 fetch） | Reddit、GitHub、V2EX | ~1 分钟 |
| **Tier 2** | Bearer + CSRF token | Twitter、知乎 | ~3 分钟 |
| **Tier 3** | Webpack 注入 / Pinia store | Twitter 搜索、小红书 | ~10 分钟 |

实测：**20 个 AI Agent 并发运行，每个独立逆向一个网站并产出可用的 adapter。** 将一个新网站纳入 Agent 可访问范围的边际成本趋近于零。

## 对 AI Agent 意味着什么

没有 ma-browser，AI Agent 的世界是：**文件系统 + 终端 + 少数有 API key 的服务。**

有了 ma-browser：**文件系统 + 终端 + 整个互联网。**

一个 Agent 现在可以在一分钟内：

```bash
# 跨平台调研任何话题
ma-browser site arxiv/search "retrieval augmented generation"
ma-browser site twitter/search "RAG"
ma-browser site github/repo run-llama/llama_index
ma-browser site stackoverflow/search "RAG implementation"
ma-browser site zhihu/search "RAG"
ma-browser site 36kr/newsflash
```

六个平台，六个维度，结构化 JSON。比任何人类研究员都快、都广。

## 同时也是完整的浏览器自动化工具

```bash
ma-browser open https://example.com
ma-browser snapshot -i                # 可访问性树
ma-browser click @3                   # 点击元素
ma-browser fill @5 "hello"            # 填写输入框
ma-browser upload @6 "C:\Users\me\a.pdf" # 给 <input type=file> 设置文件（ref 或 CSS 选择器）
ma-browser eval "document.title"      # 执行 JS
ma-browser fetch URL --json           # 带登录态的 fetch
ma-browser network requests --with-body --json  # 抓包
ma-browser screenshot                 # 截图（后台标签也能直接截）
ma-browser viewport 390x844 --dpr 3 --mobile --touch   # 按手机尺寸显示；或 --device iphone-15
```

`snapshot` 会包含同源 iframe 里的元素（直接用它们的 ref），跨域 iframe 会在 `snapshot` 和 `snapshot -i` 里标出跨域来源和未展开提示。

`upload` 走 CDP `DOM.setFileInputFiles` 并触发 input/change；目标可以是 file input 的 ref、它的 label/外层容器，或隐藏 input 用 `"input[type=file]"` 选择器。路径可相对或绝对（含 Windows `C:\...`）；多文件要求 input 带 `multiple`，不匹配 `accept` 会报错（`--force` 跳过）。自定义上传组件常在 change 后读走文件并清空 input，`uploadedFiles` 可能为空而页面已显示文件——用 `snapshot` 确认。

**在后台干活。** `open` 开的是后台标签，包括截图在内的所有命令都直接在后台标签上执行，不抢前台；`open --front` 会切到前台一次给你看。在 Linux（X11 和 Wayland）上，标签如果仍是浏览器的活动标签，`click`、`download` 这类真实的鼠标点击或触摸会让 Chromium 把窗口拉到前台。要避开，就在离开前把浏览器切到别的标签，或者只在后台标签上操作。Windows 不受影响。这是 Chromium 150 起 Linux 版的行为，没有开关。新标签会进标签组，组名用 `--group <name>` 指定，默认是运行命令时所在的 git 仓库名（不在仓库里就是文件夹名）；只在 ma-browser 自己起的浏览器里有，不会往你接入的浏览器里装扩展。`--no-group`（MCP `noGroup: true`）让新标签不进组；重开你自己的标签只用 `tab restore <快照>` 或 `--no-group`。`tab release` 交还的标签移出 agent 的组，会话过期时也不会关。页面自己开的新标签（`target=_blank`、`window.open`）也留在后台，列在 `openedTabs` 里；点击返回之后才开的也在后台，但不在其中，用 `tab list` 找。默认后台拦截下，无特性 `window.open` 会丢失 `window.opener` 和 `postMessage`；需要 OAuth 或支付回调时，给 `click`/`press` 传 `--allow-opener`（MCP 为 `allowOpener: true`）放行（会走浏览器原生打开，可能抢前台）。带窗口特性（宽高或 `popup` 等）的弹窗（多是登录窗口）和少数其他情况仍会到前台，完整列表见 [SKILL.md](skills/ma-browser/SKILL.md)。

**手机版布局。** `viewport <宽>x<高>` 或 `viewport --device <name>`（`viewport devices` 列出全部预设，预设会同时换 UA）只改一个标签，刷新、跳转、daemon 重启后都还在，直到 `viewport reset`。`open <url> --viewport 390x844 --mobile` 在第一次加载前就生效。截图按物理像素。开着触屏模拟加载的页面，重置后 `'ontouchstart' in window` 仍为真，刷新后才消失。

所有命令支持 `--json` 输出、`--jq <expr>` 内联过滤、和 `--tab <id>` 多标签页并发操作。

```bash
ma-browser site xueqiu/hot-stock 5 --jq '.items[] | {name, changePercent}'
# {"name":"云天化","changePercent":"2.08%"}
# {"name":"东芯股份","changePercent":"-7.60%"}

ma-browser site info xueqiu/stock   # 查看 adapter 参数、示例、域名
```

## 接管自己的 Chrome，或同时控制多个

ma-browser 控制开启了 remote debugging 端口的浏览器。用端口和独立的 profile 目录启动日常 Chrome（或沙盒 Chrome）——Chrome 136+ 不允许在默认 profile 上开启远程调试：

```bash
google-chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.chrome-debug"
```

```bash
ma-browser cdp list                    # 本机所有可调试浏览器：ID、版本、profile、tab 数、是否受管/已接管
ma-browser cdp attach 9222             # 接管：不重启、不关闭
ma-browser cdp attach --all            # 接管全部已发现的浏览器，并行使用
ma-browser tab list                    # 每个 tab 标出所属浏览器（@9222）
ma-browser tab list --browser 9222     # 只看该浏览器的 tab
ma-browser open https://x.com --browser 9222   # 在该浏览器新开 tab
ma-browser status                      # 每个浏览器的连接与健康状态
ma-browser cdp detach 9222             # 停止接管（浏览器继续运行）
```

tab ID 在所有浏览器间唯一，`--tab <id>` 总能落到正确的浏览器。不带 `--tab` 时由 `--browser` 选浏览器，否则落到当前 tab 所在浏览器，再否则落到默认浏览器。MCP 对应 `browser_cdp_list` / `browser_cdp_attach` / `browser_cdp_detach`，`browser_open`、`browser_tab_new`、`browser_tab_list`、`site_run` 支持 `browser` 参数。

**冷启动用哪个浏览器**（CLI 与 daemon 同一策略）：`BB_BROWSER_CDP_URL[S]` / `--port` → 正在运行的受管浏览器 → 启动受管浏览器。默认不会接上别的工具启动的浏览器；`cdp list` 能看到它们，要用时 `cdp attach` 明确接管。设了 `BB_CDP_DISCOVERY=1` 时，冷启动会先扫描本机可调试的浏览器，找不到再自己启动。扫描只限 loopback：端口 9222、9229、19825–19865（奇数），加上运行中浏览器命令行里的 `--remote-debugging-port` 和 `DevToolsActivePort` 文件。已接管的浏览器断开时，其 tab 返回可读错误，并在后台自动重连。

| 变量 | 作用 |
|---|---|
| `BB_BROWSER_CDP_URLS=http://127.0.0.1:9222,http://127.0.0.1:9333` | 显式端点：第一个可达的作默认，其余在启动时接管 |
| `BB_CDP_DISCOVERY=1` / `all` | 扫描本机正在运行的浏览器来用 / 启动时接管全部发现的浏览器（默认 `0`：只用 ma-browser 自己启动或明确给出的浏览器） |
| `BB_CDP_SCAN_PORTS=9300,9400-9410` | 额外扫描的端口 |
| `BB_CDP_ALLOW_REMOTE=1` | 允许 `cdp attach` 非本机主机（或传 `--allow-remote`）。能访问该端口的人都能控制那个浏览器 |

## Daemon 配置

Daemon 默认绑定 `127.0.0.1:19824`。监听地址用 daemon 进程自己的 `--host` 改（`ma-browser daemon` 命令不接受这个选项）：

```bash
node dist/daemon.js --host 127.0.0.1                            # 仅 IPv4（解决 macOS IPv6 问题）
scripts/install-linux.sh --daemon-arg --host --daemon-arg 127.0.0.1   # systemd 单元也这样设
```

请让 daemon 只监听回环地址。绑定其他地址启动时会打印警告：daemon 走明文 HTTP，任何能访问该端口并拿到 token 的人都能控制你已登录的浏览器。需要跨机器使用时，改用 SSH 隧道：

```bash
ssh -L 19824:127.0.0.1:19824 <host>
```

### 命令超时与健康状态

每个 action 有自己的超时预算：默认 30 秒；`screenshot` / `eval` / `snapshot` / `open` / `refresh` / `back` / `forward` / `site update` 为 60 秒；`site run` 为 120 秒；`wait <ms>` 为 ms + 5 秒。以调用方环境为准（CLI/MCP 会随命令发送预算）：

```bash
BB_COMMAND_TIMEOUT_SCREENSHOT_MS=120000 ma-browser screenshot   # 单个 action
BB_COMMAND_TIMEOUT_MS=90000 ma-browser eval "..."                # 所有 action 的下限
```

超时错误会标明卡在哪里：`[cdp]`（浏览器没有响应某个 CDP 调用，附方法名）、`[dispatch]`（daemon 侧逻辑未完成，例如排在同一 tab 上一个卡住的命令后面）、`[queue]`（没有空闲命令槽）、`[cdp_connect]`（浏览器始终未连上）。如果 daemon 完全没有响应，客户端会探测 `/status`，区分“命令卡住”和“daemon 无响应/重启中”。

超时的命令会被取消：还在排队的不再执行，正在执行的不再向浏览器发后续调用，所以报了超时的点击不会事后发生。后台标签、最小化的窗口、别的工作区里的窗口都能直接截图，不会切到前台；仍然拿不到画面时（例如熄屏、锁屏），截图 8 秒后报 `screenshot_timeout`。Hyprland 等平铺桌面没有最小化，CDP 的 `minimized` 会被忽略。窗口被同一工作区的全屏窗口完全盖住时，合成器不给它出帧，截图约 8 秒后报 `screenshot_timeout`。这时改用 `snapshot`，或者把窗口移到别的工作区；在另一个工作区的窗口可以正常截图。MCP 和 daemon 的连接在命令发出后断开时，只重发只读命令（snapshot、screenshot、get 等），其他命令返回 `outcome_unknown`，由 agent 先查看页面再决定是否重试。

`open` 等页面加载完（`readyState: "complete"`，最多 30 秒）才返回。`wait @ref` 和 `wait <CSS 选择器> [超时毫秒]` 会一直检查到元素出现且可见，超时报 `wait_timeout`（默认 10 秒）；`wait <毫秒>` 仍只是等待。

`ma-browser status`（以及 `/status` → `health`）报告 `ok` / `degraded` / `stalled` / `disconnected`，并给出最近命令/成功时间、连续超时数、超时后仍在运行的命令、进行中的命令、等待中的 CDP 调用、事件循环延迟和恢复建议。“能列 tab 但截不了图”的半死状态会显示为 `degraded`/`stalled`，不再看起来正常。

## 架构

```text
AI Agent (Claude Code, Codex, Cursor 等)
       │ CLI 或 MCP (stdio)
       ▼
ma-browser CLI ──HTTP──▶ Daemon ──CDP WebSocket──▶ 你的真实浏览器
                           │
                    ┌──────┴──────┐
                    │ Per-tab     │
                    │ 事件缓存    │
                    │ (network,   │
                    │  console,   │
                    │  errors)    │
                    └─────────────┘
```

## 致谢

MultiAgentsBrowser 由 **epiral** 的 [bb-browser](https://github.com/epiral/bb-browser)（MIT）
演化而来，本仓库完整保留了上游提交历史。社区站点适配器仍位于
[epiral/bb-sites](https://github.com/epiral/bb-sites)。

## 许可证

[MIT](LICENSE)
