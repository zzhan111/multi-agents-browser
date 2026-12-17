# WIN 上 MCP 每步 21 秒（2026-11-16 至 11-17）调查结论

**结论：现在不能复现。** 2026-12-17 在 WIN 上用 agent 实际用的入口（`node dist/mcp.js`，`MA_BROWSER_CONNECT_ONLY=1`）连续调 50 次 MCP，每次 6–33 ms，p50 30 ms，全部在 1 秒内。当时 21 秒的原因无法确证：只能确定那段时间每一次调用都卡在同一个固定的约 21 秒上，和命令内容无关，最可能是连接阶段的 TCP 握手超时。

## 证据：21 秒是固定的连接等待，不是命令慢

数据来自 WIN 上 `%USERPROFILE%\.config\magpie\usage.jsonl`（Magpie 网关的调用记录，Magpie 在 WIN 上 11-19 停用）。

| 时间段 | 每次调用耗时 | 说明 |
| --- | --- | --- |
| 11-16 早些时候 | 约 2.2 s | 384 次，p50 2251 ms |
| 11-16T22 至 11-17T00 | 21110–22123 ms，几乎不变 | 22 次，例如 00:32:38 的 browser_click 用了 21149 ms，00:33:46 的 browser_snapshot 用了 21159 ms |
| 11-18 至 11-19 | 21–几百 ms，p50 153 ms | 62 次，p25 47 ms，p75 485 ms；没有再出现 21 秒 |
| 2026-12-17 实测 | 6–33 ms，p50 30 ms | 50 次，直接走 `dist/mcp.js` |

在 21 秒那段时间里，连一个立即失败的调用（`Unknown action: upload`，daemon 收到就拒绝）也用了 21.1 秒。所以这段时间不花在浏览器或命令本身上，而是花在请求到达 daemon 之前。

## 为什么是 21 秒

Windows 建立 TCP 连接时，如果对方不回 SYN（地址不通，或者被防火墙丢包），会按 3 s、6 s、12 s 重传，共等 3 + 6 + 12 = 21 秒才报超时。之后连接会在下一个候选地址上成功，所以调用最终是成功的，只是每次都先白等 21 秒。11-16 早些时候的约 2.2 秒同样符合 Windows 的行为：连一个回环上没人监听的端口，被拒绝后要重试两次，大约 2 秒。

这符合下面这种情况：当时调用链（agent → Magpie 网关 → ma-browser MCP → daemon）里有一跳先去连一个不通的地址，例如 `localhost` 先解析到没人监听的 `::1`，或者走了一个暂时不通的非回环地址，之后才落到能用的地址上。**这只是推断**，原因如下。

## 为什么无法确证

- 当时 MCP 这一侧不写日志，没有逐步的连接耗时。
- Magpie 的 `app.log` 从 11-23 才开始，覆盖不到 11-16 至 11-17。
- 那时的 daemon.log 不记每条命令的耗时，看不出请求是什么时候到的。
- Magpie 在 WIN 上已经停用，当时的网关配置和链路都已不在，没法原样重建。

现在 agent 直接起 `dist/mcp.js`，不经过 Magpie 网关；MCP 只连 `daemon.json` 里记录的 `127.0.0.1` 地址，不经 `localhost` 解析。第三批的 daemon.log 会记带分类的命令超时（契约第 8 条），以后再出现这种固定延迟，可以从日志里直接看出卡在哪一段。

## 怎么重跑

在 WIN 上，从 omega 经 ssh 跑。WIN 的 ssh 默认 shell 是 Git Bash，所以用 bash 的路径写法 `/d/ma-browser`，不要用 cmd 的 `cd /d D:\...`：

```
ssh zzhan111-work 'cd /d/ma-browser && node scripts/mcp-latency.mjs D:/ma-browser/dist 50 1000'
```

脚本随第三批一起提交，部署第三批之后 `D:\ma-browser` 里才有它。脚本只调 `browser_tab_list`，不开、不关、不改任何标签。每次调用打印一行，最后打印 JSON 汇总；任何一次失败或超过 1000 ms，退出码为 1。
