/**
 * Shared daemon HTTP client utilities.
 *
 * Used by the CLI (daemon-manager) and the MCP server
 * to communicate with the ma-browser daemon process.
 */

import { browserDownRecovery, type ErrorInfo } from "./errors.js";
import { readFile } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { type RemoteConfig, RemoteError, refreshRemoteToken, remoteSocket, remoteTimeout, remoteToken, safeToResend, selectedRemote } from "./remote.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export const DAEMON_DIR = process.env.BB_BROWSER_HOME || join(homedir(), ".bb-browser");
export const DAEMON_JSON = join(DAEMON_DIR, "daemon.json");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DaemonInfo {
  pid: number;
  host: string;
  port: number;
  token: string;
  /** Set when the daemon is on another machine, reached over SSH (`--remote`). */
  remote?: RemoteConfig;
}

// ---------------------------------------------------------------------------
// daemon.json
// ---------------------------------------------------------------------------

export async function readDaemonJson(homeDir?: string): Promise<DaemonInfo | null> {
  // `--remote <name>`: the daemon lives on another machine. Its errors (not
  // configured, unreachable) propagate: falling back to a local daemon would
  // silently drive the wrong browser.
  const remote = homeDir ? undefined : selectedRemote();
  if (remote) return { pid: 0, host: "127.0.0.1", port: remote.port, token: await remoteToken(remote), remote };
  try {
    const file = homeDir || process.env.BB_BROWSER_HOME
      ? join(homeDir ?? process.env.BB_BROWSER_HOME!, "daemon.json")
      : DAEMON_JSON;
    const raw = await readFile(file, "utf8");
    const info = JSON.parse(raw) as DaemonInfo;
    if (
      typeof info.pid === "number" &&
      typeof info.host === "string" &&
      typeof info.port === "number" &&
      typeof info.token === "string"
    ) {
      info.host = await resolveDaemonHost(info.host);
      return info;
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// WSL → Windows host resolution
//
// The daemon is owned by the Windows tray and binds the wildcard address, but
// advertises loopback in daemon.json. An agent running *inside WSL2* can't
// reach Windows' 127.0.0.1 — WSL2 is a separate (Hyper-V NAT) network
// namespace. The Windows host is reachable at the default gateway instead.
// We rewrite loopback → that gateway IP so every WSL agent connects to the one
// Windows daemon with zero per-agent configuration.
// ---------------------------------------------------------------------------

/** Cached Windows host IP. `undefined` = not resolved yet; `null` = no WSL/gw. */
let cachedWindowsHostIp: string | null | undefined;

export function isWsl(): boolean {
  return process.platform === "linux" && /microsoft|wsl/i.test(release());
}

/**
 * Parse the default-route gateway from the contents of `/proc/net/route`.
 * The gateway is stored as little-endian hex, e.g. `0100A8C0` → `192.168.0.1`.
 */
export function parseDefaultGatewayHex(routeContent: string): string | null {
  for (const line of routeContent.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    // Columns: Iface Destination Gateway Flags RefCnt Use Metric Mask ...
    if (f.length > 2 && f[1] === "00000000" && f[2] !== "00000000") {
      const hex = f[2];
      if (!/^[0-9A-Fa-f]{8}$/.test(hex)) continue;
      return [
        parseInt(hex.slice(6, 8), 16),
        parseInt(hex.slice(4, 6), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(0, 2), 16),
      ].join(".");
    }
  }
  return null;
}

/** Parse the first `nameserver` IP out of `/etc/resolv.conf` contents. */
export function parseNameserver(resolvContent: string): string | null {
  const m = resolvContent.match(/^\s*nameserver\s+(\d+\.\d+\.\d+\.\d+)/m);
  return m ? m[1] : null;
}

async function getWindowsHostIp(): Promise<string | null> {
  if (cachedWindowsHostIp !== undefined) return cachedWindowsHostIp;
  let ip: string | null = null;
  // Primary: default gateway = the Windows host under WSL2 NAT.
  try {
    ip = parseDefaultGatewayHex(await readFile("/proc/net/route", "utf8"));
  } catch {}
  // Fallback: auto-generated resolv.conf points nameserver at the Windows host.
  if (!ip) {
    try {
      ip = parseNameserver(await readFile("/etc/resolv.conf", "utf8"));
    } catch {}
  }
  cachedWindowsHostIp = ip;
  return ip;
}

async function resolveDaemonHost(host: string): Promise<string> {
  // Explicit override wins — the deterministic escape hatch for when the
  // daemon isn't on loopback (e.g. a WSL agent pointing at the Windows daemon,
  // or auto-detection picking the wrong gateway). Port + token still come from
  // daemon.json, so token rotation on daemon restart is handled transparently.
  const override = process.env.BB_DAEMON_HOST;
  if (override) return override;
  // Default: on WSL, rewrite advertised loopback → the Windows host IP, since
  // WSL2's loopback is a separate network namespace from Windows.
  if (!isWsl()) return host;
  if (host !== "127.0.0.1" && host !== "localhost") return host;
  return (await getWindowsHostIp()) ?? host;
}

// ---------------------------------------------------------------------------
// Process liveness
// ---------------------------------------------------------------------------

export function isProcessAlive(pid: number): boolean {
  try {
    // ma-guard: allow — signal 0 only checks whether a process is alive
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

/**
 * Per-session IDs that agent hosts export to the shell commands they run.
 * Nested agents set their own on top of an outer host's, so Amp (whose
 * variables cover a whole orb or terminal) comes last.
 */
const HOST_SESSION_VARS: ReadonlyArray<readonly [host: string, name: string]> = [
  ["claude-code", "CLAUDE_CODE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["pi", "PI_SESSION_ID"],
  ["amp", "AMP_CURRENT_THREAD_ID"],
  ["amp", "AMP_THREAD_ID"],
];

/**
 * The caller's session ID: BB_SESSION_ID, else the agent host's session ID
 * (e.g. "claude-code:<id>"), else undefined, which the daemon treats as the
 * shared "default" session.
 */
export function defaultSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.BB_SESSION_ID) return env.BB_SESSION_ID;
  for (const [host, name] of HOST_SESSION_VARS) {
    const id = env[name]?.trim().replace(/[^\w.:-]/g, "_").slice(0, 128);
    if (id) return `${host}:${id}`;
  }
  return undefined;
}

/** Caller identity headers from BB_SESSION_ID (or the host's session ID) / BB_SESSION_LABEL / BB_SESSION_SCOPE. */
export function sessionHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const sessionId = defaultSessionId(env);
  return {
    ...(sessionId ? { "X-BB-Session": sessionId } : {}),
    ...(env.BB_SESSION_LABEL ? { "X-BB-Session-Label": env.BB_SESSION_LABEL } : {}),
    ...(env.BB_SESSION_SCOPE ? { "X-BB-Session-Scope": env.BB_SESSION_SCOPE } : {}),
  };
}

/**
 * The daemon accepted the connection (or never answered it) but sent no HTTP
 * response within the client timeout. Distinct from a structured daemon-side
 * command timeout, which arrives as a normal Response with `timeout` set.
 */
export class DaemonTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`Daemon request timed out after ${Math.round(timeoutMs / 1000)}s (no HTTP response from daemon)`);
    this.name = "DaemonTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export async function httpJson<T>(
  method: "GET" | "POST",
  urlPath: string,
  info: { host: string; port: number; token: string; remote?: RemoteConfig },
  body?: unknown,
  timeout = 5000,
  opts: { resolveStatuses?: readonly number[]; headers?: Record<string, string> } = {},
): Promise<T> {
  const remote = info.remote;
  if (!remote) return httpJsonOnce<T>(method, urlPath, info, body, timeout, opts);
  let refreshed = false;
  let resent = false;
  for (;;) {
    try {
      return await httpJsonOnce<T>(method, urlPath, info, body, timeout, opts);
    } catch (error) {
      // A remote daemon rotates its token on every restart: fetch it again once.
      if (error instanceof DaemonHttpError && error.status === 401 && !refreshed) {
        refreshed = true;
        info.token = await refreshRemoteToken(remote);
        continue;
      }
      // The shared SSH connection was stale: a read-only request goes again on a fresh one.
      if (error instanceof RemoteError && error.code === "remote_connection_lost" && !resent && safeToResend(method, body)) {
        resent = true;
        continue;
      }
      if (error instanceof DaemonTimeoutError) throw remoteTimeout(remote, timeout);
      throw error;
    }
  }
}

/** One-shot Agent whose only connection is an SSH stdio stream to the remote daemon. */
function remoteAgent(remote: RemoteConfig): Agent {
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = (() => remoteSocket(remote)) as unknown as Agent["createConnection"];
  return agent;
}

/**
 * The daemon had started to answer when the connection dropped (the SSH channel
 * or the socket closed in the middle of the body): the command reached it, so
 * whether it ran is unknown. Raised at once, not at the timeout.
 */
export class DaemonResponseDroppedError extends Error {
  constructor(cause: unknown) {
    super(`the connection dropped in the middle of the daemon's response (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
    this.name = "DaemonResponseDroppedError";
  }
}

class DaemonHttpError extends Error {
  constructor(readonly status: number, raw: string) {
    super(`Daemon HTTP ${status}: ${raw}`);
  }
}

function httpJsonOnce<T>(
  method: "GET" | "POST",
  urlPath: string,
  info: { host: string; port: number; token: string; remote?: RemoteConfig },
  body: unknown,
  timeout: number,
  opts: { resolveStatuses?: readonly number[]; headers?: Record<string, string> },
): Promise<T> {
  const remote = info.remote;
  return new Promise((resolveP, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = httpRequest(
      {
        hostname: info.host,
        port: info.port,
        path: urlPath,
        method,
        // Node uses createConnection only through an Agent; with agent:false it
        // would silently dial host:port on this machine instead.
        ...(remote ? { agent: remoteAgent(remote) } : {}),
        headers: {
          Authorization: `Bearer ${info.token}`,
          ...sessionHeaders(),
          ...(opts.headers ?? {}),
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const dropped = (cause: unknown) => {
          if (settled) return;
          settled = true;
          req.destroy();
          reject(new DaemonResponseDroppedError(cause));
        };
        res.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        res.on("aborted", () => dropped(new Error("aborted")));
        res.on("error", dropped);
        res.on("close", () => { if (!res.complete) dropped(new Error("closed before the end of the response")); });
        res.on("end", () => {
          settled = true;
          const raw = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 500;
          // Callers may opt in to receiving structured failure bodies (e.g. a
          // 504 command-timeout Response) instead of an opaque HTTP error.
          if (status >= 400 && opts.resolveStatuses?.includes(status)) {
            try {
              resolveP(JSON.parse(raw) as T);
              return;
            } catch {
              // fall through to the generic HTTP error
            }
          }
          if (status >= 400) {
            reject(new DaemonHttpError(status, raw));
            return;
          }
          try {
            resolveP(JSON.parse(raw) as T);
          } catch {
            reject(new Error(`Invalid JSON from daemon: ${raw}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new DaemonTimeoutError(timeout));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Timeout diagnosis
// ---------------------------------------------------------------------------

interface StatusProbe {
  cdpConnected?: boolean;
  health?: { state?: string; hint?: string; reasons?: string[] };
}

/**
 * Turn "the client gave up waiting" into an actionable error by probing
 * GET /status (2 s): if the daemon still answers, the command itself is stuck
 * (the daemon's own budget should have answered first — likely a wedged tab);
 * if it does not, the daemon event loop is blocked or it is restarting.
 */
export async function describeDaemonTimeout(
  info: { host: string; port: number; token: string },
  action: string,
  timeoutMs: number,
  probe: typeof httpJson = httpJson,
): Promise<ErrorInfo> {
  const head = `Command "${action}" got no response from the daemon within ${Math.round(timeoutMs / 1000)}s`;
  try {
    const status = await probe<StatusProbe>("GET", "/status", info, undefined, 2000);
    const health = status.health;
    // Check the browser connection before blaming a tab: a closed browser is not a wedged tab.
    if (status.cdpConnected === false) {
      return { error: `${head}: Chrome is disconnected from the daemon (CDP connection lost)`, code: "cdp_disconnected", ...browserDownRecovery() };
    }
    const state = health?.state ? ` Daemon health: ${health.state}${health.reasons?.length ? ` (${health.reasons.join("; ")})` : ""}.` : "";
    return {
      error: `${head}, but /status still answers — the command is stuck in the daemon (wedged tab or browser).${state}`,
      hint: health?.hint ?? "先处理页面上的对话框再重试；只能关闭当前会话打开或认领的标签，别的标签可能是用户的页面在忙，不要关闭它，稍后再试或告诉用户。",
      action: "ma-browser status",
      code: "timeout",
    };
  } catch {
    return {
      error: `${head}, and /status does not answer either — the daemon is unresponsive (event loop blocked) or restarting`,
      hint: process.platform === "win32"
        ? "daemon 没有响应（事件循环卡住或正在重启）。等几秒再试；一直这样就运行 ma-browser daemon shutdown 或在托盘里重启它。"
        : "daemon 没有响应（事件循环卡住或正在重启）。等几秒再试；一直这样就运行 ma-browser daemon shutdown 重启它。",
      action: "ma-browser status",
      code: "daemon_unreachable",
    };
  }
}
