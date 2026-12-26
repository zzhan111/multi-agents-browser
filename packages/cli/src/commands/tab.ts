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
 */

import { hintedError } from "@ma-browser/shared";
import { generateId, type Request, type Response, type TabInfo } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { groupLines, newTabOptions, tabIdLines } from "../tab-options.js";

export interface TabOptions {
  json?: boolean;
  globalTabId?: string;
}

/**
 * 解析 tab 子命令
 * @param args 命令参数数组（已去掉 flags）
 * @param rawArgv 原始 process.argv（用于提取 --id）
 * @returns 解析后的子命令和参数
 */
function parseTabSubcommand(args: string[], rawArgv?: string[]): {
  action: "tab_list" | "tab_new" | "tab_select" | "tab_close" | "tab_claim" | "tab_release";
  url?: string;
  index?: number;
  tabId?: string;
  leaseMode?: "shared" | "exclusive";
  intent?: string;
  force?: boolean;
} {
  // --id takes a tab short ID (hex) verbatim; never parseInt it.
  let tabId: string | undefined;
  if (rawArgv) {
    const idIdx = rawArgv.indexOf("--id");
    if (idIdx >= 0 && rawArgv[idIdx + 1]) tabId = rawArgv[idIdx + 1];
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

  // If globalTabId is set and no explicit --id was provided, use globalTabId for close/select
  if (options.globalTabId && parsed.tabId === undefined && parsed.index === undefined) {
    if (parsed.action === "tab_close" || parsed.action === "tab_select" || parsed.action === "tab_claim" || parsed.action === "tab_release") {
      parsed.tabId = options.globalTabId;
    }
  }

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
    ...(parsed.action === "tab_new" ? newTabOptions() : {}),
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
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
      }
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
