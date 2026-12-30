import { httpJson, readDaemonJson, selectedRemoteName } from "@ma-browser/shared";
import { ensureDaemon, getDaemonStatus, stopDaemon } from "../daemon-manager.js";
import { checkDeploy } from "../deploy-check.js";

export interface DaemonOptions {
  json?: boolean;
}

export async function statusCommand(
  options: DaemonOptions = {}
): Promise<void> {
  const status = await getDaemonStatus();

  if (!status) {
    if (options.json) {
      console.log(JSON.stringify({ running: false }));
    } else {
      console.log("Daemon not running");
      console.log("\n\u{1F4A1} 启动: ma-browser daemon start");
    }
    return;
  }

  const deploy = checkDeploy(typeof status.commit === "string" ? status.commit : undefined);
  if (options.json) {
    console.log(JSON.stringify({ ...status, deploy }, null, 2));
    return;
  }

  // Human-readable output
  console.log(`Daemon running: ${status.running ? "yes" : "no"}`);
  console.log(`Commit:         ${deploy.running}${deployState(deploy)}`);
  console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
  console.log(`Uptime:         ${formatUptime(status.uptime as number)}`);
  console.log(`Global seq:     ${status.currentSeq ?? "N/A"}`);
  const health = status.health as HealthView | undefined;
  for (const line of formatHealth(health)) console.log(line);

  const browsers = status.browsers as Array<{
    id: string;
    connected: boolean;
    default: boolean;
    managed?: boolean;
    origin?: string;
    chromeVersion?: string;
    tabs?: number;
    lastError?: string;
    offline?: boolean;
    nextRetryAt?: string;
  }> | undefined;
  if (browsers && browsers.length > 0) {
    console.log(`\nBrowsers (${browsers.length}):`);
    for (const b of browsers) {
      const flags = [b.offline ? `offline${b.nextRetryAt ? `, next retry ${new Date(b.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false })}` : ""}` : b.connected ? "connected" : "disconnected", b.default ? "default" : "", b.managed ? "managed" : "", b.origin ?? ""].filter(Boolean).join(", ");
      console.log(`  ${b.id.padEnd(6)} ${flags}  tabs:${b.tabs ?? 0}${b.chromeVersion ? `  Chrome ${b.chromeVersion}` : ""}${b.lastError ? `  (${b.lastError})` : ""}`);
    }
  }

  const tabs = status.tabs as Array<{
    shortId: string;
    targetId: string;
    browser?: string;
    networkRequests: number;
    consoleMessages: number;
    jsErrors: number;
    lastActionSeq: number;
    crashed?: boolean;
    unresponsive?: boolean;
    unresponsiveReason?: string;
  }> | undefined;

  if (tabs && tabs.length > 0) {
    console.log(`\nTabs (${tabs.length}):`);
    for (const tab of tabs) {
      const active = tab.targetId === status.currentTargetId ? " *" : "";
      const state = tab.crashed
        ? "  [crashed]"
        : tab.unresponsive
          ? `  [unresponsive${tab.unresponsiveReason ? `: ${tab.unresponsiveReason}` : ""}]`
          : "";
      console.log(
        `  ${tab.shortId}${active}${tab.browser ? `  browser:${tab.browser}` : ""}  net:${tab.networkRequests} console:${tab.consoleMessages} err:${tab.jsErrors} seq:${tab.lastActionSeq}${state}`
      );
    }
  } else {
    console.log("\nNo tabs");
  }

  if (deploy.warning) {
    console.log(`\n⚠️ ${deploy.warning}`);
    if (deploy.action) console.log(`   更新：${deploy.action}`);
  }

  if (health && health.state !== "ok" && health.hint) {
    console.log(`\n⚠️ ${health.hint}`);
  } else if (status.cdpConnected === false) {
    console.log(selectedRemoteName()
      ? "\n⚠️ 远程主机上的 Chrome 没有连上 daemon。请在那台机器上处理（Windows 上看托盘），不要从这里重启。"
      : "\n⚠️ Chrome 未连接。运行 ma-browser daemon stop && ma-browser tab list 重新启动");
  } else {
    if (!selectedRemoteName()) console.log("\n\u{1F4A1} 停止: ma-browser daemon stop");
  }
}

export async function startCommand(
  options: DaemonOptions = {}
): Promise<void> {
  await ensureDaemon();
  const status = await getDaemonStatus();
  if (options.json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log("Daemon started");
    if (status) {
      console.log(`CDP connected:  ${status.cdpConnected ? "yes" : "no"}`);
      const tabs = status.tabs as Array<{ shortId: string }> | undefined;
      console.log(`Tabs:           ${tabs?.length ?? 0}`);
    }
  }
}

export async function shutdownCommand(
  options: DaemonOptions = {}
): Promise<void> {
  const ok = await stopDaemon();
  if (options.json) {
    console.log(JSON.stringify({ stopped: ok }));
  } else {
    console.log(ok ? "Daemon stopped" : "Daemon was not running");
  }
}

/** Re-open the daemon's CDP sockets to the same browsers (the tray's "重新连接"); never restarts a browser. */
export async function reconnectCommand(
  options: DaemonOptions = {}
): Promise<void> {
  const info = await readDaemonJson();
  if (!info) throw new Error("No daemon.json found. Is the daemon running?");
  const result = await httpJson<{ reconnected: number; total: number; health: { state: string; reasons: string[] } }>(
    "POST", "/api/reconnect", info, {}, 30_000,
  );
  if (options.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`已重新连接 ${result.reconnected}/${result.total} 个浏览器，健康状态：${result.health.state}`);
    if (result.health.reasons.length) console.log(`原因：${result.health.reasons.join("；")}`);
  }
}

/** Subset of the daemon's /status `health` block rendered by `status`. */
export interface HealthView {
  state: "ok" | "degraded" | "stalled" | "disconnected";
  reasons?: string[];
  hint?: string;
  lastCommandAt?: number | null;
  lastSuccessAt?: number | null;
  consecutiveTimeouts?: number;
  orphanedCommands?: number;
  eventLoopLagMs?: number;
  lastError?: { action: string; message: string; timeout?: { kind: string } } | null;
  inflight?: Array<{ action: string; ageMs: number; orphaned?: boolean }>;
}

/** Human-readable health lines (empty for daemons that predate `health`). */
export function formatHealth(health: HealthView | undefined, now = Date.now()): string[] {
  if (!health) return [];
  const ago = (t?: number | null) => (t ? `${formatUptime(Math.max(0, Math.floor((now - t) / 1000)))} ago` : "never");
  const lines = [
    `Health:         ${health.state}${health.reasons?.length ? ` (${health.reasons.join("; ")})` : ""}`,
    `Last command:   ${ago(health.lastCommandAt)}; last success: ${ago(health.lastSuccessAt)}`,
  ];
  if (health.consecutiveTimeouts) lines.push(`Timeouts:       ${health.consecutiveTimeouts} consecutive`);
  if (health.lastError) {
    const kind = health.lastError.timeout ? ` [${health.lastError.timeout.kind}]` : "";
    lines.push(`Last error:     ${health.lastError.action}${kind}: ${health.lastError.message.split(". ")[0]}`);
  }
  const stuck = (health.inflight ?? []).filter((c) => c.orphaned || c.ageMs >= 10_000);
  for (const c of stuck) {
    lines.push(`  in flight:    ${c.action} ${Math.round(c.ageMs / 1000)}s${c.orphaned ? " (timed out, still running)" : ""}`);
  }
  return lines;
}

function deployState(d: ReturnType<typeof checkDeploy>): string {
  if (d.unknown) return ` (${d.unknown})`;
  if (d.behind) return ` (落后 ${d.upstream} ${d.behind} 个提交)`;
  if (d.ahead) return ` (比 ${d.upstream} 多 ${d.ahead} 个提交)`;
  return ` (与 ${d.upstream} 一致)`;
}

/** Format a duration given in seconds (the daemon reports uptime in seconds). */
function formatUptime(seconds: number): string {
  if (!seconds || seconds <= 0) return "0s";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
