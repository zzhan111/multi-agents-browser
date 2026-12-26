/**
 * Client — routes all commands through the daemon HTTP API
 */

import type { Request, Response } from "@ma-browser/shared";
import { applyJq } from "./jq.js";
import { daemonCommand, ensureDaemon } from "./daemon-manager.js";

let jqExpression: string | undefined;

export function setJqExpression(expression?: string): void {
  jqExpression = expression;
}

function printJqResults(response: Response): never {
  const target = response.data ?? response;
  const results = applyJq(target, jqExpression || ".");
  for (const result of results) {
    console.log(typeof result === "string" ? result : JSON.stringify(result));
  }
  process.exit(0);
}

export function handleJqResponse(response: Response): void {
  if (jqExpression) {
    printJqResults(response);
  }
}

/** Print a response under --json. A failed command exits non-zero, as it does in text mode. */
export function printResponse(response: Response, indent = 2): void {
  console.log(JSON.stringify(response, null, indent));
  if (!response.success) process.exitCode = 1;
}

/** Global `--browser <id>` (parsed in index.ts): route commands without an explicit tab to that browser. */
let globalBrowser: string | undefined;
let jsonOutput = false;

export function setJsonOutput(json: boolean): void {
  jsonOutput = json;
}

export function setGlobalBrowser(id?: string): void {
  globalBrowser = id;
}

export async function sendCommand(request: Request): Promise<Response> {
  await ensureDaemon();
  const browser = globalBrowser;
  if (browser !== undefined && request.browser === undefined && !request.action.startsWith("cdp_")) {
    request.browser = browser;
  }
  const response = await daemonCommand(request);
  // Commands print `错误: ${response.error}`; in text mode carry the hint and next step along with it.
  if (!jsonOutput && response.success === false && (response.hint || response.action)) {
    response.error = [response.error, response.hint && `提示：${response.hint}`, response.action && `下一步：${response.action}`]
      .filter(Boolean)
      .join("\n");
  }
  return response;
}
