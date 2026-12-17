/**
 * download 命令 - 点击触发下载的元素，等浏览器下载完成，把文件存到本机
 * 用法：ma-browser download <ref|selector> [--out <dir>]
 *
 * 浏览器可能在另一台机器上（--remote）：文件内容随响应传回，写到本机 --out 目录
 * （默认 ~/Downloads/ma-browser），并核对 sha256。
 */

import path from "node:path";
import { DEFAULT_DOWNLOAD_DIR, generateId, saveDownload, type Request, type Response } from "@ma-browser/shared";
import { sendCommand } from "../client.js";
import { parseUploadTarget } from "./upload.js";

export interface DownloadOptions {
  json?: boolean;
  tabId?: string | number;
  out?: string;
}

export async function downloadCommand(target: string, options: DownloadOptions = {}): Promise<void> {
  const request: Request = {
    id: generateId(),
    action: "download",
    ...parseUploadTarget(target),
    tabId: options.tabId,
  };
  const response: Response = await sendCommand(request);
  const download = response.data?.download;
  if (response.success && download) {
    const saved = saveDownload(download, path.resolve(options.out ?? DEFAULT_DOWNLOAD_DIR));
    const { data: _data, ...meta } = download;
    if (options.json) {
      console.log(JSON.stringify({ ...response, data: { ...response.data, download: { ...meta, path: saved } } }, null, 2));
    } else {
      console.log(`已下载 ${meta.name} (${meta.size} bytes) → ${saved}`);
      console.log(`  sha256 ${meta.sha256}`);
    }
  } else if (options.json) {
    console.log(JSON.stringify(response, null, 2));
    process.exitCode = 1;
  } else {
    console.error(`错误: ${response.error}`);
    process.exit(1);
  }
}
