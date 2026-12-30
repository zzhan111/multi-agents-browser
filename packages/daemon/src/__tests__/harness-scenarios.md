# ma-browser Harness Test Scenarios

这些场景用于验证 ma-browser 对 AI Agent 的可用性。每次大改后应该让 Agent 执行这些场景。命令都是真实的 CLI 写法，CI 会用真实的参数解析器检查它们（`packages/cli/src/__tests__/docs-commands.test.ts`）。例子里的 `@3`、`a1f3`、`120` 换成上一步输出里的 ref、tab ID 和 cursor。

## 前提条件

- 不需要先手动起 daemon：第一条命令会自动启动它，它再启动或接上浏览器（`ma-browser status` 查看）。
- 想用一个隔离的测试浏览器：`ma-browser isolated start`，用完 `ma-browser isolated stop <id>`。

## 场景 1: 搜索工作流

验证从打开网站到搜索结果的完整流程。

```bash
ma-browser open https://duckduckgo.com      # 返回短 tab ID，例如 a1f3
ma-browser get title --tab a1f3             # 确认页面加载成功
ma-browser snapshot -i --tab a1f3           # 可交互元素和 ref
ma-browser fill @3 "test query" --tab a1f3  # 填写搜索框
ma-browser press Enter --tab a1f3           # 提交（和真键盘一样，原生表单和页面脚本的 Enter 都能触发）
ma-browser wait 2000
ma-browser snapshot --tab a1f3              # 搜索结果页
ma-browser network requests --since last_action --tab a1f3
```

**验证点：**
- `open` 返回短 tab ID（`data.tab` 是 4 位字符串）
- `snapshot -i` 包含可操作的 ref
- `fill` + `press Enter` 组合可以完成搜索表单提交
- `network requests --since last_action` 只返回搜索触发的请求
- `--json` 输出里 `data.cursor` 是 number，可用于下次增量查询

## 场景 2: 多 Tab 工作流

验证跨标签页操作的隔离性。标签在后台也能操作，不用切到前台。

```bash
ma-browser tab list
ma-browser open https://example.com         # 例如 a1f3
ma-browser open https://httpbin.org/html    # 例如 9c2e（新的后台标签）
ma-browser tab list                         # 两个 tab 都在
ma-browser eval "document.title" --tab a1f3 # example.com
ma-browser eval "document.title" --tab 9c2e # httpbin
ma-browser network requests --tab a1f3
ma-browser network requests --tab 9c2e
ma-browser tab close --id 9c2e
ma-browser tab list                         # 只剩 a1f3
```

**验证点：**
- 每个 `open` 返回不同的短 tab ID
- `tab list --json` 中每个 tab 有 `tab`（string）、`url`、`title`、`active`（boolean）
- 网络请求按 tab 隔离（a1f3 的请求不会出现在 9c2e 中）
- `tab close` 后 `tab list` 正确更新

## 场景 3: 表单填写 + API 逆向

验证表单交互和网络请求捕获能力。

```bash
ma-browser open https://httpbin.org/forms/post    # 例如 a1f3
ma-browser snapshot -i --tab a1f3
ma-browser fill @3 "Test User" --tab a1f3         # 姓名
ma-browser fill @5 "test@example.com" --tab a1f3  # 邮件
ma-browser click @9 --tab a1f3                    # 提交
ma-browser wait 2000
ma-browser network requests --since last_action --method POST --tab a1f3
ma-browser network requests --since last_action --method POST --with-body --tab a1f3
ma-browser eval "document.body.innerText" --tab a1f3
```

**验证点：**
- 每个 `fill` 返回 `success: true` 和 `data.seq`
- `click` 提交按钮触发表单提交
- `--method POST` 只留 POST 请求，`--with-body` 带上请求体和响应体
- 每个请求有 `requestId`、`url`、`method`、`type`、`timestamp`

## 场景 4: Console/Error 监控

验证控制台和错误捕获的增量查询能力。经 MCP 执行时 eval 默认关闭（见 SKILL.md 开头的安全说明），CLI 可以直接用。

```bash
ma-browser open about:blank                 # 例如 a1f3
ma-browser eval "console.log('hello'); console.warn('warning'); console.error('oops')" --tab a1f3
ma-browser console --tab a1f3 --json        # 记下 data.cursor，例如 120
ma-browser eval "setTimeout(() => { throw new Error('test error') })" --tab a1f3
ma-browser errors --tab a1f3
ma-browser eval "console.log('new message')" --tab a1f3
ma-browser console --since 120 --tab a1f3   # 只有新消息
```

**验证点：**
- 每条控制台消息有 `type`（log、info、warn、error）、`text`、`timestamp`
- 每条 JS 错误有 `message`、`timestamp`
- `--since <cursor>` 不返回之前已查询过的消息（按文本过滤只在 MCP 的 `browser_console` 里有：`filter` 参数）

## 场景 5: 页面导航 + ref 失效

验证页面导航后旧 ref 不会点到别的元素。

```bash
ma-browser open https://example.com         # 例如 a1f3
ma-browser snapshot -i --tab a1f3           # 记下一个 ref，例如 @1
ma-browser open https://httpbin.org/html --tab a1f3
ma-browser click @1 --tab a1f3              # 报错：旧 ref 已失效，先重新 snapshot
ma-browser snapshot -i --tab a1f3
ma-browser back --tab a1f3
ma-browser snapshot -i --tab a1f3
```

**验证点：**
- 导航后旧 ref 报错并提示重新 `snapshot`，不会点到新页面的元素
- `back`/`forward` 返回 `data.tab` 和 `data.seq`
- 每次 `snapshot` 的 ref 对应当前页面内容

## 场景 6: Trace 录制

验证操作录制功能。

```bash
ma-browser trace start --tab a1f3
ma-browser click @3 --tab a1f3              # 执行几个操作
ma-browser trace status --tab a1f3
ma-browser trace stop --tab a1f3
```

**验证点：**
- `trace start` 返回 `traceStatus.recording: true`
- `trace status` 返回 `traceStatus.eventCount`（number）
- `trace stop` 返回 `traceEvents`（array）和 `traceStatus.recording: false`

## 场景 7: 冷启动 + PID 残留恢复

验证 daemon 被异常终止后 CLI 能自动恢复。

```bash
ma-browser status                           # daemon 在跑，~/.bb-browser/daemon.json 存在
kill -9 12345                               # daemon.json 里的 pid
ma-browser tab list                         # CLI 发现 PID 不存活，删掉旧文件，重新启动 daemon
```

**验证点：**
- daemon.json 包含 pid、host、port、token
- PID 不存活时自动清理并重启，新 daemon 写入新的 daemon.json
- CLI 用 daemon.json 里的 host:port，不依赖硬编码地址

## 如何执行

用 AI Agent（Claude Code、Codex、Gemini CLI 等）按上面的命令执行，或经 MCP（`ma-browser --mcp`）调用同名工具。Agent 的反馈即 harness 改进方向：

- 某个步骤返回意外的响应格式 → 更新 `protocol.ts` 或 `command-dispatch.ts`
- 某个操作超时或失败 → 增加 wait 或改进 CDP 命令
- 增量查询返回错误的条目数 → 检查 seq/cursor 逻辑
- Agent 看不懂 snapshot 输出 → 优化可访问性树格式

需要真实网络的场景（搜索、httpbin）建议手动或在专用测试环境中执行；离线的同类检查在 `scripts/e2e.mjs` 和 `scripts/e2e.d/` 里，CI 每次都跑。
