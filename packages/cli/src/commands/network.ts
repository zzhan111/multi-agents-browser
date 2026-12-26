/**
 * network 命令 - 网络监控和拦截
 */

import { hintedError, responseError } from "@ma-browser/shared";
import { generateId, type Request } from "@ma-browser/shared";
import { printResponse, sendCommand } from "../client.js";

interface NetworkOptions {
  json?: boolean;
  abort?: boolean;
  body?: string;
  withBody?: boolean;
  tabId?: string | number;
  since?: string;        // "last_action" or a seq number
  method?: string;       // filter by HTTP method (GET, POST, etc.)
  status?: string;       // filter by status code (e.g. "200", "404")
}

export async function networkCommand(
  subCommand: string,
  urlOrFilter?: string,
  options: NetworkOptions = {}
): Promise<void> {
  // Parse since: if numeric string, convert to number
  let since: number | "last_action" | undefined;
  if (subCommand === "requests" && options.since) {
    const num = parseInt(options.since, 10);
    since = (!isNaN(num) && String(num) === options.since) ? num : (options.since as "last_action");
  }

  const request: Request = {
    id: generateId(),
    action: "network",
    networkCommand: subCommand as "requests" | "route" | "unroute" | "clear",
    url: subCommand === "route" || subCommand === "unroute" ? urlOrFilter : undefined,
    filter: subCommand === "requests" ? urlOrFilter : undefined,
    routeOptions: subCommand === "route" ? {
      abort: options.abort,
      body: options.body,
    } : undefined,
    withBody: subCommand === "requests" ? options.withBody : undefined,
    since,
    method: subCommand === "requests" ? options.method : undefined,
    status: subCommand === "requests" ? options.status : undefined,
    tabId: options.tabId,
  };
  const response = await sendCommand(request as Request);

  if (options.json) {
    printResponse(response, 0);
    return;
  }

  if (!response.success) {
    throw responseError(response, "Network command failed");
  }

  const data = response.data;

  switch (subCommand) {
    case "requests": {
      const requests = data?.networkRequests || [];
      if (requests.length === 0) {
        console.log("没有网络请求记录");
        console.log("提示: 使用 network requests 会自动开始监控");
      } else {
        console.log(`网络请求 (${requests.length} 条):\n`);
        for (const req of requests) {
          const status = req.failed 
            ? `FAILED (${req.failureReason})` 
            : (req.status ? `${req.status} ${req.statusText || ''}` : 'pending');
          console.log(`${req.method} ${req.url}`);
          console.log(`  类型: ${req.type}, 状态: ${status}`);
          if (options.withBody) {
            const requestHeaderCount = req.requestHeaders ? Object.keys(req.requestHeaders).length : 0;
            const responseHeaderCount = req.responseHeaders ? Object.keys(req.responseHeaders).length : 0;
            console.log(`  请求头: ${requestHeaderCount}, 响应头: ${responseHeaderCount}`);
            if (req.requestBody !== undefined) {
              const preview = req.requestBody.length > 200 ? `${req.requestBody.slice(0, 200)}...` : req.requestBody;
              console.log(`  请求体: ${preview}`);
            }
            if (req.responseBody !== undefined) {
              const preview = req.responseBody.length > 200 ? `${req.responseBody.slice(0, 200)}...` : req.responseBody;
              console.log(`  响应体: ${preview}`);
            }
            if (req.bodyError) {
              console.log(`  Body错误: ${req.bodyError}`);
            }
          }
          console.log("");
        }
      }
      break;
    }

    case "clear": {
      console.log("已清空网络请求记录");
      break;
    }

    default:
      throw hintedError("bad_request", `Unknown network subcommand: ${subCommand}`, "network 的子命令见 ma-browser --help。", "ma-browser --help");
  }
}
