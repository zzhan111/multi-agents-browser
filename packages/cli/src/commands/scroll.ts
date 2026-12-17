/**
 * scroll 命令 - 滚动页面
 * 用法：ma-browser scroll <direction> [pixels]
 *
 * direction: up | down | left | right
 * pixels: 滚动像素数，默认 300
 */

import { hintedError } from "@ma-browser/shared";
import { generateId, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface ScrollOptions {
  json?: boolean;
  tabId?: string | number;
}

export type ScrollDirection = "up" | "down" | "left" | "right";

const VALID_DIRECTIONS: ScrollDirection[] = ["up", "down", "left", "right"];
const DEFAULT_PIXELS = 300;

export async function scrollCommand(
  direction: string,
  pixels?: string,
  options: ScrollOptions = {}
): Promise<void> {
  // 验证 direction
  if (!direction) {
    throw hintedError("bad_request", "Missing argument: direction", "用法：ma-browser scroll <up|down|left|right> [pixels]", "ma-browser --help");
  }

  if (!VALID_DIRECTIONS.includes(direction as ScrollDirection)) {
    throw hintedError("bad_request", `Invalid scroll direction: ${direction}`, "滚动方向只能是 `up`、`down`、`left`、`right`。", "ma-browser --help");
  }

  // 解析 pixels
  let pixelValue = DEFAULT_PIXELS;
  if (pixels !== undefined) {
    pixelValue = parseInt(pixels, 10);
    if (isNaN(pixelValue) || pixelValue <= 0) {
      throw hintedError("bad_request", `Invalid pixel count: ${pixels}`, "像素值要写正整数，例如 ma-browser scroll down 500", "ma-browser --help");
    }
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: "scroll",
    direction: direction as ScrollDirection,
    pixels: pixelValue,
    tabId: options.tabId,
  };

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.success) {
      console.log(`已滚动: ${direction} ${pixelValue}px`);
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
