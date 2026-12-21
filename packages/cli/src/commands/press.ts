/**
 * press 命令 - 发送键盘按键
 * 用法：ma-browser press <key>
 *
 * key 只支持单个键："Enter", "Tab", "Escape", "Backspace", "ArrowUp" 等；单个字符会被打进输入框。
 * 组合键（如 "Control+a"）还不支持：daemon 的 press 不处理修饰键，只会按下最后那个键。
 */

import { hintedError } from "@ma-browser/shared";
import { generateId, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface PressOptions {
  json?: boolean;
  tabId?: string | number;
}

/**
 * 解析按键字符串，提取修饰键和主键
 * 例如：
 *   "Enter" -> { key: "Enter", modifiers: [] }
 *   "Control+a" -> { key: "a", modifiers: ["Control"] }
 *   "Control+Shift+Delete" -> { key: "Delete", modifiers: ["Control", "Shift"] }
 */
function parseKey(keyString: string): { key: string; modifiers: string[] } {
  const parts = keyString.split("+");
  const modifierNames = ["Control", "Alt", "Shift", "Meta"];

  const modifiers: string[] = [];
  let key = "";

  for (const part of parts) {
    if (modifierNames.includes(part)) {
      modifiers.push(part);
    } else {
      key = part;
    }
  }

  return { key, modifiers };
}

export async function pressCommand(
  keyString: string,
  options: PressOptions = {}
): Promise<void> {
  // 验证参数
  if (!keyString) {
    throw hintedError("bad_request", "Missing argument: key", "用法：ma-browser press <key>，例如 ma-browser press Enter", "ma-browser --help");
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 解析按键
  const { key, modifiers } = parseKey(keyString);

  if (!key) {
    throw hintedError("bad_request", "Invalid key format", "按键写法如 Enter、Tab、Escape；组合键还不支持。", "ma-browser --help");
  }

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: "press",
    key,
    modifiers,
    tabId: options.tabId,
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.success) {
      const displayKey = modifiers.length > 0 ? `${modifiers.join("+")}+${key}` : key;
      console.log(`已按下: ${displayKey}`);
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
