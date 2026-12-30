/**
 * fetch 命令 - 在浏览器上下文中执行 fetch()，自动处理同源路由
 *
 * 用法：
 *   ma-browser fetch <url> [options]
 *   ma-browser fetch https://www.reddit.com/api/me.json
 *   ma-browser fetch /api/me.json                     # 相对路径，用当前 tab 的 origin
 *   ma-browser fetch https://www.reddit.com/... --json
 *   ma-browser fetch https://x.com/... --method POST --body '{"query":"..."}'
 *
 * 本质：curl，但带浏览器登录态。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { hintedError, responseError } from "@ma-browser/shared";
import { generateId, type Request, type Response, type TabInfo } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { ensureDaemonRunning } from "../daemon-manager.js";

export interface FetchOptions {
  json?: boolean;
  method?: string;
  body?: string;
  bodyFile?: string;
  headers?: string;
  headersFile?: string;
  output?: string;
  tabId?: string | number;
}

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readOptionFile(
  filePath: string,
  optionName: "--body-file" | "--headers-file",
  readStdin: () => Promise<string>,
): Promise<string> {
  if (filePath === "-") {
    return stripUtf8Bom(await readStdin());
  }
  try {
    return stripUtf8Bom(readFileSync(filePath, "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const detail = code ? ` (${code})` : "";
    throw hintedError(
      "bad_request",
      `Cannot read ${optionName} "${filePath}"${detail}`,
      `无法读取 ${optionName} 指定的文件，请检查路径和权限。`,
      "",
    );
  }
}

function parseFetchHeaders(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw hintedError(
      "bad_request",
      "--headers must be a valid JSON object",
      "请求头必须是合法的 JSON 对象，例如 `{\"Authorization\":\"Bearer xxx\"}`。",
      "",
    );
  }
}

/** Resolve inline `--body`/`--headers` or file/stdin `--body-file`/`--headers-file` inputs. */
export async function resolveFetchOptions(
  options: FetchOptions,
  readStdin: () => Promise<string> = readStdinText,
): Promise<FetchOptions> {
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw hintedError(
      "bad_request",
      "Cannot pass both --body and --body-file",
      "不要同时传 `--body` 和 `--body-file`，只保留一个。",
      "ma-browser --help",
    );
  }
  if (options.headers !== undefined && options.headersFile !== undefined) {
    throw hintedError(
      "bad_request",
      "Cannot pass both --headers and --headers-file",
      "不要同时传 `--headers` 和 `--headers-file`，只保留一个。",
      "ma-browser --help",
    );
  }
  if (options.bodyFile === "-" && options.headersFile === "-") {
    throw hintedError(
      "bad_request",
      "Cannot read both --body-file and --headers-file from stdin (-)",
      "`--body-file` 和 `--headers-file` 不能同时用 `-` 读标准输入，请至少把其中一个写成文件。",
      "ma-browser --help",
    );
  }
  const resolved: FetchOptions = { ...options };
  if (options.bodyFile !== undefined) {
    resolved.body = await readOptionFile(options.bodyFile, "--body-file", readStdin);
  }
  if (options.headersFile !== undefined) {
    resolved.headers = await readOptionFile(options.headersFile, "--headers-file", readStdin);
  }
  if (resolved.headers) {
    parseFetchHeaders(resolved.headers);
  }
  return resolved;
}

/**
 * 精确匹配 tab 的 origin
 */
function matchTabOrigin(tabUrl: string, targetHostname: string): boolean {
  try {
    const tabHostname = new URL(tabUrl).hostname;
    return tabHostname === targetHostname || tabHostname.endsWith("." + targetHostname);
  } catch {
    return false;
  }
}

/**
 * 找到匹配域名的 tab，如果没有则新建
 */
async function ensureTabForOrigin(origin: string, hostname: string): Promise<string | number | undefined> {
  const listReq: Request = { id: generateId(), action: "tab_list" };
  const listResp: Response = await sendCommand(listReq);

  if (listResp.success && listResp.data?.tabs) {
    const matchingTab = listResp.data.tabs.find((tab: TabInfo) =>
      matchTabOrigin(tab.url, hostname)
    );

    if (matchingTab) {
      return matchingTab.tabId;
    }
  }

  const newResp: Response = await sendCommand({ id: generateId(), action: "tab_new", url: origin });
  if (!newResp.success) {
    throw responseError({ ...newResp, error: `Could not open ${origin}: ${newResp.error}` }, `Could not open ${origin}`);
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return newResp.data?.tabId;
}

/**
 * 构造浏览器内执行的 fetch JS 代码
 * 修复 Codex review: headers 通过 JSON.stringify 传入，不做字符串拼接
 */
export function buildFetchScript(url: string, options: FetchOptions): string {
  const method = (options.method || "GET").toUpperCase();
  const hasBody = options.body !== undefined && options.body !== "" && method !== "GET" && method !== "HEAD";

  // headers 通过 JSON.parse + JSON.stringify 安全传入，避免代码注入
  const headersExpr = options.headers ? JSON.stringify(parseFetchHeaders(options.headers)) : "{}";

  return `(async () => {
    try {
      const resp = await fetch(${JSON.stringify(url)}, {
        method: ${JSON.stringify(method)},
        credentials: 'include',
        headers: ${headersExpr}${hasBody ? `,\n        body: ${JSON.stringify(options.body)}` : ""}
      });
      const contentType = resp.headers.get('content-type') || '';
      let body;
      if (contentType.includes('application/json') && resp.status !== 204) {
        try { body = await resp.json(); } catch { body = await resp.text(); }
      } else {
        body = await resp.text();
      }
      return JSON.stringify({
        status: resp.status,
        contentType,
        body
      });
    } catch (e) {
      return JSON.stringify({ error: e.message });
    }
  })()`;
}

export async function fetchCommand(
  url: string,
  options: FetchOptions = {}
): Promise<void> {
  if (!url) {
    throw hintedError("bad_request", "Missing argument: url", "用法：ma-browser fetch <url> [--json] [--method POST] [--body '{...}'|--body-file <file|->]", "ma-browser --help");
  }

  const resolvedOptions = await resolveFetchOptions(options);
  const script = buildFetchScript(url, resolvedOptions);

  await ensureDaemonRunning();

  const isAbsolute = url.startsWith("http://") || url.startsWith("https://");
  let targetTabId = resolvedOptions.tabId;

  if (isAbsolute) {
    let origin: string;
    let hostname: string;
    try {
      const parsed = new URL(url);
      origin = parsed.origin;
      hostname = parsed.hostname;
    } catch {
      throw hintedError("bad_request", `Invalid URL: ${url}`, "网址要写完整，例如 https://example.com/api", "ma-browser --help");
    }

    if (!targetTabId) {
      targetTabId = await ensureTabForOrigin(origin, hostname);
    }
  }

  const evalReq: Request = { id: generateId(), action: "eval", script, tabId: targetTabId };
  const evalResp: Response = await sendCommand(evalReq);

  if (!evalResp.success) {
    throw responseError(evalResp, "Fetch failed");
  }

  const rawResult = evalResp.data?.result;
  if (rawResult === undefined || rawResult === null) {
    throw new Error("Fetch returned no result");
  }

  let result: { status?: number; contentType?: string; body?: unknown; error?: string };
  try {
    result = typeof rawResult === "string" ? JSON.parse(rawResult) : rawResult as typeof result;
  } catch {
    console.log(rawResult);
    return;
  }

  if (result.error) {
    throw new Error(`Fetch error: ${result.error}`);
  }

  // 写文件
  if (resolvedOptions.output) {
    const content = typeof result.body === "object"
      ? JSON.stringify(result.body, null, 2)
      : String(result.body);
    writeFileSync(resolvedOptions.output, content, "utf-8");
    console.log(`已写入 ${resolvedOptions.output} (${result.status}, ${content.length} bytes)`);
    return;
  }

  // 输出
  if (typeof result.body === "object") {
    console.log(JSON.stringify(result.body, null, 2));
  } else {
    console.log(result.body);
  }
}
