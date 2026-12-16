/**
 * ma-browser CLI 入口
 */

import { fileURLToPath } from "node:url";
import { openCommand } from "./commands/open.js";
import { snapshotCommand } from "./commands/snapshot.js";
import { clickCommand } from "./commands/click.js";
import { hoverCommand } from "./commands/hover.js";
import { fillCommand } from "./commands/fill.js";
import { typeCommand } from "./commands/type.js";
import { closeCommand } from "./commands/close.js";
import { getCommand, type GetAttribute } from "./commands/get.js";
import { screenshotCommand } from "./commands/screenshot.js";
import { waitCommand } from "./commands/wait.js";
import { pressCommand } from "./commands/press.js";
import { scrollCommand } from "./commands/scroll.js";
import { backCommand, forwardCommand, refreshCommand } from "./commands/nav.js";
import { checkCommand, uncheckCommand } from "./commands/check.js";
import { selectCommand } from "./commands/select.js";
import { uploadCommand } from "./commands/upload.js";
import { evalCommand } from "./commands/eval.js";
import { tabCommand } from "./commands/tab.js";
import { cdpCommand } from "./commands/cdp.js";
import { frameCommand, frameMainCommand } from "./commands/frame.js";
import { dialogCommand } from "./commands/dialog.js";
import { networkCommand } from "./commands/network.js";
import { consoleCommand } from "./commands/console.js";
import { errorsCommand } from "./commands/errors.js";
import { traceCommand } from "./commands/trace.js";
import { fetchCommand } from "./commands/fetch.js";
import { siteCommand } from "./commands/site.js";
import { historyCommand } from "./commands/history.js";
import { shutdownCommand, startCommand, statusCommand } from "./commands/daemon.js";
import { getDaemonPath } from "./daemon-manager.js";
import { setGlobalBrowser, setJqExpression, setJsonOutput } from "./client.js";
import { browserModeDetail, explainError, type BrowserModeAction } from "@ma-browser/shared";

declare const __BB_BROWSER_VERSION__: string;

const VERSION = __BB_BROWSER_VERSION__;

const HELP_TEXT = `
ma-browser - AI Agent 浏览器自动化工具

安装（从源码，npm 上的同名包只是保留名）：
  git clone https://github.com/zzhan111/multi-agents-browser && cd multi-agents-browser
  pnpm install && pnpm build && npm link

提示：大多数数据获取任务请直接使用 site 命令，无需手动操作浏览器：
  ma-browser site list                    查看所有可用命令
  ma-browser site twitter/search "AI"     示例：搜索推文
  ma-browser site xueqiu/hot-stock 5      示例：获取人气股票

用法：
  ma-browser <command> [options]

开始使用：
  site recommend               推荐你可能需要的 adapter（基于浏览历史）
  site list                    列出所有 adapter
  site info <name>             查看 adapter 用法（参数、返回值、示例）
  site <name> [args]           运行 adapter
  site update                  更新社区 adapter 库
  site generate <name> <url>   为新闻站生成 adapter 包（零 token）
  site heal [name]             站点搬家/改版后自动更新生成的包
  guide                        如何把任何网站变成 adapter
  star                         ⭐ Star ma-browser on GitHub

浏览器操作：
  mode [status|headed|headless] 查询或切换有头/无头模式（支持 --browser <id|all>）
  open <url> [--tab]           打开 URL
  snapshot [-i] [-c] [-d <n>]  获取页面快照（--highlight 画出编号框）
  click <ref>                  点击元素
  hover <ref>                  悬停元素
  fill <ref> <text>            填充输入框（清空后填入）
  type <ref> <text>            逐字符输入（不清空）
  check/uncheck <ref>          勾选/取消复选框
  select <ref> <val>           下拉框选择
  upload <ref|sel> <file...>   给文件 input 设置本地文件（--force 跳过 accept 校验）
  press <key>                  发送按键
  scroll <dir> [px]            滚动页面

页面信息：
  get text|url|title <ref>     获取页面内容
  screenshot [path]            截图
  eval "<js>"                  执行 JavaScript
  fetch <url>                  带登录态的 HTTP 请求

标签页：
  tab [list|new|close|<n>]     管理标签页
  tab claim|release [--id]     独占/释放标签页（多 agent 互不干扰）
  status                       查看 daemon 与已接管浏览器状态

浏览器（多实例并行）：
  cdp [list]                   发现本机已开 remote debugging 的浏览器
  cdp attach <port>|--all      接管指定/全部浏览器（不重启、不关闭）
  cdp detach <id>              停止接管

导航：
  back / forward / refresh     后退 / 前进 / 刷新

调试：
  network requests [filter]    查看网络请求
  console [--clear]            查看/清空控制台
  errors [--clear]             查看/清空 JS 错误
  trace start|stop|status      录制用户操作
  history search|domains       查看浏览历史
  daemon [start|status|stop]   管理 daemon（start: 后台启动）

选项：
  --json               以 JSON 格式输出
  --port <n>           指定 Chrome CDP 端口
  --jq <expr>          对 JSON 输出应用 jq 过滤（直接作用于数据，跳过 id/success 信封）
  -i, --interactive    只输出可交互元素（snapshot 命令）
  --highlight          在页面上画出 ref 编号框，供人对照反馈（snapshot 命令）
  -c, --compact        精简输出：去掉空结构节点，ref 写成 @12（snapshot 命令）
  -d, --depth <n>      限制树深度（snapshot 命令）
  -s, --selector <sel> 限定 CSS 选择器范围（snapshot 命令）
  --tab <tabId>        指定操作的标签页 ID
  --browser <id>       未指定 --tab 时把命令/新标签页路由到该浏览器（cdp list 的 ID）
  --mcp                启动 MCP server（用于 Claude Code / Cursor 等 AI 工具）
  --help, -h           显示帮助信息
  --version, -v        显示版本号
`.trim();

interface ParsedArgs {
  command: string | null;
  args: string[];
  flags: {
    json: boolean;
    help: boolean;
    version: boolean;
    interactive: boolean;
    compact: boolean;
    highlight?: boolean;
    depth?: number;
    selector?: string;
    tab?: string;
    days?: number;
    jq?: string;
    port?: number;
    since?: string;
    /** `--browser` value; "" when given without one (site generate/heal switch). */
    browser?: string;
  };
}

/**
 * 解析命令行参数
 */
function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2); // 跳过 node 和脚本路径

  const result: ParsedArgs = {
    command: null,
    args: [],
    flags: {
      json: false,
      help: false,
      version: false,
      interactive: false,
      compact: false,
    },
  };

  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === "--json") {
      result.flags.json = true;
    } else if (arg === "--jq") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.jq = args[nextIdx];
        result.flags.json = true;
      }
    } else if (arg === "--port") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.port = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--help" || arg === "-h") {
      result.flags.help = true;
    } else if (arg === "--version" || arg === "-v") {
      result.flags.version = true;
    } else if (arg === "--highlight") {
      result.flags.highlight = true;
    } else if (arg === "--interactive" || arg === "-i") {
      result.flags.interactive = true;
    } else if (arg === "--compact" || arg === "-c") {
      result.flags.compact = true;
    } else if (arg === "--depth" || arg === "-d") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.depth = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--selector" || arg === "-s") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.selector = args[nextIdx];
      }
    } else if (arg === "--days") {
      skipNext = true;
      const nextIdx = args.indexOf(arg) + 1;
      if (nextIdx < args.length) {
        result.flags.days = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--id") {
      // --id 及其值由子命令通过 process.argv 自行解析，这里跳过
      skipNext = true;
    } else if (arg === "--tab") {
      // --tab 参数及其值，无论出现在命令前后都跳过
      skipNext = true;
    } else if (arg === "--browser") {
      // Global `--browser <id>` takes the next token only when it is a value, never
      // another option; `site generate/heal --browser` is a bare switch.
      const next = args[args.indexOf(arg) + 1];
      result.flags.browser = "";
      if (result.command !== "site" && next !== undefined && !next.startsWith("-")) {
        result.flags.browser = next;
        skipNext = true;
      }
    } else if (arg === "--intent") {
      // tab claim --intent <text>，由子命令通过 process.argv 解析
      skipNext = true;
    } else if (arg === "--since") {
      // --since 参数及其值，无论出现在命令前后都跳过
      skipNext = true;
    } else if (arg === "--method") {
      // --method 参数及其值，由子命令通过 process.argv 解析
      skipNext = true;
    } else if (arg === "--status") {
      // --status 参数及其值，由子命令通过 process.argv 解析
      skipNext = true;
    } else if (arg.startsWith("-")) {
      // 未知选项，忽略
    } else if (result.command === null) {
      result.command = arg;
    } else {
      result.args.push(arg);
    }
  }

  return result;
}

/**
 * 主函数
 */
async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);
  setJqExpression(parsed.flags.jq);
  setGlobalBrowser(parsed.flags.browser || undefined);
  setJsonOutput(parsed.flags.json);

  // 解析全局 --tab 参数
  const tabArgIdx = process.argv.indexOf('--tab');
  const globalTabId = tabArgIdx >= 0 && process.argv[tabArgIdx + 1]
    ? process.argv[tabArgIdx + 1]
    : undefined;

  // 解析全局 --since 参数
  const sinceArgIdx = process.argv.indexOf('--since');
  const globalSince = sinceArgIdx >= 0 && process.argv[sinceArgIdx + 1]
    ? process.argv[sinceArgIdx + 1]
    : undefined;

  // 处理全局选项
  if (parsed.flags.version) {
    console.log(VERSION);
    return;
  }

  if (process.argv.includes("--mcp")) {
    const mcpPath = fileURLToPath(new URL("./mcp.js", import.meta.url));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [mcpPath], { stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  if (!parsed.command) {
    console.log(HELP_TEXT);
    return;
  }

  if (parsed.flags.help && parsed.command !== "daemon") {
    console.log(HELP_TEXT);
    return;
  }

  // 路由到对应命令
  try {
    switch (parsed.command) {
      case "mode": {
        const action = parsed.args[0] ?? "status";
        if (!["status", "headed", "headless"].includes(action) || parsed.args.length > 1) {
          throw new Error("用法：ma-browser mode [status|headed|headless] [--browser <id|all>] [--focus]");
        }
        const focus = process.argv.includes("--focus");
        const nativeHeadless = process.argv.includes("--native");
        const browser = parsed.flags.browser || undefined;
        const detailResult = await browserModeDetail(action as BrowserModeAction, undefined, {
          ...(focus ? { focus: true } : {}),
          ...(nativeHeadless ? { nativeHeadless: true } : {}),
          ...(browser !== undefined ? { browser } : {}),
        });
        const result = detailResult.browserMode;
        if (parsed.flags.json) {
          console.log(JSON.stringify(
            detailResult.browserModes
              ? { ...result, browsers: detailResult.browserModes }
              : result,
          ));
        } else {
          const label =
            result.mode === "headed"
              ? "有头（显示窗口）"
              : result.mode === "headless"
                ? "无头（后台隐藏）"
                : "未连接";
          if (action === "status") {
            console.log(`浏览器模式：${label}；托盘：${result.trayRunning ? "运行中" : "未运行"}`);
          } else {
            const detail = result.changed
              ? (result.restarted ? "已完成热切换，标签页已保留" : "已无损切换，标签页与页面状态已保留")
              : "当前已是该模式";
            console.log(`浏览器模式：${label}（${detail}）；托盘：${result.trayRunning ? "运行中" : "未运行"}`);
          }
          if (detailResult.browserModes && detailResult.browserModes.length > 0) {
            for (const b of detailResult.browserModes) {
              const state = !b.connected
                ? "重连中"
                : !b.canToggle
                  ? `仅查看（${b.readonlyReason ?? "不支持隐藏"}）`
                  : b.mode === "headless"
                    ? "后台隐藏"
                    : "显示中";
              console.log(`  ${b.id.padEnd(6)} ${b.label} · ${b.tabs} 页 [${state}]`);
            }
          }
        }
        break;
      }

      case "open": {
        const url = parsed.args[0];
        if (!url) {
          console.error("错误：缺少 URL 参数");
          console.error("用法：ma-browser open <url> [--tab current|<tabId>]");
          process.exit(1);
        }
        // 解析 --tab 参数
        const tabIndex = process.argv.findIndex(a => a === "--tab");
        const tab = tabIndex >= 0 ? process.argv[tabIndex + 1] : undefined;
        await openCommand(url, { json: parsed.flags.json, tab });
        break;
      }

      case "snapshot": {
        await snapshotCommand({
          json: parsed.flags.json,
          interactive: parsed.flags.interactive,
          compact: parsed.flags.compact,
          maxDepth: parsed.flags.depth,
          selector: parsed.flags.selector,
          highlight: parsed.flags.highlight,
          tabId: globalTabId,
        });
        break;
      }

      case "click": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser click <ref>");
          console.error("示例：ma-browser click @5");
          process.exit(1);
        }
        await clickCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "hover": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser hover <ref>");
          console.error("示例：ma-browser hover @5");
          process.exit(1);
        }
        await hoverCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "check": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser check <ref>");
          console.error("示例：ma-browser check @5");
          process.exit(1);
        }
        await checkCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "uncheck": {
        const ref = parsed.args[0];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser uncheck <ref>");
          console.error("示例：ma-browser uncheck @5");
          process.exit(1);
        }
        await uncheckCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "fill": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser fill <ref> <text>");
          console.error('示例：ma-browser fill @3 "hello world"');
          process.exit(1);
        }
        if (text === undefined) {
          console.error("错误：缺少 text 参数");
          console.error("用法：ma-browser fill <ref> <text>");
          console.error('示例：ma-browser fill @3 "hello world"');
          process.exit(1);
        }
        await fillCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "type": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser type <ref> <text>");
          console.error('示例：ma-browser type @3 "append text"');
          process.exit(1);
        }
        if (text === undefined) {
          console.error("错误：缺少 text 参数");
          console.error("用法：ma-browser type <ref> <text>");
          console.error('示例：ma-browser type @3 "append text"');
          process.exit(1);
        }
        await typeCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "select": {
        const ref = parsed.args[0];
        const value = parsed.args[1];
        if (!ref) {
          console.error("错误：缺少 ref 参数");
          console.error("用法：ma-browser select <ref> <value>");
          console.error('示例：ma-browser select @4 "option1"');
          process.exit(1);
        }
        if (value === undefined) {
          console.error("错误：缺少 value 参数");
          console.error("用法：ma-browser select <ref> <value>");
          console.error('示例：ma-browser select @4 "option1"');
          process.exit(1);
        }
        await selectCommand(ref, value, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "upload": {
        const [target, ...files] = parsed.args;
        if (!target || files.length === 0) {
          console.error("错误：缺少 ref/selector 或文件路径");
          console.error("用法：ma-browser upload <ref|selector> <file...> [--force]");
          console.error('示例：ma-browser upload @7 C:\\Users\\me\\report.pdf');
          console.error('      ma-browser upload "input[type=file]" ./a.png ./b.png');
          process.exit(1);
        }
        await uploadCommand(target, files, {
          json: parsed.flags.json,
          tabId: globalTabId,
          force: process.argv.includes("--force"),
        });
        break;
      }

      case "eval": {
        const script = parsed.args[0];
        if (!script) {
          console.error("错误：缺少 script 参数");
          console.error("用法：ma-browser eval <script>");
          console.error('示例：ma-browser eval "document.title"');
          process.exit(1);
        }
        await evalCommand(script, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "get": {
        const attribute = parsed.args[0] as GetAttribute | undefined;
        if (!attribute) {
          console.error("错误：缺少属性参数");
          console.error("用法：ma-browser get <text|url|title> [ref]");
          console.error("示例：ma-browser get text @5");
          console.error("      ma-browser get url");
          process.exit(1);
        }
        if (!["text", "url", "title"].includes(attribute)) {
          console.error(`错误：未知属性 "${attribute}"`);
          console.error("支持的属性：text, url, title");
          process.exit(1);
        }
        const ref = parsed.args[1];
        await getCommand(attribute, ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "daemon": {
        const daemonSubcommand = parsed.args[0];
        if (daemonSubcommand === "status") {
          await statusCommand({ json: parsed.flags.json });
          break;
        }
        if (daemonSubcommand === "stop" || daemonSubcommand === "shutdown") {
          await shutdownCommand({ json: parsed.flags.json });
          break;
        }
        if (daemonSubcommand === "start") {
          await startCommand({ json: parsed.flags.json });
          break;
        }

        const daemonPath = getDaemonPath();
        const daemonArgs = process.argv.slice(3);
        const { spawn } = await import("node:child_process");
        const child = spawn(process.execPath, [daemonPath, ...daemonArgs], {
          stdio: "inherit",
        });
        child.on("exit", (code, signal) => {
          if (signal) {
            process.kill(process.pid, signal);
            return;
          }
          process.exit(code ?? 0);
        });
        return;
      }

      case "close": {
        await closeCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "back": {
        await backCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "forward": {
        await forwardCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "refresh": {
        await refreshCommand({ json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "screenshot": {
        const outputPath = parsed.args[0];
        await screenshotCommand(outputPath, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "wait": {
        const target = parsed.args[0];
        if (!target) {
          console.error("错误：缺少等待目标参数");
          console.error("用法：ma-browser wait <ms|@ref>");
          console.error("示例：ma-browser wait 2000");
          console.error("      ma-browser wait @5");
          process.exit(1);
        }
        await waitCommand(target, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "press": {
        const key = parsed.args[0];
        if (!key) {
          console.error("错误：缺少 key 参数");
          console.error("用法：ma-browser press <key>");
          console.error("示例：ma-browser press Enter");
          console.error("      ma-browser press Control+a");
          process.exit(1);
        }
        await pressCommand(key, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "scroll": {
        const direction = parsed.args[0];
        const pixels = parsed.args[1]; // 传 string，scrollCommand 内部解析
        if (!direction) {
          console.error("错误：缺少方向参数");
          console.error("用法：ma-browser scroll <up|down|left|right> [pixels]");
          console.error("示例：ma-browser scroll down");
          console.error("      ma-browser scroll up 500");
          process.exit(1);
        }
        await scrollCommand(direction, pixels, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "tab": {
        await tabCommand(parsed.args, { json: parsed.flags.json, globalTabId });
        break;
      }

      case "cdp": {
        await cdpCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "status": {
        await statusCommand({ json: parsed.flags.json });
        break;
      }

      case "frame": {
        const selectorOrMain = parsed.args[0];
        if (!selectorOrMain) {
          console.error("错误：缺少 selector 参数");
          console.error("用法：ma-browser frame <selector>");
          console.error('示例：ma-browser frame "iframe#editor"');
          console.error("      ma-browser frame main");
          process.exit(1);
        }
        if (selectorOrMain === "main") {
          await frameMainCommand({ json: parsed.flags.json, tabId: globalTabId });
        } else {
          await frameCommand(selectorOrMain, { json: parsed.flags.json, tabId: globalTabId });
        }
        break;
      }

      case "dialog": {
        const subCommand = parsed.args[0];
        if (!subCommand) {
          console.error("错误：缺少子命令");
          console.error("用法：ma-browser dialog <accept|dismiss> [text]");
          console.error("示例：ma-browser dialog accept");
          console.error('      ma-browser dialog accept "my input"');
          console.error("      ma-browser dialog dismiss");
          process.exit(1);
        }
        const promptText = parsed.args[1]; // accept 时可选的 prompt 文本
        await dialogCommand(subCommand, promptText, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "network": {
        const subCommand = parsed.args[0] || "requests";
        const urlOrFilter = parsed.args[1];
        // 解析 network 特有的选项
        const abort = process.argv.includes("--abort");
        const withBody = process.argv.includes("--with-body");
        const bodyIndex = process.argv.findIndex(a => a === "--body");
        const body = bodyIndex >= 0 ? process.argv[bodyIndex + 1] : undefined;
        const methodIndex = process.argv.findIndex(a => a === "--method");
        const method = methodIndex >= 0 ? process.argv[methodIndex + 1] : undefined;
        const statusIndex = process.argv.findIndex(a => a === "--status");
        const statusFilter = statusIndex >= 0 ? process.argv[statusIndex + 1] : undefined;
        await networkCommand(subCommand, urlOrFilter, { json: parsed.flags.json, abort, body, withBody, tabId: globalTabId, since: globalSince, method, status: statusFilter });
        break;
      }

      case "console": {
        const clear = process.argv.includes("--clear");
        await consoleCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "errors": {
        const clear = process.argv.includes("--clear");
        await errorsCommand({ json: parsed.flags.json, clear, tabId: globalTabId, since: globalSince });
        break;
      }

      case "trace": {
        const subCmd = parsed.args[0] as 'start' | 'stop' | 'status' | undefined;
        if (!subCmd || !['start', 'stop', 'status'].includes(subCmd)) {
          console.error("错误：缺少或无效的子命令");
          console.error("用法：ma-browser trace <start|stop|status>");
          console.error("示例：ma-browser trace start");
          console.error("      ma-browser trace stop");
          console.error("      ma-browser trace status");
          process.exit(1);
        }
        await traceCommand(subCmd, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "history": {
        const subCmd = parsed.args[0] as 'search' | 'domains' | undefined;
        if (!subCmd || !['search', 'domains'].includes(subCmd)) {
          console.error("错误：缺少或无效的子命令");
          console.error("用法：ma-browser history <search|domains> [query] [--days <n>]");
          console.error("示例：ma-browser history search github");
          console.error("      ma-browser history domains --days 7");
          process.exit(1);
        }
        const query = parsed.args.slice(1).join(' ');
        await historyCommand(subCmd, {
          json: parsed.flags.json,
          days: parsed.flags.days || 30,
          query,
        });
        break;
      }

      case "fetch": {
        const fetchUrl = parsed.args[0];
        if (!fetchUrl) {
          console.error("[error] fetch: <url> is required.");
          console.error("  Usage: ma-browser fetch <url> [--json] [--method POST] [--body '{...}']");
          console.error("  Example: ma-browser fetch https://www.reddit.com/api/me.json --json");
          process.exit(1);
        }
        // 解析 fetch 特有选项
        const methodIdx = process.argv.findIndex(a => a === "--method");
        const fetchMethod = methodIdx >= 0 ? process.argv[methodIdx + 1] : undefined;
        const fetchBodyIdx = process.argv.findIndex(a => a === "--body");
        const fetchBody = fetchBodyIdx >= 0 ? process.argv[fetchBodyIdx + 1] : undefined;
        const headersIdx = process.argv.findIndex(a => a === "--headers");
        const fetchHeaders = headersIdx >= 0 ? process.argv[headersIdx + 1] : undefined;
        const outputIdx = process.argv.findIndex(a => a === "--output");
        const fetchOutput = outputIdx >= 0 ? process.argv[outputIdx + 1] : undefined;
        await fetchCommand(fetchUrl, {
          json: parsed.flags.json,
          method: fetchMethod,
          body: fetchBody,
          headers: fetchHeaders,
          output: fetchOutput,
          tabId: globalTabId,
        });
        break;
      }

      case "site": {
        await siteCommand(parsed.args, {
          json: parsed.flags.json,
          jq: parsed.flags.jq,
          days: parsed.flags.days,
          tabId: globalTabId,
          browser: parsed.flags.browser !== undefined,
        });
        break;
      }

      case "star": {
        const { execSync } = await import("node:child_process");
        try {
          execSync("gh auth status", { stdio: "pipe" });
        } catch {
          console.error("需要先安装并登录 GitHub CLI: https://cli.github.com");
          console.error("  brew install gh && gh auth login");
          process.exit(1);
        }
        const repos = ["zzhan111/multi-agents-browser", "epiral/bb-sites"];
        for (const repo of repos) {
          try {
            execSync(`gh api user/starred/${repo} -X PUT`, { stdio: "pipe" });
            console.log(`⭐ Starred ${repo}`);
          } catch {
            console.log(`Already starred or failed: ${repo}`);
          }
        }
        console.log("\nThanks for your support! 🙏");
        break;
      }

      case "guide": {
        console.log(`How to turn any website into a ma-browser site adapter
=======================================================

1. REVERSE ENGINEER the API
   ma-browser network clear --tab <tabId>
   ma-browser refresh --tab <tabId>
   ma-browser network requests --filter "api" --with-body --json --tab <tabId>

2. TEST if direct fetch works (Tier 1)
   ma-browser eval "fetch('/api/endpoint',{credentials:'include'}).then(r=>r.json())" --tab <tabId>

   If it works → Tier 1 (Cookie auth, like Reddit/GitHub/Zhihu/Bilibili)
   If needs extra headers → Tier 2 (like Twitter: Bearer + CSRF token)
   If needs request signing → Tier 3 (like Xiaohongshu: Pinia store actions)

3. WRITE the adapter (one JS file per operation)

   /* @meta
   {
     "name": "platform/command",
     "description": "What it does",
     "domain": "www.example.com",
     "args": { "query": {"required": true, "description": "Search query"} },
     "readOnly": true,
     "example": "ma-browser site platform/command value"
   }
   */
   async function(args) {
     if (!args.query) return {error: 'Missing argument: query'};
     const resp = await fetch('/api/search?q=' + encodeURIComponent(args.query), {credentials: 'include'});
     if (!resp.ok) return {error: 'HTTP ' + resp.status, hint: 'Not logged in?'};
     return await resp.json();
   }

4. TEST it
   Save to ~/.bb-browser/sites/platform/command.js (private, takes priority)
   ma-browser site platform/command "test query" --json

5. CONTRIBUTE
   Option A (with gh CLI):
     git clone https://github.com/epiral/bb-sites && cd bb-sites
     git checkout -b feat-platform
     # add adapter files
     git push -u origin feat-platform
     gh pr create --repo epiral/bb-sites

   Option B (without gh CLI, using ma-browser itself):
     ma-browser site github/fork epiral/bb-sites
     git clone https://github.com/YOUR_USER/bb-sites && cd bb-sites
     git checkout -b feat-platform
     # add adapter files
     git push -u origin feat-platform
     ma-browser site github/pr-create epiral/bb-sites --title "feat(platform): add adapters" --head "YOUR_USER:feat-platform"

Private adapters:  ~/.bb-browser/sites/<platform>/<command>.js
Community:         ~/.bb-browser/bb-sites/ (via ma-browser site update)
Full guide:        https://github.com/epiral/bb-sites/blob/main/SKILL.md`);
        break;
      }

      default: {
        console.error(`错误：未知命令 "${parsed.command}"`);
        console.error("运行 ma-browser --help 查看可用命令");
        process.exit(1);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info = explainError(message);

    if (parsed.flags.json) {
      console.log(JSON.stringify({ success: false, ...info }));
    } else {
      console.error(`错误：${message}`);
      console.error(`提示：${info.hint}`);
      if (info.action) console.error(`下一步：${info.action}`);
    }

    process.exitCode = 1;
  }
}

main().finally(() => {
  // Defer hard exit past the current loop turn so libuv finishes closing async
  // handles (undici fetch on Windows Node 24 aborts with UV_HANDLE_CLOSING on
  // synchronous process.exit), while still bounding idle keep-alive sockets.
  setTimeout(() => process.exit(process.exitCode ?? 0), 25).unref();
});
