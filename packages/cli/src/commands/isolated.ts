/**
 * isolated 命令 - 一次性隔离浏览器（灰档）
 * 用法：
 *   ma-browser isolated start [--headed]   起一个临时 profile、随机回环端口的浏览器（默认无头）
 *   ma-browser isolated stop <id>          关掉它并删除临时目录
 * 起来后用 --browser <id> 把 open/tab new 路由到它；它没有任何登录态。
 */

import { generateId, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";

export interface IsolatedOptions {
  json?: boolean;
}

/** A usage mistake: English reason, Chinese hint, a command that works. */
function usage(error: string): Error {
  return Object.assign(new Error(error), {
    code: "bad_request",
    hint: "启动用 isolated start（加 --headed 开窗口），关闭用 isolated stop 加上 start 返回的浏览器 ID。",
    action: "ma-browser isolated start",
  });
}

export async function isolatedCommand(args: string[], options: IsolatedOptions = {}): Promise<void> {
  const sub = args[0];
  let response: Response;
  if (sub === "start") {
    response = await sendCommand({ id: generateId(), action: "isolated_start", headed: process.argv.includes("--headed") });
  } else if (sub === "stop") {
    if (!args[1]) throw usage("isolated stop: missing browser id");
    response = await sendCommand({ id: generateId(), action: "isolated_stop", browser: args[1] });
  } else {
    throw usage(sub ? `isolated: unknown subcommand ${sub}` : "isolated: missing subcommand");
  }

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    if (!response.success) process.exitCode = 1;
    return;
  }
  if (!response.success) {
    throw Object.assign(new Error(response.error ?? "isolated command failed"), {
      code: response.code, hint: response.hint, action: response.action,
    });
  }
  const data = response.data ?? {};
  if (sub === "start") {
    const iso = data.isolated;
    console.log(`已启动隔离浏览器 ${data.browser}（${iso?.headed ? "有头" : "无头"}，临时 profile，没有任何登录态）`);
    console.log(`\u{1F4A1} 打开页面：ma-browser open <url> --browser ${data.browser}；用完关掉：ma-browser isolated stop ${data.browser}`);
  } else {
    console.log(`已关闭隔离浏览器 ${data.stopped}，临时目录已删除`);
  }
}
