/**
 * viewport 命令 - 让一个标签按手机尺寸显示
 * 用法：
 *   ma-browser viewport 390x844 [--dpr 3] [--mobile] [--touch]   设置尺寸
 *   ma-browser viewport --device iphone-15                       按设备预设设置（UA 也换成手机的）
 *   ma-browser viewport [status]                                 查看当前设置和页面实际读到的值
 *   ma-browser viewport reset                                    恢复浏览器窗口自己的尺寸
 *   ma-browser viewport devices                                  列出全部设备预设
 */

import { generateId, viewportLabel, type Request, type Response, type ResponseData } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { viewportSpec } from "../tab-options.js";

export interface ViewportOptions {
  json?: boolean;
  tabId?: string | number;
}

function report(data: ResponseData): string[] {
  const v = data.viewport;
  if (!v) return [];
  const lines = [v.emulated ? `视口: ${viewportLabel(v)}` : "视口: 没有模拟，用的是浏览器窗口自己的尺寸"];
  if (v.page) {
    lines.push(`页面读到: innerWidth ${v.page.innerWidth}，innerHeight ${v.page.innerHeight}，devicePixelRatio ${v.page.devicePixelRatio}，maxTouchPoints ${v.page.maxTouchPoints}`);
    lines.push(`UA: ${v.page.userAgent}`);
  }
  return lines;
}

export async function viewportCommand(args: string[], options: ViewportOptions = {}): Promise<void> {
  const first = args[0];
  const command = first === "status" || first === "reset" || first === "devices" ? first : undefined;
  // A bare name is a device, anything starting with a digit a size.
  const size = command || first === undefined || !/^\d/.test(first) ? undefined : first;
  const spec = viewportSpec(size);
  if (!command && first !== undefined && size === undefined && spec.device === undefined) spec.device = first;
  const setting = !command && Object.keys(spec).length > 0;

  await ensureDaemonRunning();
  const request: Request = {
    id: generateId(),
    action: "viewport",
    viewportCommand: setting ? "set" : command ?? "status",
    ...(setting ? { viewport: spec } : {}),
    tabId: options.tabId,
  };
  const response: Response = await sendCommand(request);

  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else if (!response.success) {
    console.error(`错误: ${response.error}`);
    process.exit(1);
  } else if (response.data?.devices) {
    for (const d of response.data.devices) console.log(`${(d.device ?? "").padEnd(18)} ${viewportLabel({ ...d, device: undefined }).padEnd(32)} ${d.label}`);
  } else {
    for (const line of report(response.data ?? {})) console.log(line);
  }
}
