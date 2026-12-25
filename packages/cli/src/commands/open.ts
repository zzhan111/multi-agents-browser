/**
 * open 命令 - 打开指定 URL
 * 
 * 用法：
 *   ma-browser open <url>                # 在新 tab 中打开
 *   ma-browser open <url> --tab current  # 在当前 tab 中打开
 *   ma-browser open <url> --tab 123      # 在指定 tabId 的 tab 中打开
 *   ma-browser open <url> --group my-app # 放进标签组（不写时用当前项目名）
 *   ma-browser open <url> --front        # 打开时切到前台一次（默认留在后台）
 *   ma-browser open <url> --viewport 390x844 --mobile   # 第一次加载就按手机尺寸
 */

import { hintedError, viewportLabel } from "@ma-browser/shared";
import { generateId, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";
import { groupLines, newTabOptions } from "../tab-options.js";
import { getSiteHintForDomain } from "./site.js";

export interface OpenOptions {
  json?: boolean;
  tab?: string;  // "current" | tabId 数字字符串 | undefined（新建 tab）
}

export async function openCommand(
  url: string,
  options: OpenOptions = {}
): Promise<void> {
  // 验证 URL
  if (!url) {
    throw hintedError("bad_request", "Missing argument: URL", "缺少 URL 参数，看一下命令用法。", "ma-browser --help");
  }

  // 确保 Daemon 运行
  await ensureDaemonRunning();

  // 补全协议，但保留 about:blank、data:、file:、chrome: 等已有协议的地址
  // （"https://about:blank" 会让 Chrome 卡住）；localhost:3000 这类 host:port 仍补 https://
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^[^/:]+:\d/.test(url);
  const normalizedUrl = hasScheme ? url : "https://" + url;

  // 构造请求
  const request: Request = {
    id: generateId(),
    action: "open",
    url: normalizedUrl,
    ...newTabOptions(),
  };

  // 处理 --tab 参数
  if (options.tab !== undefined) {
    if (options.tab === "current") {
      // 使用当前活动 tab
      request.tabId = "current";
    } else {
      // Short IDs are hex (e.g. 427f): pass them verbatim, never parseInt.
      request.tabId = options.tab;
    }
  }
  // 不指定 --tab 时，tabId 为 undefined，扩展会创建新 tab

  // 发送请求
  const response: Response = await sendCommand(request);

  // 输出结果
  if (options.json) {
    console.log(JSON.stringify(response, null, 2));
  } else {
    if (response.success) {
      console.log(`已打开: ${response.data?.url ?? normalizedUrl}`);
      if (response.data?.title) {
        console.log(`标题: ${response.data.title}`);
      }
      if (response.data?.readyState && response.data.readyState !== "complete") {
        console.log(`注意: 页面还没加载完（readyState: ${response.data.readyState}），内容可能不全，可以先 snapshot 看看`);
      }
      if (response.data?.tabId) {
        console.log(`Tab ID: ${response.data.tabId}`);
      }
      if (response.data?.viewport?.emulated) console.log(`视口: ${viewportLabel(response.data.viewport)}`);
      for (const line of groupLines(response.data)) console.log(line);
      // 提示：如果该域名有 site adapter，引导使用
      const siteHint = getSiteHintForDomain(normalizedUrl);
      if (siteHint) {
        console.log(`\n💡 ${siteHint}`);
      }
    } else {
      console.error(`错误: ${response.error}`);
      process.exit(1);
    }
  }
}
