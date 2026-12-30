/**
 * press 命令 - 像真键盘一样按一个键或组合键
 * 用法：ma-browser press <key>，例如 Enter、Backspace、Shift+Tab、Control+a
 *
 * daemon 发出真键盘的事件序列（key、code、keyCode、修饰键），浏览器自带的动作照常发生：
 * Backspace/Delete 删字，Enter 提交原生表单、在 textarea 里换行，Escape 关 dialog，
 * 方向键、Home、End 移光标，Control+a 全选。键名在 shared/keyboard.ts，写错时报错并给出正确写法。
 */

import { hintedError, keyComboProblem, parseKeyCombo } from "@ma-browser/shared";
import { generateId, type Request, type Response } from "@ma-browser/shared";
import { printResponse, sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { openedTabLines } from "../tab-options.js";

export interface PressOptions {
  json?: boolean;
  tabId?: string | number;
  allowOpener?: boolean;
}

export async function pressCommand(
  keyString: string,
  options: PressOptions = {}
): Promise<void> {
  // 没写键名或键名写错时直接报错，给出正确写法（和 MCP 同一套检查）
  const problem = keyComboProblem(keyString);
  if (problem) throw hintedError("bad_request", problem.error, problem.hint, problem.action);
  const { key, modifiers } = parseKeyCombo(keyString);

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: "press",
    key,
    modifiers,
    tabId: options.tabId,
    ...(options.allowOpener ? { allowOpener: true } : {}),
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    printResponse(response);
  } else {
    if (response.success) {
      const displayKey = modifiers.length > 0 ? `${modifiers.join("+")}+${key}` : key;
      console.log(`已按下: ${displayKey}`);
      for (const line of openedTabLines(response.data)) console.log(line);
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
