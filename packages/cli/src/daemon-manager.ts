/**
 * Daemon manager - spawn, health-check, and communicate with the daemon process
 */

import { execFile, spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { Request, Response } from "@ma-browser/shared";
import {
  DAEMON_DIR,
  DAEMON_PORT,
  DaemonTimeoutError,
  daemonStartRecovery,
  clientCommandTimeoutMs,
  commandTimeoutMs,
  describeDaemonTimeout,
  hintedError,
  type DaemonInfo,
  RemoteError,
  inlineUploadFiles,
  readDaemonJson,
  httpJson,
  DaemonResponseDroppedError,
  withErrorInfo,
} from "@ma-browser/shared";
import { preferredCdpEndpoint } from "./cdp-discovery.js";

// ---------------------------------------------------------------------------
// Cached state
// ---------------------------------------------------------------------------

let cachedInfo: DaemonInfo | null = null;
let daemonReady = false;

let starting: Promise<void> | null = null;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function getDaemonPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = dirname(currentFile);
  const sameDirPath = resolve(currentDir, "daemon.js");
  if (existsSync(sameDirPath)) {
    return sameDirPath;
  }
  return resolve(currentDir, "../../daemon/dist/index.js");
}

/**
 * Ensure the daemon is running and ready to accept commands.
 * Probe the advertised HTTP endpoint first, then start a daemon if needed.
 * Browser discovery and launch are owned by the daemon.
 */
export async function ensureDaemon(): Promise<void> {
  if (!starting) starting = startOrConnect().finally(() => { starting = null; });
  return starting;
}

async function startOrConnect(): Promise<void> {
  // Over SSH every probe costs a round trip; this process already checked.
  if (daemonReady && cachedInfo?.remote) return;
  if (daemonReady && cachedInfo) {
    // Quick re-check: is the HTTP server still reachable?
    // We no longer gate on cdpConnected — the daemon may be in a connecting
    // state (cdpConnected=false / yellow) while the browser starts up or
    // recovers. The command handler already queues commands via
    // `cdp.waitUntilReady()`, so we must not kill and re-spawn in this state.
    try {
      const status = await httpJson<{ running?: boolean }>("GET", "/status", cachedInfo, undefined, 2000);
      if (status.running) {
        return;
      }
    } catch {}
    daemonReady = false;
    cachedInfo = null;
  }

  let info = await readDaemonJson();
  if (info?.remote) {
    // A remote daemon belongs to its own machine (the Windows tray): never start
    // one. No /status probe either: over SSH it would cost a round trip on every
    // command. The command itself reports a daemon that is not there.
    cachedInfo = info;
    daemonReady = true;
    return;
  }
  if (info) {
    try {
      const status = await httpJson<{ running?: boolean }>("GET", "/status", info, undefined, 2000);
      if (status.running) {
        cachedInfo = info;
        daemonReady = true;
        return;
      }
    } catch {}
  }

  // A deploy or install hands the daemon over to another one (scripts/install-linux.sh and
  // deploy-linux.sh write daemon-handover, holding the time in seconds it ends by, before they stop
  // the old daemon). Until then wait for the new daemon and never start one: a daemon started in
  // the gap would take the port from the service's.
  const until = handoverUntil();
  if (until > Date.now()) {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      info = await readDaemonJson();
      if (!info) continue;
      try {
        const status = await httpJson<{ running?: boolean }>("GET", "/status", info, undefined, 2000);
        if (status.running) {
          cachedInfo = info;
          daemonReady = true;
          return;
        }
      } catch {}
    }
    throw hintedError(
      "daemon_unreachable",
      "A deploy was handing the daemon over, and no daemon came up before it said it would be done",
      "部署或安装正在换 daemon，但约定的时间内新 daemon 没有起来，所以这里没有自己启动一个。看一下部署的输出和 daemon 日志。",
      "ma-browser daemon status",
    );
  }

  // A connect-only caller (a sandbox, an agent of a machine whose service owns
  // the daemon) never starts one, the same rule as the MCP server.
  if (["1", "true"].includes(process.env.MA_BROWSER_CONNECT_ONLY ?? "")) {
    throw hintedError(
      "daemon_unreachable",
      "No daemon is reachable, and MA_BROWSER_CONNECT_ONLY is set, so none was started",
      process.platform === "win32"
        ? "设置了 MA_BROWSER_CONNECT_ONLY，这里只连接、不自己启动 daemon。在托盘里启动 daemon 后再重试。"
        : "设置了 MA_BROWSER_CONNECT_ONLY，这里只连接、不自己启动 daemon。用下面的命令启动 daemon 后再重试。",
      daemonStartRecovery(true).action,
    );
  }
  // A daemon this process cannot see (another BB_BROWSER_HOME, a sandbox without
  // its daemon.json) may still hold the port: a second one would only fail to bind.
  const port = Number(process.env.BB_DAEMON_PORT) || DAEMON_PORT;
  if (await portTaken(port)) {
    throw hintedError(
      "daemon_unreachable",
      `127.0.0.1:${port} is already taken, but not by a daemon this process can use; none was started`,
      "端口上已经有程序在运行（多半是另一个环境里的 daemon），但这里读不到它的 daemon.json，所以没有再启动一个。确认 BB_BROWSER_HOME 指向那个 daemon 的目录后再试。",
      "",
    );
  }

  // Only forward an explicit preference; daemon owns discovery and launch.
  const cdpInfo = preferredCdpEndpoint();
  const cdpArgs = cdpInfo ? ["--cdp-host", cdpInfo.host, "--cdp-port", String(cdpInfo.port)] : [];

  // Spawn daemon process.
  // Suppress the console window on Windows (the MCP server is windowless).
  const daemonPath = getDaemonPath();
  const spawnOpts: Parameters<typeof spawn>[2] = {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  };
  const child = spawn(process.execPath, [daemonPath, ...cdpArgs], spawnOpts);
  child.on("error", () => {});
  child.unref();

  // Wait for daemon to become healthy (up to 10 seconds — includes Chrome launch time)
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    // Re-read daemon.json each iteration (daemon writes it on startup)
    info = await readDaemonJson();
    if (!info) continue;
    try {
      const status = await httpJson<{ running?: boolean }>("GET", "/status", info, undefined, 2000);
      if (status.running) {
        cachedInfo = info;
        daemonReady = true;
        return;
      }
    } catch {
      // Not ready yet
    }
  }

  throw hintedError(
    "daemon_unreachable",
    "The daemon did not become reachable within 10s of starting it",
    "daemon 没有在 10 秒内启动起来。查看它的状态和日志（~/.bb-browser/logs/daemon.log）再重试。",
    "ma-browser status",
  );
}

/** When the handover in <home>/daemon-handover ends (epoch ms), or 0 without one. */
function handoverUntil(): number {
  try {
    return Number(readFileSync(join(DAEMON_DIR, "daemon-handover"), "utf8").trim()) * 1000 || 0;
  } catch {
    return 0;
  }
}

/** Whether something accepts connections on this loopback port. */
function portTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Send a command to the daemon via POST /command.
 */
export async function daemonCommand(request: Request): Promise<Response> {
  if (!cachedInfo) {
    cachedInfo = await readDaemonJson();
  }
  if (!cachedInfo) {
    throw new Error("No daemon.json found; the daemon is not running");
  }
  // Send our per-action budget so the daemon enforces the caller's policy, and
  // wait slightly longer than it so its structured 504 timeout arrives first.
  const sent = cachedInfo.remote ? inlineUploadFiles(request) : request;
  const body: Request = { ...sent, timeoutMs: request.timeoutMs ?? commandTimeoutMs(request) };
  const clientTimeout = clientCommandTimeoutMs(body);
  try {
    // Failures carry a structured body (error, hint, action, code); pass it through instead of "Daemon HTTP 503: {...}".
    return withErrorInfo(await httpJson<Response>("POST", "/command", cachedInfo, body, clientTimeout, { resolveStatuses: [400, 503, 504] }));
  } catch (error) {
    if (error instanceof DaemonTimeoutError) {
      const info = await describeDaemonTimeout(cachedInfo, request.action, clientTimeout);
      throw hintedError(info.code ?? "timeout", info.error, info.hint, info.action);
    }
    if (error instanceof DaemonResponseDroppedError) {
      throw hintedError(
        "outcome_unknown",
        `outcome_unknown: the connection to the daemon dropped after "${request.action}" was sent; it may or may not have run`,
        "这条命令可能已经执行，也可能没有。为避免重复点击或重复填写，没有自动重发。请先 snapshot 查看页面现状，确认没生效再手动重试。",
        "ma-browser snapshot -i",
      );
    }
    throw error;
  }
}

/** Whether process `pid` still runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The pid of the process listening on loopback `port`: from `ss` on Linux and `netstat -ano` on
 * Windows (no PowerShell module to load, and its columns are not translated). Null when nothing
 * listens there or the system does not say.
 */
function listenerPid(port: number): Promise<number | null> {
  const [cmd, args] = process.platform === "win32" ? ["netstat", ["-ano", "-p", "TCP"]] : ["ss", ["-Hltnp", `sport = :${port}`]];
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5_000, windowsHide: true }, (_err, out) => {
      for (const line of String(out ?? "").split(/\r?\n/)) {
        const f = line.trim().split(/\s+/);
        // Linux: "LISTEN 0 511 127.0.0.1:19824 0.0.0.0:* users:(("node",pid=123,fd=21))".
        // Windows: "TCP 127.0.0.1:19824 0.0.0.0:0 LISTENING 123"; a listener's remote end is port 0.
        const pid = process.platform === "win32"
          ? (f[0] === "TCP" && f[1]?.endsWith(`:${port}`) && /:0$/.test(f[2] ?? "") ? Number(f[4]) : NaN)
          : (f[3]?.endsWith(`:${port}`) ? Number(/pid=(\d+)/.exec(line)?.[1]) : NaN);
        if (pid > 0) return resolve(pid);
      }
      resolve(null);
    });
  });
}

/**
 * Stop the daemon via POST /shutdown. It has stopped only when its port is free and the process
 * that listened there has exited (up to 15 s): the daemon answers at once, lets the port go about
 * 100 ms later and exits once its browsers are closed. The port is the one daemon.json names and
 * the one a new daemon takes (BB_DAEMON_PORT, else the default), so a stale or missing daemon.json
 * does not hide a daemon that still listens.
 * Returns false only when no daemon runs: nothing listens on either port.
 * Throws when it did not stop: an HTTP error, no answer in 5 s or a dropped connection, and the
 * port still taken or its process still running 15 s later; or a daemon on the new daemon's port
 * that daemon.json does not name, which cannot be asked to stop.
 */
export async function stopDaemon(): Promise<boolean> {
  const info = cachedInfo ?? (await readDaemonJson());
  const notStopped = (port: number, why: string) => hintedError(
    "daemon_busy",
    `The daemon did not stop: ${why}`,
    `daemon 没有退出，端口 ${port} 上的旧 daemon 可能还在运行；没有当作已停止。先看它的状态，结束它后再重试。`,
    "ma-browser daemon status",
  );
  if (info?.remote) {
    // A remote daemon's port here is an ssh forward, which stays open: its answer is all there is.
    try {
      await httpJson("POST", "/shutdown", info);
    } catch (error) {
      throw notStopped(info.port, error instanceof Error ? error.message : String(error));
    }
    daemonReady = false;
    cachedInfo = null;
    return true;
  }
  const ports = [...new Set([info?.port, Number(process.env.BB_DAEMON_PORT) || DAEMON_PORT].filter((p): p is number => !!p))];
  const listening: Array<{ port: number; pid: number | null }> = [];
  for (const port of ports) {
    if (await portTaken(port)) listening.push({ port, pid: (await listenerPid(port)) ?? (port === info?.port ? info.pid : null) });
  }
  if (!listening.length) return false;
  const unnamed = listening.find((l) => l.port !== info?.port);
  if (unnamed) {
    throw notStopped(unnamed.port, `127.0.0.1:${unnamed.port} is taken${unnamed.pid ? ` by pid ${unnamed.pid}` : ""}, but daemon.json ${info ? `names port ${info.port}` : "is missing"}, so it could not be asked to stop`);
  }
  let failed: unknown = null;
  try {
    await httpJson("POST", "/shutdown", info!);
  } catch (error) {
    failed = error;
  }
  daemonReady = false;
  cachedInfo = null;
  const [{ port, pid }] = listening;
  for (const deadline = Date.now() + 15_000; ; ) {
    const taken = await portTaken(port);
    const running = pid !== null && alive(pid);
    if (!taken && !running) return true;
    if (Date.now() >= deadline) {
      const asked = failed ? `asking it failed (${failed instanceof Error ? failed.message : String(failed)})` : "it was asked to";
      const still = taken ? `127.0.0.1:${port} was still taken` : `127.0.0.1:${port} is free but pid ${pid}, which listened there, still runs`;
      throw notStopped(port, `${asked}, and ${still} 15 s later`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Check if daemon is running by querying GET /status.
 */
export async function isDaemonRunning(): Promise<boolean> {
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info) return false;
  try {
    const status = await httpJson<{ running?: boolean }>("GET", "/status", info, undefined, 2000);
    return status.running === true;
  } catch {
    return false;
  }
}

/**
 * Get full daemon status (for the status command).
 */
export async function getDaemonStatus(): Promise<Record<string, unknown> | null> {
  const info = cachedInfo ?? (await readDaemonJson());
  if (!info) return null;
  // A remote daemon's failure (unreachable, not running) is reported as is, with
  // a timeout that allows for a slow link, never as "not running locally".
  if (info.remote) return await httpJson<Record<string, unknown>>("GET", "/status", info, undefined, 15_000);
  try {
    return await httpJson<Record<string, unknown>>("GET", "/status", info, undefined, 2000);
  } catch {
    return null;
  }
}

/**
 * Legacy alias for backward compatibility.
 * Commands that import ensureDaemonRunning will continue to work.
 */
export const ensureDaemonRunning = ensureDaemon;
