/**
 * wait 命令 - 等待指定时间或元素出现
 * 用法：
 *   ma-browser wait <ms>                    等待指定毫秒数
 *   ma-browser wait @<ref> [timeoutMs]      等 snapshot 里的元素出现并可见（默认最多 10 秒）
 *   ma-browser wait <css选择器> [timeoutMs] 等匹配选择器的元素出现并可见
 */

import { hintedError } from "@ma-browser/shared";
import { generateId, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface WaitOptions {
  json?: boolean;
  tabId?: string | number;
  /** 等元素时的超时毫秒数 */
  timeoutMs?: string;
}

/**
 * 判断是否是等待时间（纯数字）
 */
function isTimeWait(target: string): boolean {
  return /^\d+$/.test(target);
}

export async function waitCommand(
  target: string,
  options: WaitOptions = {}
): Promise<void> {
  if (!target) {
    throw hintedError("bad_request", "Missing argument: target", "用法：ma-browser wait <ms|@ref|选择器> [超时毫秒]", "ma-browser --help");
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  let request: Request;

  if (isTimeWait(target)) {
    // 等待时间模式
    const ms = parseInt(target, 10);
    request = {
      id: generateId(),
      action: "wait",
      waitType: "time",
      ms,
      tabId: options.tabId,
    };
  } else {
    // 等待元素模式：@ref 或 CSS 选择器
    let timeoutMs: number | undefined;
    if (options.timeoutMs !== undefined) {
      timeoutMs = Number(options.timeoutMs);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw hintedError("bad_request", `Invalid timeout: ${options.timeoutMs}`, "超时要写正整数毫秒数。", "ma-browser --help");
      }
    }
    request = {
      id: generateId(),
      action: "wait",
      waitType: "element",
      ...(target.startsWith("@") ? { ref: target.slice(1) } : { selector: target }),
      ms: timeoutMs,
      tabId: options.tabId,
    };
  }

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.success) {
      if (isTimeWait(target)) {
        console.log(`已等待 ${target}ms`);
      } else {
        console.log(`元素 ${target} 已出现`);
      }
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
