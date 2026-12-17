/**
 * ma-browser Daemon — CDP-direct backend
 *
 * Unified daemon that handles ALL browser commands (operations + observation)
 * via direct Chrome DevTools Protocol connection.
 *
 * Two-phase startup:
 *   1. HTTP server starts immediately (commands queue until CDP is ready)
 *   2. CDP connection established asynchronously
 */

import { parseArgs } from "node:util";
import { writeFileSync, renameSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  DAEMON_PORT,
  DAEMON_HOST,
  cdpDiscoveryMode,
  discoverCdpEndpoints,
  envCdpAddresses,
  inspectCdp,
  isLoopbackHost,
  orangeTierEnabled,
  readManagedPort,
  resolveCdpEndpoint,
  sweepIsolatedBrowsers,
  windowsStealth,
  type CdpAddress,
} from "@ma-browser/shared";
import { HttpServer, installLogInterceptor, logError, type DaemonRuntimeStatus } from "./http-server.js";
import { CdpConnection } from "./cdp-connection.js";
import { BrowserPool, HintedError } from "./browser-pool.js";
import { TabStateManager } from "./tab-state.js";
import { CommandHistory } from "./command-history.js";
import { StateStore } from "./state-store.js";
import { AgentRegistry } from "./agent-registry.js";
import { BindingStore } from "./binding-store.js";
import { JournalManager } from "./agent-journal.js";
import { ScratchpadManager } from "./scratchpad-manager.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DAEMON_DIR = process.env.BB_BROWSER_HOME || path.join(os.homedir(), ".bb-browser");
const DAEMON_JSON = path.join(DAEMON_DIR, "daemon.json");
/** Bare token file — simpler than daemon.json; WSL agent reads this first. */
const TOKEN_FILE = path.join(DAEMON_DIR, "token");
const DEFAULT_CDP_PORT = 19825;

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

interface DaemonOptions {
  host: string;
  port: number;
  cdpHost: string;
  cdpPort: number;
  /** True when --cdp-port was passed (the CLI passes the endpoint it resolved). */
  cdpExplicit: boolean;
  /** Only ever connect to cdpPort: no port scan, no managed browser (isolated test runs). */
  strictCdp: boolean;
  token: string;
}

function parseOptions(): DaemonOptions {
  const { values } = parseArgs({
    allowPositionals: true,
    options: {
      host: {
        type: "string",
        short: "H",
        default: DAEMON_HOST,
      },
      port: {
        type: "string",
        short: "p",
        // BB_DAEMON_PORT lets a second, isolated tray/daemon (own BB_BROWSER_HOME)
        // run beside the real one: `ma-browser daemon start` passes no port.
        default: process.env.BB_DAEMON_PORT || String(DAEMON_PORT),
      },
      "cdp-host": {
        type: "string",
        default: "127.0.0.1",
      },
      "cdp-port": {
        type: "string",
        default: String(DEFAULT_CDP_PORT),
      },
      "strict-cdp": {
        type: "boolean",
        default: false,
      },
      token: {
        type: "string",
        default: "",
      },
      help: {
        type: "boolean",
        short: "h",
        default: false,
      },
    },
  });

  if (values.help) {
    console.error(`
ma-browser-daemon — CDP-direct backend for ma-browser

Usage:
  ma-browser-daemon [options]

Options:
  -H, --host <host>          HTTP server host (default: ${DAEMON_HOST})
  -p, --port <port>          HTTP server port (default: ${DAEMON_PORT})
      --cdp-host <host>      Chrome CDP host (default: 127.0.0.1)
      --cdp-port <port>      Chrome CDP port (default: discover, else launch on ${DEFAULT_CDP_PORT})
      --strict-cdp           Only use --cdp-port: never scan other ports, launch a browser,
                             or re-attach browsers from a previous run
      --token <token>        Bearer auth token (auto-generated if empty)
  -h, --help                 Show this help message

Environment:
  BB_BROWSER_CDP_URL(S)      Explicit CDP endpoint(s); extra ones are attached in parallel
  BB_CDP_DISCOVERY           1 (default) scan loopback for running browsers; 0 off;
                             all = also attach every browser found
  BB_CDP_SCAN_PORTS          Extra ports to scan, e.g. 9300,9400-9410
  BB_CDP_ALLOW_REMOTE=1      Allow cdp_attach to non-loopback hosts

Endpoints:
  POST /command      Send command and get result (via CDP)
  GET  /status       Daemon health + per-tab stats
  POST /shutdown     Graceful shutdown
`);
    process.exit(0);
  }

  // Auto-generate token if not provided
  let token = values.token ?? "";
  if (!token) {
    token = randomBytes(16).toString("hex");
  }

  return {
    host: values.host ?? DAEMON_HOST,
    port: parseInt(values.port ?? String(DAEMON_PORT), 10),
    cdpHost: values["cdp-host"] ?? "127.0.0.1",
    cdpPort: parseInt(values["cdp-port"] ?? String(DEFAULT_CDP_PORT), 10),
    cdpExplicit: process.argv.includes("--cdp-port"),
    strictCdp: values["strict-cdp"] ?? false,
    token,
  };
}

// ---------------------------------------------------------------------------
// daemon.json management
// ---------------------------------------------------------------------------

interface DaemonInfo {
  pid: number;
  host: string;
  port: number;
  token: string;
}

/**
 * daemon.json advertises a *connectable* host. When the server binds a
 * wildcard address (0.0.0.0 / ::) we can't tell clients to dial there, so we
 * advertise loopback instead: same-host clients reach it directly, and the WSL
 * client rewrites loopback → Windows host IP on its own (see daemon-client.ts).
 */
function advertisedHost(bindHost: string): string {
  return bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
}

function writeDaemonJson(info: DaemonInfo): void {
  try {
    mkdirSync(DAEMON_DIR, { recursive: true });
    // Write a temp file in the same dir, then atomically rename it over
    // daemon.json. A reader (e.g. a WSL agent) therefore never observes a
    // truncated/half-written file: it sees either the previous contents or the
    // new ones in full, never an empty or partial JSON mid-write.
    const tmp = path.join(DAEMON_DIR, `daemon.json.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
    renameSync(tmp, DAEMON_JSON);
  } catch (err) {
    console.warn("[Daemon] Failed to write daemon.json (atomic):", (err as Error)?.message ?? err);
    // Fall back to a direct write if rename isn't available (e.g. a transient
    // sharing violation on Windows). A brief non-atomic window beats no file.
    try {
      writeFileSync(DAEMON_JSON, JSON.stringify(info), { mode: 0o600 });
    } catch (err2) {
      console.warn("[Daemon] Failed to write daemon.json (fallback):", (err2 as Error)?.message ?? err2);
    }
  }
}

/** Write the bearer token to a bare file so WSL agents can discover it. */
function writeTokenFile(token: string): void {
  try {
    mkdirSync(DAEMON_DIR, { recursive: true });
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  } catch (err) {
    console.warn("[Daemon] Failed to write token file:", (err as Error)?.message ?? err);
  }
}

// ---------------------------------------------------------------------------
// CDP endpoint resolution
// ---------------------------------------------------------------------------

function explicitEndpoints(options: DaemonOptions): CdpAddress[] {
  const explicit = options.cdpExplicit ? [{ host: options.cdpHost, port: options.cdpPort }] : [];
  return [...explicit, ...envCdpAddresses()];
}

/**
 * Endpoint for the default browser, via the policy shared with the CLI
 * (resolveCdpEndpoint): explicit > running managed > discovered > launch.
 * A standalone daemon can use live attached browsers without launching Chrome.
 * The Windows tray keeps a managed default so its window controls stay available.
 */
async function discoverCdpPort(
  pool: BrowserPool,
  options: DaemonOptions,
): Promise<{ host: string; port: number }> {
  // Strict: a slow or restarting browser must not hand us someone else's.
  if (options.strictCdp) {
    const ep = await inspectCdp(options.cdpHost, options.cdpPort);
    if (ep) return { host: ep.host, port: ep.port };
    throw new Error(`No Chrome reachable at ${options.cdpHost}:${options.cdpPort} (--strict-cdp)`);
  }

  // Orange tier: the default browser is ma's own login browser and nothing
  // else, on a port Chromium picks (never 19825, which the user's browser held).
  const orange = orangeTierEnabled();
  const managedOnly = orange || process.env.MA_BROWSER_TRAY_MANAGED === "1";
  const launch = managedOnly || !pool.hasLiveExtra();
  const resolved = await resolveCdpEndpoint({
    explicit: explicitEndpoints(options),
    managedOnly,
    exclude: pool.extraIds(),
    launch,
    launchPort: orange ? 0 : options.cdpPort,
  });
  if (resolved) {
    if (resolved.source === "discovered") {
      console.error(`[Daemon] Found existing browser at ${resolved.host}:${resolved.port}; using it.`);
    } else if (resolved.source === "launched") {
      console.error(`[Daemon] No debuggable browser found; launched a managed browser (dedicated profile) on ${resolved.port}.`);
    }
    return resolved;
  }

  // Throwing here is non-fatal: bringUpCdp() catches it and retries, so the
  // daemon self-heals once a browser becomes available.
  if (orange) {
    throw new HintedError(
      "cdp_unreachable",
      process.env.MA_BROWSER_NO_LAUNCH === "1"
        ? "orange tier: ma's login browser is not running and MA_BROWSER_NO_LAUNCH=1 forbids starting it"
        : "orange tier: could not launch ma's login browser (no Chrome/Chromium found, or no debugging port within 25s)",
      process.env.MA_BROWSER_NO_LAUNCH === "1"
        ? "ma 的登录浏览器没有运行，而 MA_BROWSER_NO_LAUNCH=1 不允许 daemon 启动它。去掉这个环境变量后重启 daemon。"
        : "没能启动 ma 的登录浏览器：本机没找到 Chrome/Chromium，或者它没在 25 秒内打开调试端口。装好 Chromium 或设置 MA_BROWSER_EXECUTABLE 后重启 daemon。",
      "ma-browser status",
    );
  }
  if (!launch) throw new Error("No default browser yet; commands use the attached browser(s) meanwhile");
  throw new HintedError(
    "cdp_unreachable",
    `Cannot connect to Chrome CDP at ${options.cdpHost}:${options.cdpPort}, and could not launch a managed browser`,
    `没有可调试的浏览器，也没能启动受管浏览器。安装 Chrome、Edge 或 Brave，或者用 --remote-debugging-port=${options.cdpPort} 启动你的浏览器。`,
    "ma-browser cdp list",
  );
}

/**
 * Attach the extra endpoints from BB_BROWSER_CDP_URLS, browsers attached in
 * the previous run, and, with BB_CDP_DISCOVERY=all, every discovered browser.
 * Runs once `main` is up so the default browser is picked first.
 */
async function autoAttach(pool: BrowserPool, options: DaemonOptions): Promise<void> {
  if (options.strictCdp) return;
  // Orange tier: the daemon drives its own login browser. Browsers saved by
  // earlier runs or found by scanning (the user's Work Chromium among them) are
  // never attached by default; only endpoints named in BB_BROWSER_CDP_URL(S) are.
  if (orangeTierEnabled()) {
    for (const addr of envCdpAddresses()) {
      try {
        await pool.attach(addr, { persist: false });
      } catch (err) {
        console.error(`[Daemon] Could not attach ${addr.host}:${addr.port}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return;
  }
  // Never let a restore failure become an unhandled rejection: that kills the daemon (#51).
  pool.restoreAttachments().catch((err) => {
    console.warn(`[Daemon] Restoring saved browsers failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  });
  const targets = explicitEndpoints(options);
  if (cdpDiscoveryMode() === "all") targets.push(...(await discoverCdpEndpoints()));
  for (const addr of targets) {
    try {
      await pool.attach(addr);
    } catch (err) {
      console.warn(`[Daemon] Could not attach ${addr.host}:${addr.port}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Persist all daemon logs to ~/.bb-browser/logs/daemon.log so startup
  // failures are diagnosable (the tray's "打开日志文件夹" opens this dir).
  installLogInterceptor(path.join(DAEMON_DIR, "logs", "daemon.log"));
  // Node's default crash report goes to stderr only, which a detached daemon discards.
  // Record it in daemon.log (error level, with the stack) first, then exit as Node would.
  const fatal = (kind: string) => (err: unknown) => {
    logError(`[Daemon] Fatal ${kind}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  };
  process.on("uncaughtException", fatal("uncaught exception"));
  process.on("unhandledRejection", fatal("unhandled rejection"));

  const options = parseOptions();
  // Isolated instances of a daemon that died without stopping them.
  for (const dir of sweepIsolatedBrowsers()) console.error(`[Daemon] Removed leftover isolated browser ${dir}`);

  // Create tab state manager and CDP connection. The CDP endpoint is not yet
  // known — the background bring-up loop (below) discovers/launches Chrome and
  // repoints the connection. We seed it with the requested port so /status has
  // a sensible cdpPort to report before the first connect.
  const tabManager = new TabStateManager();
  const history = new CommandHistory();
  // In the orange tier the browser is never on --cdp-port: seed the placeholder
  // with the managed browser's last port (or 0) so /status never shows 19825.
  const seedPort = orangeTierEnabled() ? readManagedPort() ?? 0 : options.cdpPort;
  const cdp = new CdpConnection(options.cdpHost, seedPort, tabManager);
  const stateStore = new StateStore(path.join(DAEMON_DIR, "state"));
  const pool = new BrowserPool(cdp, stateStore, { strictCdp: options.strictCdp });
  const runtimeStatus: DaemonRuntimeStatus = { needsBrowserConsent: false };
  const agentRegistry = new AgentRegistry(stateStore);
  const bindingStore = new BindingStore(stateStore);
  const journalManager = new JournalManager(stateStore);
  const scratchpadManager = new ScratchpadManager();
  // Evict TTL-expired scratchpad entries every minute; flush journals every 2s.
  const scratchpadGcTimer = setInterval(() => scratchpadManager.gc(), 60_000);
  const journalFlushTimer = setInterval(() => journalManager.flushAll(), 2_000);

  // Graceful shutdown handler (guarded against double-call)
  const lifetime = new AbortController();
  const shutdown = async () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    _bringUpWakeUp?.();
    cdp.onUnexpectedClose = null;
    console.error("[Daemon] Shutting down...");
    clearInterval(scratchpadGcTimer);
    clearInterval(journalFlushTimer);
    try {
      // Stop accepting commands first. An admitted request journals its result
      // before sending the response, so the final flush must follow this drain.
      await httpServer.stop();
      journalManager.flushAll(true);
    } finally {
      await Promise.race([
        pool.restoreExternalHiddenWindows().catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      await pool.stopAllIsolated();
      pool.disconnectAll();
      windowsStealth.close();
    }
    // daemon.json intentionally NOT deleted — a tray-driven restart may already
    // have a replacement daemon running, and WSL agents need the file to
    // discover the daemon. The replacement daemon overwrites daemon.json on its
    // own startup, so stale entries are harmless.
    process.exit(0);
  };

  // ----- Phase 1: bring up the HTTP server and signal READY immediately -----
  //
  // CRITICAL: the HTTP server must start and BB_DAEMON_READY must be emitted
  // BEFORE any CDP work. CDP discovery may kill+relaunch the browser and wait
  // several seconds; doing that synchronously here would blow the tray's
  // READY timeout and make a transient startup look like a hard failure (the
  // supervisor would land in FailedToStart with no auto-retry). Keeping the
  // HTTP server alive lets the tray see cdpConnected=false (yellow) instead.
  const httpServer = new HttpServer({
    host: options.host,
    port: options.port,
    token: options.token,
    cdp: pool,
    history,
    agentRegistry,
    bindingStore,
    journalManager,
    scratchpadManager,
    onShutdown: shutdown,
    runtimeStatus,
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await httpServer.start();
  writeDaemonJson({
    pid: process.pid,
    host: advertisedHost(options.host),
    port: options.port,
    token: options.token,
  });
  writeTokenFile(options.token);

  // Emit a machine-readable READY line on stdout so a supervisor can pick up
  // the resolved ports. The token is never written here (stdout often ends up
  // in a log file); supervisors read it from daemon.json (mode 0600).
  //
  // NOTE: write directly to stdout — NOT console.log — because
  // installLogInterceptor() rewrites console.log to prepend "[Daemon] ",
  // which would corrupt the READY line and break the Rust parser.
  process.stdout.write(
    `BB_DAEMON_READY ${JSON.stringify({
      daemonPort: options.port,
      cdpPort: seedPort,
    })}\n`,
  );

  console.error(
    `[Daemon] HTTP server listening on http://${options.host}:${options.port}`,
  );
  // Never log any part of the token: daemon.log is meant to be shared when debugging.
  console.error(`[Daemon] Auth token written to ${TOKEN_FILE} and daemon.json (mode 600)`);
  if (!isLoopbackHost(options.host)) {
    console.error(
      `[Daemon] WARNING: listening on non-loopback address ${options.host}. Anyone who can reach this port ` +
        "and obtains the token controls your logged-in browser, over plain HTTP. Prefer --host 127.0.0.1 " +
        "with an SSH tunnel (ssh -L 19824:127.0.0.1:19824 <host>).",
    );
  }

  // ----- Phase 2: connect to CDP in the background, retrying until ready -----
  //
  // Runs detached from startup so a failure here never kills the daemon — the
  // HTTP server stays up and /status keeps reporting cdpConnected=false until
  // we succeed. The tray's /status poller renders that as yellow (重连中).
  const bringUp = () => bringUpCdp(pool, options, runtimeStatus, lifetime.signal);
  void bringUp().then(() => {
    if (!lifetime.signal.aborted) return autoAttach(pool, options);
  }).catch((err) => console.warn("[Daemon] Browser attachment failed:", err));

  // Self-heal: if the established CDP socket drops (e.g. user closed Chrome),
  // restart the bring-up loop so we re-discover/relaunch and return to green.
  cdp.onUnexpectedClose = () => {
    console.warn("[Daemon] CDP connection dropped; restarting bring-up loop...");
    void bringUp();
  };
}

/** Guards against overlapping bring-up loops (initial start + reconnect). */
let bringUpInFlight = false;
/** Resolves the backoff sleep early when a reconnect arrives mid-sleep. */
let _bringUpWakeUp: (() => void) | null = null;

/**
 * Background loop that resolves a CDP endpoint and connects, retrying with a
 * capped backoff until it succeeds. Never throws — every failure is logged
 * and retried, so the daemon self-heals from a browser that wasn't ready yet
 * or a managed-browser launch that was still starting up.
 *
 * If no debuggable browser is reachable, launchManagedBrowser starts one under
 * a dedicated profile (never touching the user's own browser).
 */
async function bringUpCdp(
  pool: BrowserPool,
  options: DaemonOptions,
  runtimeStatus: DaemonRuntimeStatus,
  signal: AbortSignal,
): Promise<void> {
  // Only one bring-up loop at a time. If a reconnect fires while the loop is
  // sleeping in backoff, wake it up so it retries immediately rather than
  // waiting the full backoff delay.
  if (bringUpInFlight) {
    _bringUpWakeUp?.();
    return;
  }
  bringUpInFlight = true;
  try {
    await bringUpCdpLoop(pool, options, runtimeStatus, signal);
  } finally {
    bringUpInFlight = false;
    _bringUpWakeUp = null;
  }
}

async function bringUpCdpLoop(
  pool: BrowserPool,
  options: DaemonOptions,
  runtimeStatus: DaemonRuntimeStatus,
  signal: AbortSignal,
): Promise<void> {
  const cdp = pool.main;
  let attempt = 0;
  // Log attempt 1 always, then every 20th — avoids log bloat for long outages
  // and correctly handles alternating error messages (which would never match a
  // lastLoggedMsg guard and would log every single retry).
  const HEARTBEAT_EVERY = 20;

  while (!signal.aborted) {
    // If something reconnected us already, stop.
    if (cdp.connected) return;
    attempt += 1;
    try {
      const endpoint = await discoverCdpPort(pool, options);
      if (signal.aborted) return;
      runtimeStatus.needsBrowserConsent = false;
      cdp.repoint(endpoint.host, endpoint.port);
      console.error(
        `[Daemon] Connecting to Chrome CDP at ${endpoint.host}:${endpoint.port} (attempt ${attempt})...`,
      );
      await cdp.connect();
      await pool.syncInitialWindowMode();
      console.error(`[Daemon] CDP connected, monitoring ${cdp.tabManager.tabCount} tab(s)`);
      return;
    } catch (error) {
      const msg = error instanceof HintedError ? `${error.message}（${error.hint}）` : error instanceof Error ? error.message : String(error);
      runtimeStatus.needsBrowserConsent = false;
      // Capped exponential backoff: 1s, 2s, 4s … max 15s.
      const delayMs = Math.min(15000, 1000 * 2 ** Math.min(attempt - 1, 4));
      const everySecs = Math.round(delayMs / 1000);
      if (attempt === 1 || attempt % HEARTBEAT_EVERY === 0) {
        console.warn(
          `[Daemon] CDP bring-up attempt ${attempt} failed: ${msg}. Retrying every ${everySecs}s...`,
        );
      }
      // Interruptible sleep: a reconnect event resolves this early via
      // _bringUpWakeUp so we retry immediately instead of waiting the full cap.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        _bringUpWakeUp = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      _bringUpWakeUp = null;
    }
  }
}

main().catch((error) => {
  // Include the stack: the log interceptor stringifies arguments, and
  // String(error) alone drops everything but the first line.
  logError(`[Daemon] Fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
