/**
 * tab 命令 - 标签页管理
 * 用法：
 *   ma-browser tab                    列出所有标签页
 *   ma-browser tab new [url]          新建标签页（选项同 open：--group、--front、--viewport 等）
 *   ma-browser tab <n>                切换到第 n 个标签页（按 index）
 *   ma-browser tab close [n]          关闭标签页（按 index）
 *   ma-browser tab select --id <id>   切换到指定 tabId 的标签页
 *   ma-browser tab close --id <id>    关闭指定 tabId 的标签页
 *   ma-browser tab claim [--id <id>] [--shared] [--intent <text>]  占用标签页（默认独占）
 *   ma-browser tab release [--id <id>] [--force]                   释放占用（--force 释放别的会话的独占）
 *   ma-browser tab snapshot           拍下浏览器的窗口、标签、顺序、分组，存进 ~/.bb-browser/backups/<日期>/
 *   ma-browser tab restore <file>     按快照原样复原（组外的标签不进任何组），再比对
 *   ma-browser tab compare <a> <b>    比对两个快照
 */

import { hintedError, shellArg, type TabSnapshotReport } from "@ma-browser/shared";
import { generateId, type Request, type Response, type TabInfo } from "@ma-browser/shared";
import { printResponse, sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { groupLines, newTabOptions, tabIdLines } from "../tab-options.js";

export interface TabOptions {
  json?: boolean;
}

/**
 * 解析 tab 子命令
 * @param args 命令参数数组（已去掉 flags）
 * @param rawArgv 原始 process.argv（用于提取 --id）
 * @returns 解析后的子命令和参数
 */
function parseTabSubcommand(args: string[], rawArgv?: string[]): {
  action: "tab_list" | "tab_new" | "tab_select" | "tab_close" | "tab_claim" | "tab_release" | "tab_snapshot";
  snapshotCommand?: "save" | "restore" | "compare";
  path?: string;
  files?: string[];
  url?: string;
  index?: number;
  tabId?: string;
  leaseMode?: "shared" | "exclusive";
  intent?: string;
  force?: boolean;
} {
  // --id takes a tab short ID (hex) verbatim; never parseInt it. The global --tab means the same here.
  let tabId: string | undefined;
  if (rawArgv) {
    for (const name of ["--id", "--tab"]) {
      const idx = rawArgv.indexOf(name);
      if (tabId === undefined && idx >= 0 && rawArgv[idx + 1]) tabId = rawArgv[idx + 1];
    }
  }

  if (args.length === 0) {
    return { action: "tab_list" };
  }

  const first = args[0];

  // tab list
  if (first === "list") {
    return { action: "tab_list" };
  }

  // tab new [url]
  if (first === "new") {
    return { action: "tab_new", url: args[1] };
  }

  // tab select <tabId|index> | --id <tabId>
  if (first === "select") {
    const target = tabId ?? args[1];
    if (target !== undefined) {
      return { action: "tab_select", tabId: target };
    }
    throw hintedError("bad_request", "Missing argument: tab ID", "用法：ma-browser tab select <tabId>，ID 用 tab list 里的短 ID。", "ma-browser tab list");
  }

  // tab close [n | --id <tabId>]
  if (first === "close") {
    if (tabId !== undefined) {
      return { action: "tab_close", tabId };
    }
    // Short IDs are hex (0a1b, 427f): never parseInt them. The daemon matches a
    // short ID first and treats only a plain 1-3 digit number as an index.
    if (args[1] !== undefined) {
      return { action: "tab_close", tabId: args[1] };
    }
    return { action: "tab_close" };
  }

  // tab claim [--id <tabId>] [--shared] [--intent <text>]
  if (first === "claim") {
    const intentIdx = rawArgv?.indexOf("--intent") ?? -1;
    return {
      action: "tab_claim",
      tabId,
      leaseMode: rawArgv?.includes("--shared") ? "shared" : "exclusive",
      intent: intentIdx >= 0 ? rawArgv?.[intentIdx + 1] : undefined,
    };
  }

  // tab release [--id <tabId>]
  if (first === "release") {
    return { action: "tab_release", tabId, force: rawArgv?.includes("--force") || undefined };
  }

  // tab snapshot | tab restore <file> | tab compare <before> <after>
  if (first === "snapshot") return { action: "tab_snapshot", snapshotCommand: "save" };
  if (first === "restore") return { action: "tab_snapshot", snapshotCommand: "restore", path: args[1] };
  if (first === "compare") return { action: "tab_snapshot", snapshotCommand: "compare", files: args.slice(1, 3) };

  // tab <n|tabId> - 切换到第 n 个或指定 ID 的标签页
  return { action: "tab_select", tabId: first };
}

/**
 * 格式化标签页列表输出
 */
function formatTabList(tabs: TabInfo[], activeIndex: number): string {
  const lines: string[] = [];
  lines.push(`标签页列表（共 ${tabs.length} 个，当前 #${activeIndex}）：`);

  for (const tab of tabs) {
    const prefix = tab.active ? "*" : " ";
    const title = tab.title || "(无标题)";
    const browser = tab.browser ? ` @${tab.browser}` : "";
    lines.push(`${prefix} [${tab.index}] ${tab.tab ?? ""}${browser} ${tab.url} - ${title}`);
  }

  return lines.join("\n");
}

export async function tabCommand(
  args: string[],
  options: TabOptions = {}
): Promise<void> {
  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 解析子命令
  const parsed = parseTabSubcommand(args, process.argv);

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: parsed.action,
    url: parsed.url,
    index: parsed.index,
    tabId: parsed.tabId,
    leaseMode: parsed.leaseMode,
    intent: parsed.intent,
    force: parsed.force,
    snapshotCommand: parsed.snapshotCommand,
    path: parsed.path,
    files: parsed.files,
    ...(parsed.action === "tab_new" ? newTabOptions() : {}),
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    printResponse(response);
  } else {
    if (response.success) {
      switch (parsed.action) {
        case "tab_list": {
          const tabs = response.data?.tabs ?? [];
          const activeIndex = response.data?.activeIndex ?? 0;
          console.log(formatTabList(tabs, activeIndex));
          break;
        }
        case "tab_new": {
          const url = response.data?.url ?? "about:blank";
          console.log(`已创建新标签页: ${url}`);
          for (const line of tabIdLines(response.data)) console.log(line);
          for (const line of groupLines(response.data)) console.log(line);
          break;
        }
        case "tab_select": {
          const title = response.data?.title ?? "(无标题)";
          const url = response.data?.url ?? "";
          console.log(`已切换到标签页 ${response.data?.tab ?? parsed.tabId ?? `#${parsed.index}`}: ${title}`);
          console.log(`  URL: ${url}`);
          break;
        }
        case "tab_close": {
          const closedTitle = response.data?.title ?? "(无标题)";
          console.log(`已关闭标签页: ${closedTitle}`);
          break;
        }
        case "tab_claim": {
          console.log(`已占用标签页 ${response.data?.tab}（${response.data?.lease}）`);
          break;
        }
        case "tab_release": {
          console.log(`已释放标签页 ${response.data?.tab}`);
          break;
        }
        case "tab_snapshot": {
          const d = response.data;
          if (d?.snapshotCounts) {
            console.log(`已拍快照: ${d.snapshotFile}`);
            console.log(`  ${d.snapshotCounts.windows} 个窗口，${d.snapshotCounts.tabs} 个标签，${d.snapshotCounts.groups} 个标签组`);
            console.log(`💡 重开时用 ma-browser tab restore ${shellArg(d.snapshotFile ?? "")}`);
          }
          if (d?.restored) {
            const r = d.restored;
            console.log(`已按快照复原: ${d.snapshotFile}`);
            console.log(`  新开 ${r.windowsCreated} 个窗口、${r.created} 个标签、${r.grouped} 个组，核对无误后关掉原来的 ${r.closed} 个标签`);
            console.log(`  复原后的快照: ${d.snapshotAfterFile}`);
          }
          if (d?.snapshotReport) for (const line of snapshotReportLines(d.snapshotReport)) console.log(line);
          break;
        }
      }
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}

/** A comparison for a person: the verdict, each difference, then page state apart. */
export function snapshotReportLines(report: TabSnapshotReport): string[] {
  const [w, t, g] = [report.counts.windows, report.counts.tabs, report.counts.groups];
  return [
    report.identical ? "比对：没有差异" : `比对：${report.differences.length} 处差异`,
    `  窗口 ${w[0]} → ${w[1]}，标签 ${t[0]} → ${t[1]}，标签组 ${g[0]} → ${g[1]}`,
    ...report.differences.map((d) => `  - ${d}`),
    ...(report.chromeDifferences?.length ? ["Chrome 自己恢复会话时和快照的差异（所以按快照重开了标签）：", ...report.chromeDifferences.map((d) => `  - ${d}`)] : []),
    ...(report.lost?.length ? ["重启丢掉的（不算差异，单独列出）：", ...report.lost.map((d) => `  - ${d}`)] : []),
    ...(report.confirm ? [`⚠️ 请确认：${report.confirm}`] : []),
    "页面内状态（单独列出，不算差异）：",
    ...report.pageState.map((p) => `  - ${p}`),
  ];
}
