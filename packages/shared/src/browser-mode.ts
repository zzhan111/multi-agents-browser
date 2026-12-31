import { clientCommandTimeoutMs } from "./command-timeouts.js";
import { DaemonTimeoutError, httpJson, readDaemonJson } from "./daemon-client.js";
import { daemonStartRecovery, hintedError } from "./errors.js";
import { generateId, type BrowserModeInfo, type BrowserWindowModeInfo, type Request, type Response } from "./protocol.js";
import { windowsStealth } from "./windows-stealth.js";

export type BrowserModeAction = "status" | "headed" | "headless" | "restart";

export type BrowserModeStatus = BrowserModeInfo;

export interface BrowserModeOptions {
  /** Bring the browser window to the foreground when switching to or already in `headed` mode. */
  focus?: boolean;
  /** Force Chromium `--headless=new` hot-swap instead of Windows zero-restart stealth mode. */
  nativeHeadless?: boolean;
  /** Target a specific browser ID or "all". */
  browser?: string;
}

async function detectTrayRunning(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  try {
    const res = await windowsStealth.status(0);
    return res.trayRunning;
  } catch {
    return false;
  } finally {
    // Close the helper in short-lived CLI callers so stdio listeners never hold the event loop open.
    windowsStealth.close();
  }
}

/**
 * Query or switch the managed browser between `headed` and `headless` modes
 * through the live daemon (zero-restart stealth window mode on Windows, or
 * hot-swap with logical tab rebinding as a fallback).
 */
export interface BrowserModeDetail {
  browserMode: BrowserModeStatus;
  browserModes?: BrowserWindowModeInfo[];
}

export async function browserModeDetail(
  action: BrowserModeAction,
  sessionId = process.env.BB_SESSION_ID ?? "default",
  options?: BrowserModeOptions,
): Promise<BrowserModeDetail> {
  if (action !== "status" && process.env.BB_SESSION_SCOPE === "read-only") {
    throw hintedError("permission", "A read-only session cannot switch the browser mode", "只读会话只能查看浏览器模式，不能切换。需要切换时请用户调整会话 scope（BB_SESSION_SCOPE）。", "ma-browser mode status");
  }

  const info = await readDaemonJson();
  if (!info) {
    if (action === "status") {
      return { browserMode: { mode: null, connected: false, trayRunning: await detectTrayRunning() } };
    }
    const start = daemonStartRecovery();
    throw hintedError("daemon_unreachable", "The daemon is not running", start.hint, start.action);
  }

  const request: Request = {
    id: generateId(),
    action: "browser_mode",
    modeAction: action,
    ...(options?.focus !== undefined ? { focus: options.focus } : {}),
    ...(options?.nativeHeadless !== undefined ? { nativeHeadless: options.nativeHeadless } : {}),
    ...(options?.browser !== undefined ? { browser: options.browser } : {}),
  };

  try {
    const resp = await httpJson<Response>(
      "POST",
      "/command",
      info,
      request,
      action === "status" ? 5_000 : clientCommandTimeoutMs(request),
      {
        resolveStatuses: [400, 403, 409, 503, 504],
        headers: { "X-BB-Session": sessionId },
      },
    );
    if (!resp.success || !resp.data?.browserMode) {
      // Keep the daemon's hint, action and code.
      throw Object.assign(new Error(resp.error || "Browser mode switch failed"), { hint: resp.hint, action: resp.action, code: resp.code });
    }
    return {
      browserMode: resp.data.browserMode,
      ...(resp.data.browserModes ? { browserModes: resp.data.browserModes } : {}),
    };
  } catch (error) {
    // With host "localhost" Node tries ::1 and 127.0.0.1 and rejects with an
    // AggregateError whose message is empty, so look at the code as well.
    const msg = error instanceof Error ? error.message : "";
    const code = (error as { code?: unknown } | null)?.code;
    const unreachable = /ECONNREFUSED|ECONNRESET|socket hang up/i.test(msg)
      || (typeof code === "string" && ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"].includes(code));
    if (!unreachable && !(error instanceof DaemonTimeoutError)) throw error;
    if (!unreachable && action !== "status") {
      throw hintedError("timeout", "Timed out waiting for the browser mode switch", "模式切换没有在时限内返回，可能还在进行。先查看当前模式再决定是否重试。", "ma-browser mode status");
    }
    // The tray and the daemon disagree (the tray thinks a daemon runs, the
    // advertised one is gone or not answering): say why and what to do, never
    // a raw socket error.
    const trayRunning = await detectTrayRunning();
    const down = unreachable ? daemonDown(info, trayRunning) : daemonStuck();
    if (action === "status") {
      return { browserMode: { mode: null, connected: false, trayRunning, ...down } };
    }
    throw hintedError("daemon_unreachable", down.reason, down.hint, down.action);
  }
}

function daemonDown(info: { host: string; port: number }, trayRunning: boolean): { reason: string; hint: string; action: string } {
  const reason = `No daemon is listening on ${info.host}:${info.port} from daemon.json (it exited or is restarting)`;
  if (trayRunning) {
    return { reason, hint: "托盘在运行，会自动重新拉起后台。等几秒再试；托盘显示「已停止」时，右键点「重启后台」。", action: "" };
  }
  const start = daemonStartRecovery();
  return { reason, hint: start.hint, action: start.action };
}

function daemonStuck(): { reason: string; hint: string; action: string } {
  return {
    reason: "The daemon is listening but did not answer the mode query within 5s",
    hint: "浏览器连接可能半死，命令一直超时。不用重启浏览器，重新连接即可，托盘菜单里的「重新连接」做的也是这件事。",
    action: "ma-browser daemon reconnect",
  };
}

export async function browserMode(
  action: BrowserModeAction,
  sessionId = process.env.BB_SESSION_ID ?? "default",
  options?: BrowserModeOptions,
): Promise<BrowserModeStatus> {
  return (await browserModeDetail(action, sessionId, options)).browserMode;
}
