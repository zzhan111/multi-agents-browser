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
import { viewportCommand } from "./commands/viewport.js";
import { waitCommand } from "./commands/wait.js";
import { pressCommand } from "./commands/press.js";
import { scrollCommand } from "./commands/scroll.js";
import { backCommand, forwardCommand, refreshCommand } from "./commands/nav.js";
import { checkCommand, uncheckCommand } from "./commands/check.js";
import { selectCommand } from "./commands/select.js";
import { uploadCommand } from "./commands/upload.js";
import { downloadCommand } from "./commands/download.js";
import { remoteCommand } from "./commands/remote.js";
import { evalCommand } from "./commands/eval.js";
import { snapshotReportLines, tabCommand } from "./commands/tab.js";
import { cdpCommand } from "./commands/cdp.js";
import { isolatedCommand } from "./commands/isolated.js";
import { frameCommand, frameMainCommand } from "./commands/frame.js";
import { dialogCommand } from "./commands/dialog.js";
import { networkCommand } from "./commands/network.js";
import { consoleCommand } from "./commands/console.js";
import { errorsCommand } from "./commands/errors.js";
import { traceCommand } from "./commands/trace.js";
import { fetchCommand } from "./commands/fetch.js";
import { siteCommand } from "./commands/site.js";
import { historyCommand } from "./commands/history.js";
import { reconnectCommand, shutdownCommand, startCommand, statusCommand } from "./commands/daemon.js";
import { getDaemonPath } from "./daemon-manager.js";
import { optionValue, VALUE_OPTIONS } from "./tab-options.js";
import { setGlobalBrowser, setJqExpression, setJsonOutput } from "./client.js";
import { BUILD_COMMIT, browserModeDetail, errorInfoOf, hintedError, quoteValue, selectedRemoteName, shellArg, setRemote, validRemoteName, type BrowserModeAction } from "@ma-browser/shared";

declare const __BB_BROWSER_VERSION__: string;

const VERSION = __BB_BROWSER_VERSION__;

const HELP_TEXT = `
ma-browser - AI Agent 浏览器自动化工具

安装（从源码，npm 上的同名包只是保留名）：
  git clone https://github.com/zzhan111/multi-agents-browser && cd multi-agents-browser
  pnpm install && pnpm build
  Linux：scripts/install-linux.sh    Windows：把 bin 目录加进 PATH，再启动托盘
  其他平台见 README 的 Install 一节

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
  mode restart                 重启受管浏览器：先拍标签快照（拍不出就不重启），重启后与 Chrome 自己恢复的标签比对，不一样才按快照重开
  open <url> [--tab <id>]      打开 URL（默认开在后台新标签，不影响用户正在看的内容）
                               --front 打开时切到前台一次；--group <name> 放进标签组，--no-group 不进组
                               --viewport 390x844 [--dpr 3] [--mobile] [--touch] 或
                               --device <name>：第一次加载就按手机尺寸
  snapshot [-i] [-c] [-d <n>]  获取页面快照（--highlight 画出编号框）
  click <ref|selector> [--allow-opener] 点击元素，ref 或 CSS 选择器（--allow-opener 放行无特性 window.open，保留 window.opener）
  hover <ref>                  悬停元素
  fill <ref> <text>            填充输入框（清空后填入）
  type <ref> <text>            逐字符输入（不清空）
  check/uncheck <ref>          勾选/取消复选框
  select <ref> <val>           下拉框选择
  upload <ref|sel> <file...>   给文件 input 设置本地文件（--force 跳过 accept 校验）
  download <ref|sel> [--out <dir>] 点击下载链接，把文件存到本机（默认 ~/Downloads/ma-browser）
  press <key> [--allow-opener] 像真键盘一样按键：Enter、Backspace、Escape、Shift+Tab、Control+a 等
  scroll <dir> [px]            滚动页面

  在 Linux（X11 和 Wayland）上，标签如果仍是浏览器的活动标签，click、download 这类
  真实的鼠标点击或触摸会让 Chromium 把窗口拉到前台。要避开，就在离开前把浏览器切到
  别的标签，或者只在后台标签上操作。Windows 不受影响。这是 Chromium 150 起 Linux 版的
  行为，没有开关。

页面信息：
  get text|url|title <ref>     获取页面内容
  screenshot [path]            截图（后台标签直接截，不用切到前台；按物理像素）
  viewport <宽>x<高>           让这个标签按手机尺寸显示：--dpr <n>、--mobile、--touch
  viewport --device <name>     按设备预设设置，UA 也换成手机的；viewport devices 列出全部预设
  viewport [status|reset]      查看当前视口 / 恢复原样
  eval "<js>"                  执行 JavaScript
  fetch <url>                  带登录态的 HTTP 请求（支持 --body-file <file|->、--headers-file <file|->）

标签页：
  tab [list|new|close|<n>]     管理标签页（tab new 的选项同 open）
  tab select <id>              把标签切到前台，会打断用户，只在用户要看时用
  tab claim|release [--id]     独占/释放标签页（多 agent 互不干扰）；release 后标签归用户，移出 ma 建的组
  tab snapshot                 拍下窗口、标签、顺序、分组和组外标签，存进 ~/.bb-browser/backups/<日期>/
  tab restore <file>           按快照原样复原：组外的标签不进任何组，组名和颜色照旧，快照里没有的标签会关掉
  tab compare <before> <after> 比对两个快照，页面内状态单独列出
  status                       查看 daemon 与已接管浏览器状态

浏览器（多实例并行）：
  cdp [list]                   发现本机已开 remote debugging 的浏览器
  cdp attach <port>|--all      接管指定/全部浏览器（不重启、不关闭）
  cdp detach <id>              停止接管
  isolated start [--headed]    起一次性隔离浏览器（临时 profile，无登录态，默认无头）
  isolated stop <id>           关掉隔离浏览器并删除临时目录

导航：
  back / forward / refresh     后退 / 前进 / 刷新

调试：
  network requests [filter]    查看网络请求
  console [--clear]            查看/清空控制台
  errors [--clear]             查看/清空 JS 错误
  trace start|stop|status      录制用户操作
  history search|domains       查看浏览历史
  daemon [start|status|stop|reconnect]  管理 daemon（start: 后台启动；reconnect: 不重启浏览器，重连浏览器连接）

远程（经 SSH 按需连接另一台机器上的 daemon，不转发端口）：
  remote add <name> --ssh <host>  登记远程 daemon（写入 ~/.bb-browser/remotes.json）
  remote list                  列出已登记的远程
  --remote <name> <command>    对远程 daemon 执行命令，如 ma-browser --remote win tab list

选项：
  --json               以 JSON 格式输出（命令失败时退出码同样是 1）
  --port <n>           指定 Chrome CDP 端口
  --jq <expr>          对 JSON 输出应用 jq 过滤（直接作用于数据，跳过 id/success 信封）
  -i, --interactive    只输出可交互元素（snapshot 命令）
  --highlight          在页面上画出 ref 编号框，供人对照反馈（snapshot 命令）
  -c, --compact        精简输出：去掉空结构节点，ref 写成 @12（snapshot 命令）
  -d, --depth <n>      限制树深度（snapshot 命令）
  -s, --selector <词>   按关键词过滤：只留标签、角色、名字、xpath 或属性值含这个词的元素，不是 CSS 选择器（snapshot 命令）
  --tab <tabId>        指定操作的标签页 ID（标签在后台也能操作，不用先切过去）
  --group <name>       标签组名，同名复用（open、tab new）。不写时用当前目录所在 git 仓库的
                       目录名，不在仓库里用当前目录名
  --no-group           新标签不进任何组（open、tab new）。重开用户自己的标签时必须用它，或用 tab restore
  --remote <name>      命令发给登记过的远程 daemon（也可设 MA_BROWSER_REMOTE）
  --browser <id>       未指定 --tab 时把命令/新标签页路由到该浏览器（cdp list 的 ID）
  --mcp                启动 MCP server（用于 Claude Code / Cursor 等 AI 工具）
  --help, -h           显示帮助信息
  --version, -v        显示版本号
`.trim();

interface ParsedArgs {
  command: string | null;
  /** A --remote argument without a usable name: the CLI refuses to run. */
  badRemote?: string;
  /** An option the CLI does not know, one given twice, or a command's option before the command. */
  badOption?: { kind: "unknown" | "repeated" | "before_command"; option: string };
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
    /** `--remote <name>`: send commands to a daemon on another machine over SSH. */
    remote?: string;
    /** `--allow-opener`: skip background interception for featureless window.open on click/press. */
    allowOpener?: boolean;
  };
}

/**
 * 解析命令行参数
 */
/** Options that apply to every command and may stand before it. */
const GLOBAL_OPTIONS = new Set(["--json", "--jq", "--help", "--version", "--tab", "--browser", "--remote", "--port", "--since", "--mcp"]);
/** Every other option some command reads (from process.argv or optionValue). */
const COMMAND_OPTIONS = new Set([
  "--interactive", "--compact", "--depth", "--selector", "--highlight", "--days", "--id", "--out", "--ssh", "--daemon-json",
  ...VALUE_OPTIONS, "--intent", "--allow-opener", "--method", "--body", "--body-file", "--headers", "--headers-file", "--output",
  "--status", "--with-body", "--abort", "--clear", "--force", "--front", "--focus", "--native", "--shared", "--headed", "--all",
  "--allow-remote", "--mobile", "--touch", "--no-group",
]);
const SHORT_OPTIONS: Record<string, string> = { "-h": "--help", "-v": "--version", "-i": "--interactive", "-c": "--compact", "-d": "--depth", "-s": "--selector" };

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
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    // `site <adapter>` passes its own options on to the adapter: no checks there.
    if (arg.startsWith("-") && !/^-\d/.test(arg) && result.command !== "site" && !result.badOption) {
      const option = SHORT_OPTIONS[arg] ?? (/^--remote=/.test(arg) ? "--remote" : arg.replace(/=.*$/, ""));
      if (!GLOBAL_OPTIONS.has(option) && !COMMAND_OPTIONS.has(option) && !/^--?remote(?:$|[=_-])/.test(arg)) result.badOption = { kind: "unknown", option: arg };
      else if (seen.has(option)) result.badOption = { kind: "repeated", option };
      else if (result.command === null && COMMAND_OPTIONS.has(option)) result.badOption = { kind: "before_command", option };
      seen.add(option);
    }
    if (arg === "--json") {
      result.flags.json = true;
    } else if (arg === "--jq") {
      skipNext = true;
      const nextIdx = i + 1;
      if (nextIdx < args.length) {
        result.flags.jq = args[nextIdx];
        result.flags.json = true;
      }
    } else if (arg === "--port") {
      // A missing value must not swallow the next option (`--port --json`).
      skipNext = !args[i + 1]?.startsWith("-");
      const nextIdx = i + 1;
      if (skipNext && nextIdx < args.length) {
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
      const nextIdx = i + 1;
      if (nextIdx < args.length) {
        result.flags.depth = parseInt(args[nextIdx], 10);
      }
    } else if (arg === "--selector" || arg === "-s") {
      skipNext = true;
      const nextIdx = i + 1;
      if (nextIdx < args.length) {
        result.flags.selector = args[nextIdx];
      }
    } else if (arg === "--days") {
      skipNext = true;
      const nextIdx = i + 1;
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
      const next = args[i + 1];
      const bareSwitch = result.command === "site" && (result.args[0] === "generate" || result.args[0] === "heal");
      result.flags.browser = "";
      if (!bareSwitch && next !== undefined && !next.startsWith("-")) {
        result.flags.browser = next;
        skipNext = true;
      }
    } else if (/^--?remote(?:$|[=_-])/.test(arg)) {
      // --remote <name> or --remote=<name>. Anything else (no name, --remote-x,
      // -remote) is refused: falling back to the local daemon would drive the
      // user's own browser.
      const next = args[i + 1];
      if (arg === "--remote" && next !== undefined && !next.startsWith("-")) {
        result.flags.remote = next;
        skipNext = true;
      } else if (arg.startsWith("--remote=") && arg.length > "--remote=".length) {
        result.flags.remote = arg.slice("--remote=".length);
      } else {
        result.badRemote = arg;
      }
    } else if (arg === "--out") {
      // download --out <dir>，由子命令通过 process.argv 解析
      skipNext = true;
    } else if (arg === "--ssh" || arg === "--daemon-json") {
      // remote add 的参数，由子命令通过 process.argv 解析；值缺失（下一个是选项）时由 remote add 报错
      skipNext = !args[i + 1]?.startsWith("-");
    } else if (VALUE_OPTIONS.includes(arg)) {
      // open / tab new / viewport 的选项，由子命令通过 process.argv 解析；值缺失时由子命令报错
      skipNext = !args[i + 1]?.startsWith("--");
    } else if (arg === "--intent") {
      // tab claim --intent <text>，由子命令通过 process.argv 解析
      skipNext = true;
    } else if (arg === "--since") {
      // --since 参数及其值，无论出现在命令前后都跳过
      skipNext = true;
    } else if (arg === "--allow-opener") {
      result.flags.allowOpener = true;
    } else if (arg === "--method" || arg === "--body" || arg === "--body-file" || arg === "--headers" || arg === "--headers-file" || arg === "--output") {
      // fetch 的值选项，由子命令通过 optionValue 解析；允许 `-` 作为 stdin 值
      skipNext = args[i + 1] !== undefined && !args[i + 1].startsWith("--");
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

/** A usage mistake: printed like any error, with the usage lines as the hint (JSON under --json). */
function usageError(error: string, usage: string[] = []): Error {
  return hintedError("bad_request", error, usage.map((l) => l.trim()).join("\n") || "参数不对，看一下命令用法。", "ma-browser --help");
}

/**
 * 主函数
 */
async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);
  setJqExpression(parsed.flags.jq);
  setGlobalBrowser(parsed.flags.browser || undefined);
  setJsonOutput(parsed.flags.json);
  // `--remote status` with nothing after it took "status" as the remote's name.
  if (parsed.flags.remote !== undefined && !parsed.command && !parsed.flags.help && !parsed.flags.version && !process.argv.includes("--mcp")) {
    parsed.badRemote = `--remote ${parsed.flags.remote}`;
  }
  // `--remote ""` would select no remote, i.e. the local daemon and the user's own browser.
  if (parsed.flags.remote !== undefined && !parsed.flags.remote.trim()) parsed.badRemote = `--remote ${parsed.flags.remote}`;
  // A remote name that breaks the naming rule is refused here, before it can reach any error text or command.
  const remoteName = parsed.flags.remote ?? (process.env.MA_BROWSER_REMOTE || undefined);
  if (parsed.badRemote === undefined && remoteName !== undefined && !validRemoteName(remoteName)) {
    const info = errorInfoOf(hintedError("bad_request", `invalid remote name ${quoteValue(remoteName)}`, "远程名只能用英文字母、数字、- 和 _，以字母或数字开头。先查看已登记的远程。", "ma-browser remote list"));
    if (parsed.flags.json) console.log(JSON.stringify({ success: false, ...info }));
    else console.error(`错误：${info.error}\n提示：${info.hint}\n下一步：${info.action}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.badOption) {
    const { kind, option } = parsed.badOption;
    const error = kind === "unknown"
      ? usageError(`Unknown option ${quoteValue(option)}`, ["ma-browser 不认识这个选项，没有执行任何操作。用 `ma-browser --help` 查看命令和选项的写法。"])
      : kind === "repeated"
        ? usageError(`Option ${option} is given more than once`, ["同一个选项只能写一次，没有执行任何操作。删掉重复的那个再运行。"])
        : usageError(`Option ${option} stands before the command`, ["这个选项属于具体命令，要写在命令后面，例如 `ma-browser remote add <名字> --ssh <主机>`。没有执行任何操作。"]);
    const info = errorInfoOf(error);
    if (parsed.flags.json) console.log(JSON.stringify({ success: false, ...info }));
    else console.error(`错误：${error.message}\n提示：${info.hint}\n下一步：${info.action}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.badRemote !== undefined) {
    const error = usageError(`invalid remote option: ${quoteValue(parsed.badRemote)} needs a remote name followed by a command`, [
      "用法：ma-browser --remote <name> <command>",
      "示例：ma-browser --remote win tab list",
    ]);
    const info = errorInfoOf(error);
    if (parsed.flags.json) console.log(JSON.stringify({ success: false, ...info }));
    else console.error(`错误：${error.message}\n提示：${info.hint}\n下一步：${info.action}`);
    process.exitCode = 1;
    return;
  }
  setRemote(parsed.flags.remote);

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
    console.log(`${VERSION} (commit ${BUILD_COMMIT})`);
    return;
  }

  if (process.argv.includes("--mcp")) {
    const mcpPath = fileURLToPath(new URL("./mcp.js", import.meta.url));
    const { spawn } = await import("node:child_process");
    const remote = selectedRemoteName();
    const child = spawn(process.execPath, [mcpPath, ...(remote ? ["--remote", remote] : [])], { stdio: "inherit" });
    // Wait for the MCP server: returning would let main().finally() exit this
    // process (and close the client's stdio) before the server answers.
    process.exitCode = await new Promise<number>((resolve) => {
      child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      child.on("error", () => resolve(1));
    });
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
        if (!["status", "headed", "headless", "restart"].includes(action) || parsed.args.length > 1) {
          throw usageError("Invalid mode arguments", ["用法：ma-browser mode [status|headed|headless|restart] [--browser <id|all>] [--focus]"]);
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
            (result.mode === "headed"
              ? "有头（显示窗口）"
              : result.mode === "headless"
                ? "无头（不显示窗口）"
                : "未连接") + (result.health ? "，降级（命令持续超时）" : "");
          if (action === "status") {
            console.log(`浏览器模式：${label}；托盘：${result.trayRunning ? "运行中" : "未运行"}`);
            if (result.reason) console.log(`原因：${result.reason}`);
            if (result.hint) console.log(`提示：${result.hint}`);
            if (result.action) console.log(`下一步：${result.action}`);
          } else {
            const detail = result.changed
              ? (!result.restarted ? "已无损切换，标签页与页面状态已保留"
                : result.restartReport?.restoredBy === "chrome" ? "已重启浏览器：Chrome 自己恢复了标签页（含前进/后退历史）和窗口，与重启前的快照一致；页面重新加载，没提交的内容会丢"
                  : "已重启浏览器：Chrome 自己没能原样恢复，标签页按重启前的快照重开，前进/后退历史没了；页面重新加载，没提交的内容会丢")
              : "当前已是该模式";
            console.log(`浏览器模式：${label}（${detail}）；托盘：${result.trayRunning ? "运行中" : "未运行"}`);
            if (result.snapshotBefore) console.log(`重启前的快照：${result.snapshotBefore}\n重启后的快照：${result.snapshotAfter}`);
            if (result.restartReport) for (const line of snapshotReportLines(result.restartReport)) console.log(line);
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
          throw usageError("Missing argument: url", ["用法：ma-browser open <url> [--tab current|<tabId>] [--group <name> | --no-group] [--front] [--viewport <宽>x<高> [--dpr <n>] [--mobile] [--touch] | --device <name>]"]);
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
          throw usageError("Missing argument: ref or selector", ["用法：ma-browser click <ref|selector> [--allow-opener]", "示例：ma-browser click @5", "      ma-browser click 'button.submit'"]);
        }
        await clickCommand(ref, { json: parsed.flags.json, tabId: globalTabId, allowOpener: parsed.flags.allowOpener });
        break;
      }

      case "hover": {
        const ref = parsed.args[0];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser hover <ref>", "示例：ma-browser hover @5"]);
        }
        await hoverCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "check": {
        const ref = parsed.args[0];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser check <ref>", "示例：ma-browser check @5"]);
        }
        await checkCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "uncheck": {
        const ref = parsed.args[0];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser uncheck <ref>", "示例：ma-browser uncheck @5"]);
        }
        await uncheckCommand(ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "fill": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser fill <ref> <text>", '示例：ma-browser fill @3 "hello world"']);
        }
        if (text === undefined) {
          throw usageError("Missing argument: text", ["用法：ma-browser fill <ref> <text>", '示例：ma-browser fill @3 "hello world"']);
        }
        await fillCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "type": {
        const ref = parsed.args[0];
        const text = parsed.args[1];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser type <ref> <text>", '示例：ma-browser type @3 "append text"']);
        }
        if (text === undefined) {
          throw usageError("Missing argument: text", ["用法：ma-browser type <ref> <text>", '示例：ma-browser type @3 "append text"']);
        }
        await typeCommand(ref, text, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "select": {
        const ref = parsed.args[0];
        const value = parsed.args[1];
        if (!ref) {
          throw usageError("Missing argument: ref", ["用法：ma-browser select <ref> <value>", '示例：ma-browser select @4 "option1"']);
        }
        if (value === undefined) {
          throw usageError("Missing argument: value", ["用法：ma-browser select <ref> <value>", '示例：ma-browser select @4 "option1"']);
        }
        await selectCommand(ref, value, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "upload": {
        const [target, ...files] = parsed.args;
        if (!target || files.length === 0) {
          throw usageError("Missing argument: ref/selector or file path", ["用法：ma-browser upload <ref|selector> <file...> [--force]", '示例：ma-browser upload @7 C:\\Users\\me\\report.pdf', '      ma-browser upload "input[type=file]" ./a.png ./b.png']);
        }
        await uploadCommand(target, files, {
          json: parsed.flags.json,
          tabId: globalTabId,
          force: process.argv.includes("--force"),
        });
        break;
      }

      case "download": {
        const target = parsed.args[0];
        if (!target) {
          throw usageError("download: missing <ref|selector>", ["用法：ma-browser download <ref|selector> [--out <dir>]", "示例：ma-browser download @7 --out ./files"]);
        }
        const outIdx = process.argv.indexOf("--out");
        await downloadCommand(target, {
          json: parsed.flags.json,
          tabId: globalTabId,
          out: outIdx >= 0 ? process.argv[outIdx + 1] : undefined,
        });
        break;
      }

      case "remote": {
        remoteCommand(parsed.args[0], parsed.args[1], { json: parsed.flags.json });
        break;
      }

      case "eval": {
        const script = parsed.args[0];
        if (!script) {
          throw usageError("Missing argument: script", ["用法：ma-browser eval <script>", '示例：ma-browser eval "document.title"']);
        }
        await evalCommand(script, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "get": {
        const attribute = parsed.args[0] as GetAttribute | undefined;
        if (!attribute) {
          throw usageError("Missing argument: attribute", ["用法：ma-browser get <text|url|title> [ref]", "示例：ma-browser get text @5", "      ma-browser get url"]);
        }
        if (!["text", "url", "title"].includes(attribute)) {
          throw usageError(`Unknown attribute "${attribute}"`, ["支持的属性：`text`、`url`、`title`。"]);
        }
        const ref = parsed.args[1];
        await getCommand(attribute, ref, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "daemon": {
        const daemonSubcommand = parsed.args[0];
        const remoteName = selectedRemoteName();
        if (remoteName && daemonSubcommand !== "status") {
          // The remote daemon belongs to its own machine (the Windows tray).
          throw Object.assign(new Error(`"daemon${daemonSubcommand ? ` ${daemonSubcommand}` : ""}" is not available with --remote ${remoteName}`), {
            hint: "远程 daemon 由它所在的机器管理（Windows 上是托盘），不能从这里启动或停止。",
            action: `ma-browser --remote ${shellArg(remoteName)} status`,
            code: "bad_request",
          });
        }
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
        if (daemonSubcommand === "reconnect") {
          await reconnectCommand({ json: parsed.flags.json });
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
        // close --id <tab> names the tab as --tab does (the option parser leaves --id to the command).
        const idAt = process.argv.indexOf("--id");
        await closeCommand({ json: parsed.flags.json, tabId: globalTabId ?? (idAt >= 0 ? process.argv[idAt + 1] : undefined) });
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

      case "viewport": {
        await viewportCommand(parsed.args, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "wait": {
        const target = parsed.args[0];
        if (!target) {
          throw usageError("Missing argument: target", ["用法：ma-browser wait <ms|@ref|选择器> [超时毫秒]", "示例：ma-browser wait 2000", "      ma-browser wait @5", "      ma-browser wait \"#result\" 15000"]);
        }
        await waitCommand(target, { json: parsed.flags.json, tabId: globalTabId, timeoutMs: parsed.args[1] });
        break;
      }

      case "press": {
        // A missing key is checked by pressCommand, with the same error as MCP.
        await pressCommand(parsed.args[0] ?? "", { json: parsed.flags.json, tabId: globalTabId, allowOpener: parsed.flags.allowOpener });
        break;
      }

      case "scroll": {
        const direction = parsed.args[0];
        const pixels = parsed.args[1]; // 传 string，scrollCommand 内部解析
        if (!direction) {
          throw usageError("Missing argument: direction", ["用法：ma-browser scroll <up|down|left|right> [pixels]", "示例：ma-browser scroll down", "      ma-browser scroll up 500"]);
        }
        await scrollCommand(direction, pixels, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "tab": {
        await tabCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "cdp": {
        await cdpCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "isolated": {
        await isolatedCommand(parsed.args, { json: parsed.flags.json });
        break;
      }

      case "status": {
        await statusCommand({ json: parsed.flags.json });
        break;
      }

      case "frame": {
        const selectorOrMain = parsed.args[0];
        if (!selectorOrMain) {
          throw usageError("Missing argument: selector", ["用法：ma-browser frame <selector>", '示例：ma-browser frame "iframe#editor"', "      ma-browser frame main"]);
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
          throw usageError("Missing subcommand", ["用法：ma-browser dialog <accept|dismiss> [text]", "示例：ma-browser dialog accept", '      ma-browser dialog accept "my input"', "      ma-browser dialog dismiss"]);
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
          throw usageError("Missing or invalid subcommand", ["用法：ma-browser trace <start|stop|status>", "示例：ma-browser trace start", "      ma-browser trace stop", "      ma-browser trace status"]);
        }
        await traceCommand(subCmd, { json: parsed.flags.json, tabId: globalTabId });
        break;
      }

      case "history": {
        const subCmd = parsed.args[0] as 'search' | 'domains' | undefined;
        if (!subCmd || !['search', 'domains'].includes(subCmd)) {
          throw usageError("Missing or invalid subcommand", ["用法：ma-browser history <search|domains> [query] [--days <n>]", "示例：ma-browser history search github", "      ma-browser history domains --days 7"]);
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
          throw usageError("Missing argument: url", ["用法：ma-browser fetch <url> [--json] [--method POST] [--body '{...}'|--body-file <file|->]", "示例：ma-browser fetch https://www.reddit.com/api/me.json --json"]);
        }
        await fetchCommand(fetchUrl, {
          json: parsed.flags.json,
          method: optionValue("--method"),
          body: optionValue("--body"),
          bodyFile: optionValue("--body-file"),
          headers: optionValue("--headers"),
          headersFile: optionValue("--headers-file"),
          output: optionValue("--output"),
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
        throw usageError(`Unknown command "${parsed.command}"`, ["运行 ma-browser --help 查看可用命令"]);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const info = errorInfoOf(error);

    // --jq turns on JSON output for the data; an error is printed as JSON only when --json was asked for.
    if (parsed.flags.json && (!parsed.flags.jq || process.argv.includes("--json"))) {
      console.log(JSON.stringify({ success: false, ...info }));
    } else {
      console.error(`错误：${message}`);
      // sendCommand already folded the daemon's hint into the message; print one set only.
      if (!message.includes("\n提示：")) {
        console.error(`提示：${info.hint}`);
        if (info.action) console.error(`下一步：${info.action}`);
      }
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
