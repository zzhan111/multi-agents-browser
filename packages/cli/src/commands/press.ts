/**
 * press 命令 - 发送键盘按键
 * 用法：ma-browser press <key>
 *
 * press 只把一个按键事件发给页面脚本，不触发浏览器自带的编辑和提交动作
 * （daemon 发 Input.dispatchKeyEvent 时不带 windowsVirtualKeyCode/code，Enter 也不发 \r）：
 * Tab 移焦点、单个字符、原生 select 的 ArrowDown、页面 JS 监听的 Enter/Escape、链接上的 Enter 能用；
 * Backspace/Delete 删字、Enter 提交表单或换行、Escape 关 dialog、方向键移光标不能用。
 * 组合键（如 "Control+a"）还不支持：daemon 不处理修饰键，只会按下最后那个键。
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
    throw hintedError("bad_request", "Invalid key format", "一次写一个键，如 Tab、Enter、Escape，组合键还不支持。press 只把按键发给页面脚本，不会删字、换行或提交表单；改文字用 fill，提交用 click 点提交按钮。", "ma-browser --help");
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
