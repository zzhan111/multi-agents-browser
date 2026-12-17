/**
 * eval 命令 - 在当前页面执行 JavaScript
 * 用法：ma-browser eval "<js>"
 */

import { hintedError } from "@ma-browser/shared";
import { generateId, wrapUntrusted, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface EvalOptions {
  json?: boolean;
  tabId?: string | number;
}

export async function evalCommand(
  script: string,
  options: EvalOptions = {}
): Promise<void> {
  // 验证 script
  if (!script) {
    throw hintedError("bad_request", "Missing argument: script", "缺少 script 参数，看一下命令用法。", "ma-browser --help");
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: "eval",
    script,
    tabId: options.tabId,
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.success) {
      const result = response.data?.result;
      const text = response.data?.noReturnValue || result === undefined
        ? "(脚本已执行，没有返回值。需要结果时用 return 或写成表达式 / ran, no return value)"
        : typeof result === "object" && result !== null ? JSON.stringify(result, null, 2) : String(result);
      console.log(wrapUntrusted(text));
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
