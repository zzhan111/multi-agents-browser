/**
 * HTTP Server for the CDP-direct daemon.
 *
 * Endpoints:
 *   POST /command   — receive Request, dispatch via CDP, return Response
 *   GET  /status    — daemon health + per-tab stats
 *   POST /shutdown  — graceful shutdown
 *
 * Bearer token authentication (optional, but enforced when token is set).
 * Two-phase startup: HTTP server starts immediately, CDP connects async.
 * Commands received before CDP is ready queue and wait.
 */

import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { isIP } from "node:net";
import type { Request, Response } from "@ma-browser/shared";
import {
  BUILD_COMMIT,
  DAEMON_PORT,
  actionTimeoutEnvName,
  browserDownRecovery,
  commandTimeoutMs,
  errorResponse,
  managedLaunchProblem,
  viewportLabel,
  withErrorInfo,
  type CommandTimeoutInfo,
  type CommandTimeoutKind,
} from "@ma-browser/shared";
import { BrowserPool, dispatchCdpRequest } from "./browser-pool.js";
import { CdpConnection, cancelOwner, cdpCallContext, forgetOwner, isOwnerCancelled } from "./cdp-connection.js";
import { CommandHealth, recoveryHint, type HintTab } from "./command-health.js";
import { isOwnTab } from "./tab-state.js";
import { launchProblemError } from "./launch-problem.js";
import type { CommandHistory } from "./command-history.js";
import { CommandScheduler, SchedulerTimeoutError } from "./command-scheduler.js";
import { SessionManager, expireIdleSessions, expireStaleLeases, type AgentSession, type SessionScope } from "./session-state.js";
import { invalidateCatalog, queryCatalog } from "./site-catalog.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { BindingStore } from "./binding-store.js";
import type { JournalManager } from "./agent-journal.js";
import type { ScratchpadManager } from "./scratchpad-manager.js";
import { dispatchRequest, type DispatchContext } from "./command-dispatch.js";

/** Parse a positive integer env var, falling back to `fallback` if unset/invalid. */
/** Largest accepted request body. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Positive number from env (fractions allowed), else fallback. */
function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** An exclusive lease lapses after its holder sent nothing for this long (BB_LEASE_TTL_MINUTES, default 30). */
export const leaseTtlMs = () => envNumber("BB_LEASE_TTL_MINUTES", 30) * 60_000;
/** A session expires after this much silence and its own tabs close (BB_SESSION_IDLE_HOURS, default 24). */
export const sessionIdleMs = () => envNumber("BB_SESSION_IDLE_HOURS", 24) * 3_600_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Mutable startup status shared between the background CDP bring-up loop and
 * the HTTP server, so /status can report when it's blocked on user consent to
 * close a non-debuggable browser.
 */
export interface DaemonRuntimeStatus {
  /** True while a browser is running without debugging and we lack consent. */
  needsBrowserConsent: boolean;
}

export interface HttpServerOptions {
  host?: string;
  port?: number;
  token?: string;
  cdp: BrowserPool | CdpConnection;
  history?: CommandHistory;
  agentRegistry?: AgentRegistry;
  bindingStore?: BindingStore;
  journalManager?: JournalManager;
  scratchpadManager?: ScratchpadManager;
  onShutdown?: () => void;
  runtimeStatus?: DaemonRuntimeStatus;
}

export class HttpServer {
  private server: Server | null = null;
  private readonly host: string;
  private readonly port: number;
  private readonly token: string | null;
  private readonly cdp: BrowserPool;
  private readonly history: CommandHistory | null;
  private readonly agentRegistry: AgentRegistry | null;
  private readonly bindingStore: BindingStore | null;
  private readonly journalManager: JournalManager | null;
  private readonly scratchpadManager: ScratchpadManager | null;
  private readonly onShutdown?: () => void;
  private readonly runtimeStatus: DaemonRuntimeStatus;
  private readonly sessions = new SessionManager();
  private readonly scheduler: CommandScheduler;
  private readonly health = new CommandHealth();
  private startTime = 0;
  private sessionGc?: ReturnType<typeof setInterval>;
  private stopping = false;

  constructor(options: HttpServerOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? DAEMON_PORT;
    this.token = options.token ?? null;
    this.cdp = options.cdp instanceof BrowserPool ? options.cdp : new BrowserPool(options.cdp);
    this.history = options.history ?? null;
    this.agentRegistry = options.agentRegistry ?? null;
    this.bindingStore = options.bindingStore ?? null;
    this.journalManager = options.journalManager ?? null;
    this.scratchpadManager = options.scratchpadManager ?? null;
    this.onShutdown = options.onShutdown;
    this.runtimeStatus = options.runtimeStatus ?? { needsBrowserConsent: false };
    this.scheduler = new CommandScheduler({
      globalLimit: envInt("BB_SCHED_GLOBAL_LIMIT", 12),
      perSessionLimit: envInt("BB_SCHED_SESSION_LIMIT", 4),
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res);
      });

      this.server.on("error", reject);

      this.server.listen(this.port, this.host, () => {
        this.startTime = Date.now();
        const every = Math.min(60_000, Math.max(1_000, Math.min(leaseTtlMs(), sessionIdleMs()) / 4));
        this.sessionGc = setInterval(() => void this.sweepSessions(), every).unref();
        this.health.startLagMonitor();
        resolve();
      });
    });
  }

  /**
   * Lapse leases whose holder went quiet past the lease TTL, expire idle
   * sessions, and close the tabs an expired session opened itself. Tabs it
   * merely used, and a browser's last tab (closing it may quit the browser),
   * stay open.
   */
  async sweepSessions(now = Date.now()): Promise<void> {
    const tabs = this.cdp.tabManager.allTabs();
    for (const tab of expireStaleLeases(this.sessions, tabs, leaseTtlMs(), now)) {
      console.error(`[Daemon] Lease on tab ${tab.shortId} lapsed (holder idle > ${Math.round(leaseTtlMs() / 60_000)} min)`);
      await this.cdp.dropViewport(tab.targetId);
    }
    const expired = new Set(expireIdleSessions(this.sessions, tabs, sessionIdleMs(), now));
    const known = new Set(this.sessions.all().map((s) => s.id));
    await this.cdp.dropOrphanedViewports(expired, (id) => known.has(id), sessionIdleMs(), now);
    for (const tab of tabs) {
      if (!tab.openedBy || !expired.has(tab.openedBy)) continue;
      if (tab.leaseMode === "exclusive" && tab.leaseOwner && !expired.has(tab.leaseOwner)) continue;
      try {
        const pages = (await this.cdp.getTargets(tab.browserId)).filter((t) => t.type === "page");
        if (pages.length <= 1 || !pages.some((t) => t.id === tab.targetId)) continue;
        await this.cdp.closeTarget(tab.targetId);
        console.error(`[Daemon] Closed tab ${tab.shortId}: opened by expired session ${tab.openedBy}`);
      } catch (err) {
        console.error(`[Daemon] Could not close tab ${tab.shortId} of expired session: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async stop(graceMs = 5_000): Promise<void> {
    this.stopping = true;
    this.health.stopLagMonitor();
    clearInterval(this.sessionGc);
    const server = this.server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => server.closeAllConnections(), graceMs);
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      server.closeIdleConnections();
    });
  }

  get uptime(): number {
    if (this.startTime === 0) return 0;
    return Math.floor((Date.now() - this.startTime) / 1000);
  }

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  private checkAuth(req: IncomingMessage, res: ServerResponse): boolean {
    if (!this.token) return true;
    const auth = req.headers.authorization ?? "";
    if (auth === `Bearer ${this.token}`) return true;
    this.sendJson(res, 401, { error: "Unauthorized" });
    return false;
  }

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // Browsers send Origin on every cross-origin fetch; the CLI, MCP server and
    // tray never do. Rejecting it stops any web page from driving the daemon.
    // The Host check stops DNS rebinding (a rebound hostname is never an IP
    // literal or localhost). No CORS headers are ever sent.
    if (req.headers.origin !== undefined || !isAllowedHost(req.headers.host)) {
      this.sendJson(res, 403, { error: "Forbidden: browser-origin requests are not accepted" });
      return;
    }

    const url = req.url ?? "/";

    // Liveness only. Clients read the token from daemon.json (mode 0600).
    if (req.method === "GET" && url === "/ping") {
      this.sendJson(res, 200, { pong: true });
      return;
    }

    if (!this.checkAuth(req, res)) return;

    if (this.stopping) {
      this.sendJson(res, 503, { error: "Daemon is shutting down" });
      return;
    }
    if (req.method === "GET" && url === "/api/tray-status") {
      const connectedBrowserCount = this.cdp.connectedBrowserCount;
      const cdpConnected = connectedBrowserCount > 0;
      // The tray shows "降级" instead of "已连接" when commands keep timing out.
      const { state, reasons } = this.health.snapshot({ cdpConnected });
      this.sendJson(res, 200, { running: true, cdpConnected, connectedBrowserCount, health: { state, reasons } });
    } else if (req.method === "POST" && url === "/api/reconnect") {
      void this.handleReconnect(res);
    } else if (req.method === "POST" && url === "/command") {
      this.handleCommand(req, res);
    } else if (req.method === "GET" && url === "/status") {
      this.handleStatus(req, res).catch((err) => this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) }));
    } else if (req.method === "POST" && url === "/shutdown") {
      this.handleShutdown(req, res);
    } else if (req.method === "GET" && url.startsWith("/api/overview")) {
      this.handleOverview(res);
    } else if (req.method === "GET" && url.startsWith("/api/commands")) {
      this.handleCommands(url, res);
    } else if (req.method === "GET" && url.startsWith("/api/logs")) {
      this.handleLogs(url, res);
    } else if (req.method === "GET" && url.startsWith("/api/sites")) {
      this.handleSites(url, res);
    } else if (req.method === "GET" && /^\/api\/agents\/[^/]+\/context/.test(url)) {
      this.handleAgentContext(url, res);
    } else if (req.method === "PATCH" && /^\/api\/agents\/[^/]+$/.test(url)) {
      void this.handleAgentPatch(url, req, res);
    } else if (req.method === "GET" && url.startsWith("/api/agents")) {
      this.handleAgents(res);
    } else if (req.method === "POST" && /^\/api\/bindings\/[^/]+\/release$/.test(url)) {
      this.handleBindingRelease(url, res);
    } else if (req.method === "GET" && url.startsWith("/api/bindings")) {
      this.handleBindings(url, res);
    } else {
      this.sendJson(res, 404, { error: "Not found" });
    }
  }

  // ---------------------------------------------------------------------------
  // POST /command
  // ---------------------------------------------------------------------------

  private async handleCommand(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await this.readBody(req, res);
      if (body === null) return;
      const request = JSON.parse(body) as Request;

      // resume is pure-state — no CDP needed; handle before the CDP wait
      if (request.action === "resume") {
        const sessionId = (req.headers["x-bb-session"] as string | undefined) ?? "default";
        const sessionLabel = req.headers["x-bb-session-label"] as string | undefined;
        const explicitAgentId = req.headers["x-bb-agent"] as string | undefined;
        const agentRec = this.agentRegistry?.resolveOrCreate({ sessionId, explicitAgentId, label: sessionLabel });
        const session = this.sessions.getOrCreate(sessionId, sessionLabel, undefined, agentRec?.agentId);
        // agentId is always set (case 3 falls back to sessionId); anonymous agents
        // get an ephemeral bucket keyed by their sessionId.
        const agentId = session.agentId ?? sessionId;
        const limit = typeof request.limit === "number" ? request.limit : 50;
        const bindings = this.bindingStore?.forAgent(agentId) ?? [];
        const journal = this.journalManager?.getRecent(agentId, limit) ?? [];
        this.history?.record("resume", request, session.id)?.();
        this.sendJson(res, 200, { id: request.id, success: true, agentId, bindings, journal });
        return;
      }

      // Browser discovery/attach must work while no browser is connected yet.
      if (request.action === "cdp_list" || request.action === "cdp_attach" || request.action === "cdp_detach" ||
          request.action === "isolated_start" || request.action === "isolated_stop") {
        // Starting or stopping a browser changes the machine, not just a page: not for read-only sessions.
        if ((request.action === "isolated_start" || request.action === "isolated_stop") && req.headers["x-bb-session-scope"] === "read-only") {
          // Same transport as the other cdp_* answers: a structured failure, not an HTTP error.
          this.sendJson(res, 200, {
            id: request.id,
            success: false,
            code: "forbidden",
            error: `${request.action}: refused for a read-only session`,
            hint: "只读会话不能启动或关闭隔离浏览器。需要隔离浏览器时，请用普通会话运行这条命令。",
            action: "",
          });
          return;
        }
        const finish = this.history?.record(request.action, request, (req.headers["x-bb-session"] as string | undefined) ?? "default");
        const response = await dispatchCdpRequest(this.cdp, request);
        finish?.(response.success);
        this.sendJson(res, 200, response);
        return;
      }

      // A status poll observes the browser, not the caller's tab session. Preserve
      // explicit scope negotiation below when a client supplies a scope header.
      if (request.action === "browser_mode" && (request.modeAction ?? "status") === "status" && !req.headers["x-bb-session-scope"]) {
        this.sendJson(res, 200, this.withCommandHealth(await this.cdp.handleBrowserMode(request)));
        return;
      }

      // Resolve the calling agent's session (isolates per-session "current tab").
      const sessionId = (req.headers["x-bb-session"] as string | undefined) ?? "default";
      const sessionLabel = req.headers["x-bb-session-label"] as string | undefined;
      const explicitAgentId = req.headers["x-bb-agent"] as string | undefined;
      const rawScope = req.headers["x-bb-session-scope"] as string | undefined;
      const sessionScope = (
        rawScope === "read-only" || rawScope === "no-eval" ? rawScope : undefined
      ) as SessionScope | undefined;
      const agentRec = this.agentRegistry?.resolveOrCreate({
        sessionId,
        explicitAgentId,
        label: sessionLabel,
      });
      const session = this.sessions.getOrCreate(sessionId, sessionLabel, sessionScope, agentRec?.agentId);

      // Browser mode query/switch is managed directly by BrowserPool (works even
      // before CDP is connected for `status`, and enforces read-only scope).
      if (request.action === "browser_mode") {
        const modeAction = request.modeAction ?? "status";
        if (modeAction !== "status" && session.scope === "read-only") {
          this.sendJson(res, 403, errorResponse(request.id, "permission", "A read-only session cannot switch the browser mode", "只读会话只能查看浏览器模式，不能切换。需要切换时请用户调整会话 scope（BB_SESSION_SCOPE）。", "ma-browser mode status"));
          return;
        }
        const finish = this.history?.record("browser_mode", request, session.id);
        let response = await this.cdp.handleBrowserMode(request, this.sessions);
        if (modeAction === "status") response = this.withCommandHealth(response);
        finish?.(response.success !== false);
        this.sendJson(res, 200, response);
        return;
      }

      // One budget (per action, see command-timeouts.ts) covers the CDP-ready
      // wait, the scheduler queue and the dispatch, so the client — which waits
      // budget + grace — always gets this structured answer first.
      const action = request.action ?? "unknown";
      const budgetMs = commandTimeoutMs(request);
      const startedAt = Date.now();
      const remaining = () => Math.max(0, budgetMs - (Date.now() - startedAt));
      const token = this.health.start(action, session.id);
      // A caller that hung up (killed CLI, aborted MCP call) gets no answer,
      // so its command must not run behind its back either.
      res.once("close", () => { if (!res.writableFinished) cancelOwner(token); });
      const timeoutInfo = (kind: CommandTimeoutKind, extra: Partial<CommandTimeoutInfo> = {}): CommandTimeoutInfo => ({
        kind,
        action,
        budgetMs,
        elapsedMs: Date.now() - startedAt,
        ...extra,
      });

      // Wait for CDP to be ready (two-phase startup or in-flight mode hot-swap)
      if (!this.cdp.connected || this.cdp.isSwapping()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
          await Promise.race([
            this.cdp.waitUntilReady(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                reject(new Error("CDP connection timeout"));
              }, remaining());
            }),
          ]);
        } catch (err) {
          const cdpTarget = `${this.cdp.host}:${this.cdp.port}`;
          const reason = this.cdp.lastError || "unknown";
          const error = `Chrome not connected (CDP at ${cdpTarget}): ${reason}`;
          const timeout = timedOut ? timeoutInfo("cdp_connect") : undefined;
          if (timeout) this.recordTimeout(token, timeout, error, false, session.id);
          else this.health.finish(token, false, err instanceof Error ? err.message : error);
          this.sendJson(res, 503, {
            id: request.id,
            success: false,
            error,
            reason,
            ...(timeout ? { timeout } : {}),
            code: "cdp_disconnected",
            ...this.browserDown(),
          });
          return;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      // Admission control: bound global + per-session concurrency and serve
      // waiters fairly before touching the shared CDP connection. Acquired
      // AFTER the CDP-ready wait so a stalled browser never consumes slots.
      let release: () => void;
      try {
        release = await this.scheduler.acquire(session.id, remaining());
      } catch (err) {
        if (!(err instanceof SchedulerTimeoutError)) throw err;
        const timeout = timeoutInfo("queue");
        const hintTab = this.hintTab(token, request, session);
        const error = this.timeoutMessage(timeout, `waiting for a command slot; ${err.stats.globalInFlight} in flight, ${err.stats.queueDepth} queued`);
        this.recordTimeout(token, timeout, error, false, session.id, hintTab);
        this.history?.record(action, request, session.id)?.(false);
        this.sendJson(res, 504, { id: request.id, success: false, error, timeout, code: "timeout", ...this.timeoutRecovery(timeout, hintTab) });
        return;
      }

      if (isOwnerCancelled(token)) {
        // The caller hung up while the command waited for a slot: never start it.
        release();
        forgetOwner(token);
        this.health.finish(token, false, "caller disconnected before the command started");
        return;
      }
      const finish = this.history?.record(action, request, session.id);
      const dispatchCtx: DispatchContext = {
        bindingStore: this.bindingStore ?? undefined,
        scratchpadManager: this.scratchpadManager ?? undefined,
      };
      // Recheck swap admission AFTER the scheduler wait, before resolving any
      // targets, and track the complete dispatch (including tab queues/waits).
      // Keep the CDP owner context across both admission and execution so a
      // timeout can distinguish browser calls from daemon-side stalls.
      const dispatch = cdpCallContext.run(token, () => this.cdp.runCommand(
        () => dispatchRequest(this.cdp, request, session, dispatchCtx),
      ));
      dispatch.then(
        (r) => this.health.finish(token, r.success !== false, r.error),
        (e) => this.health.finish(token, false, e instanceof Error ? e.message : String(e)),
      ).finally(() => forgetOwner(token));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout("timeout"), remaining());
      });
      try {
        const response = await Promise.race([dispatch, timeout]);
        if (response === "timeout") {
          // A browser that went away mid-command is a disconnect, not a wedged tab.
          if (!this.cdp.connected) {
            const error = `Command "${action}" could not finish: Chrome disconnected (CDP at ${this.cdp.host}:${this.cdp.port}: ${this.cdp.lastError ?? "connection lost"})`;
            this.recordTimeout(token, timeoutInfo("cdp_connect"), error, true, session.id);
            finish?.(false);
            this.sendJson(res, 503, { id: request.id, success: false, error, code: "cdp_disconnected", ...this.browserDown() });
            return;
          }
          const pending = this.cdp.pendingStats(Date.now(), token);
          // A tab that answered nothing for this whole budget gets re-probed before later commands.
          this.cdp.markSilentTabs(token);
          // Read before cancelling: cancelling drops the pending calls that name the tab.
          const hintTab = this.hintTab(token, request, session);
          // The caller is told it timed out, so the command must not run
          // afterwards: drop it from the tab queue or stop its next CDP call.
          cancelOwner(token);
          const info = pending.count > 0
            ? timeoutInfo("cdp", { cdpMethod: pending.oldestMethod, cdpPendingMs: pending.oldestAgeMs })
            : timeoutInfo("dispatch");
          const orphans = this.health.orphanedCount();
          const detail = info.kind === "cdp"
            ? `browser did not answer ${info.cdpMethod} for ${Math.round((info.cdpPendingMs ?? 0) / 1000)}s`
            : orphans > 0
              ? `daemon-side work did not finish — likely queued behind ${orphans} earlier timed-out command(s) still running on the same tab`
              : "daemon-side work did not finish";
          const error = this.timeoutMessage(info, detail);
          this.recordTimeout(token, info, error, true, session.id, hintTab);
          finish?.(false);
          this.sendJson(res, 504, { id: request.id, success: false, error, timeout: info, code: "timeout", ...this.timeoutRecovery(info, hintTab) });
          return;
        }
        finish?.(response.success !== false, response.data?.tab);
        // Write journal after successful dispatch
        if (session.agentId && this.journalManager) {
          const tab = typeof request.tabId === "string" ? request.tabId : undefined;
          const url = request.action === "open" ? request.url : undefined;
          this.journalManager.record(session.agentId, request.action, tab, url, response.success !== false);
        }
        this.sendJson(res, 200, response);
      } catch (err2) {
        finish?.(false);
        throw err2;
      } finally {
        if (timer) clearTimeout(timer);
        release();
      }
    } catch (error) {
      this.sendJson(res, 400, {
        success: false,
        error: error instanceof Error ? error.message : "Invalid request",
      });
    }
  }

  /** Count a timeout in /status health and log it at warn level with its classification. */
  private recordTimeout(token: number, info: CommandTimeoutInfo, error: string, stillRunning: boolean, sessionId: string, tab?: HintTab): void {
    this.health.timedOut(token, info, error, stillRunning);
    const where = [
      `session=${sessionId}`,
      tab && `tab=${tab.shortId}${tab.own ? "" : " (not opened by this session)"}`,
      info.cdpMethod && `cdpMethod=${info.cdpMethod}`,
    ].filter(Boolean).join(" ");
    console.warn(`[Daemon] Command timeout [${info.kind}] ${info.action} after ${info.elapsedMs}ms (budget ${info.budgetMs}ms) ${where}: ${error}`);
  }

  /** The tab a timed-out command worked on, and whether the caller may close it. */
  private hintTab(token: number, request: Request, session: AgentSession): HintTab | undefined {
    const tab = this.cdp.commandTab(token, request.tabId, session.currentTargetId);
    return tab ? { shortId: tab.shortId, own: isOwnTab(tab, session.id) } : undefined;
  }

  /** hint + action of a timeout: never point at closing a tab the caller does not own. */
  private timeoutRecovery(info: CommandTimeoutInfo, tab?: HintTab): { hint: string; action: string } {
    return {
      hint: `${recoveryHint("degraded", info.kind, 0, process.platform, tab)}如果命令只是慢，可以用环境变量 ${actionTimeoutEnvName(info.action)} 调大时限。`,
      action: tab && !tab.own ? "" : "ma-browser status --json",
    };
  }

  /** Technical timeout error: what timed out and where. How to recover is the hint's job, said once. */
  private timeoutMessage(info: CommandTimeoutInfo, detail: string): string {
    return (
      `Command "${info.action}" timed out after ${Math.round(info.budgetMs / 1000)}s [${info.kind}]: ${detail}. ` +
      "It was cancelled and will not run afterwards."
    );
  }

  // ---------------------------------------------------------------------------
  // GET /status
  // ---------------------------------------------------------------------------

  private async handleStatus(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const tabs = this.cdp.tabManager.allTabs().map((tab) => ({
      shortId: tab.shortId,
      targetId: tab.targetId,
      bbTabId: tab.bbTabId,
      browser: tab.browserId,
      networkRequests: tab.networkRequests.size,
      consoleMessages: tab.consoleMessages.size,
      jsErrors: tab.jsErrors.size,
      lastActionSeq: tab.lastActionSeq,
      leaseOwner: tab.leaseOwner,
      leaseMode: tab.leaseMode !== "shared" ? tab.leaseMode : undefined,
      group: tab.group,
      viewport: this.cdp.viewportOf(tab.targetId) ? viewportLabel(this.cdp.viewportOf(tab.targetId)!.settings) : undefined,
      ...(tab.crashed ? { crashed: true } : {}),
      ...(tab.unresponsive ? { unresponsive: true, ...(tab.unresponsiveReason ? { unresponsiveReason: tab.unresponsiveReason } : {}) } : {}),
    }));

    this.sendJson(res, 200, {
      running: true,
      // Which process answers: the deploy scripts wait for the unit's own (its MainPID).
      pid: process.pid,
      // The build this daemon process runs; the CLI compares it with origin/main.
      commit: BUILD_COMMIT,
      cdpConnected: this.cdp.connected,
      cdpPort: this.cdp.port,
      browsers: await this.cdp.infoWithManaged(),
      needsBrowserConsent: this.runtimeStatus.needsBrowserConsent,
      uptime: this.uptime,
      currentSeq: this.cdp.tabManager.currentSeq(),
      scheduler: this.scheduler.stats(),
      health: this.health.snapshot({
        cdpConnected: this.cdp.connected,
        cdpPending: this.cdp.pendingStats(),
      }),
      sessions: this.sessions.all().map((s) => ({
        id: s.id,
        label: s.label,
        scope: s.scope !== "full" ? s.scope : undefined,
        currentTargetId: s.currentTargetId,
        lastSeen: s.lastSeen,
      })),
      tabs,
    });
  }

  // ---------------------------------------------------------------------------
  /** Why there is no browser: what its last launch ran into, if the daemon knows. */
  private browserDown(): { hint: string; action: string } {
    const problem = managedLaunchProblem();
    if (!problem) return browserDownRecovery();
    const { hint, action } = launchProblemError(problem);
    return { hint, action };
  }

  /**
   * A browser whose socket is open while every command times out is not
   * "connected": mode status says so, with the same reasons as the tray's 降级.
   */
  private withCommandHealth(response: Response): Response {
    const mode = response.data?.browserMode;
    if (!response.success || !mode?.connected) return response;
    const { state, reasons } = this.health.snapshot({ cdpConnected: this.cdp.connectedBrowserCount > 0 });
    if (state !== "degraded" && state !== "stalled") return response;
    return {
      ...response,
      data: {
        ...response.data,
        browserMode: {
          ...mode,
          connected: false,
          health: state,
          reason: `CDP socket is open but commands time out: ${reasons.join("; ")}`,
          hint: "浏览器还连着，但命令一直超时。不用重启浏览器，重新连接即可，托盘菜单的「重新连接」做的也是这件事。",
          action: "ma-browser daemon reconnect",
        },
      },
    };
  }

  // POST /api/reconnect — the tray's "重新连接": new CDP sockets, same browsers
  // ---------------------------------------------------------------------------

  private async handleReconnect(res: ServerResponse): Promise<void> {
    const before = this.cdp.connectedBrowserCount;
    console.error(`[Daemon] Reconnect requested for ${before} connected browser(s)`);
    const reconnected = await this.cdp.reconnectAll();
    if (reconnected > 0) this.health.clearTimeouts();
    const { state, reasons } = this.health.snapshot({ cdpConnected: this.cdp.connectedBrowserCount > 0 });
    console.error(`[Daemon] Reconnect finished: ${reconnected}/${before} browser(s), health ${state}`);
    this.sendJson(res, 200, { reconnected, total: before, health: { state, reasons } });
  }

  // ---------------------------------------------------------------------------
  // GET /api/overview
  // ---------------------------------------------------------------------------

  private handleOverview(res: ServerResponse): void {
    const tabs = this.cdp.tabManager.allTabs();
    this.sendJson(res, 200, {
      uptime: this.uptime,
      daemonPort: this.port,
      cdpPort: this.cdp.port,
      cdpConnected: this.cdp.connected,
      healthState: this.health.snapshot({ cdpConnected: this.cdp.connected }).state,
      tabCount: tabs.length,
      chromeVersion: this.cdp.chromeVersion ?? null,
      browsers: this.cdp.info(),
    });
  }

  // ---------------------------------------------------------------------------
  // GET /api/commands?limit=50
  // ---------------------------------------------------------------------------

  private handleCommands(url: string, res: ServerResponse): void {
    const limit = parseIntParam(url, "limit", 50);
    const records = this.history ? this.history.recent(limit) : [];
    this.sendJson(res, 200, { commands: records });
  }

  // ---------------------------------------------------------------------------
  // GET /api/logs?level=&limit=200
  // ---------------------------------------------------------------------------

  private handleLogs(url: string, res: ServerResponse): void {
    const limit = parseIntParam(url, "limit", 200);
    const level = parseStringParam(url, "level", "");
    const since = parseIntParam(url, "since", 0);
    const logs = logStore.recent(limit, level, since);
    this.sendJson(res, 200, { logs });
  }

  // ---------------------------------------------------------------------------
  // GET /api/sites?q=&domain=&invalidate=1
  // ---------------------------------------------------------------------------

  private handleSites(url: string, res: ServerResponse): void {
    if (parseStringParam(url, "invalidate", "") === "1") invalidateCatalog();
    const q = parseStringParam(url, "q", "");
    const domain = parseStringParam(url, "domain", "");
    // Keeps the original {adapters,total,cacheAge} fields and adds install/scan status (#44).
    this.sendJson(res, 200, queryCatalog({ q: q || undefined, domain: domain || undefined }));
  }

  // ---------------------------------------------------------------------------
  // GET /api/agents
  // ---------------------------------------------------------------------------

  private handleAgents(res: ServerResponse): void {
    const agents = this.agentRegistry?.all() ?? [];
    this.sendJson(res, 200, { agents });
  }

  // ---------------------------------------------------------------------------
  // PATCH /api/agents/:id  — rename an agent
  // ---------------------------------------------------------------------------

  private async handleAgentPatch(url: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const agentId = url.split("/")[3] ?? "";
    let body: Record<string, unknown>;
    try {
      const raw = await this.readBody(req, res);
      if (raw === null) return;
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }
    const rawLabel = typeof body.label === "string" ? body.label.trim() : null;
    if (!rawLabel) {
      this.sendJson(res, 400, { error: "Missing or invalid 'label' field" });
      return;
    }
    if (!this.agentRegistry) {
      this.sendJson(res, 503, { error: "Agent registry not available" });
      return;
    }
    const result = this.agentRegistry.updateLabel(agentId, rawLabel);
    if (result === "conflict") {
      this.sendJson(res, 409, { error: `Label '${rawLabel}' is already used by another agent` });
      return;
    }
    if (!result) {
      this.sendJson(res, 404, { error: "Agent not found or anonymous (cannot rename)" });
      return;
    }
    this.sendJson(res, 200, { agentId, label: rawLabel });
  }

  // ---------------------------------------------------------------------------
  // GET /api/agents/:id/context[?limit=N]
  // ---------------------------------------------------------------------------

  private handleAgentContext(url: string, res: ServerResponse): void {
    const parts = url.split("?");
    const segments = parts[0].split("/");
    const agentId = segments[3] ?? "";
    const limit = parseInt(new URL(url, "http://localhost").searchParams.get("limit") ?? "50", 10);
    const bindings = this.bindingStore?.forAgent(agentId) ?? [];
    const journal = this.journalManager?.getRecent(agentId, Number.isFinite(limit) && limit > 0 ? limit : 50) ?? [];
    this.sendJson(res, 200, { agentId, bindings, journal });
  }

  // ---------------------------------------------------------------------------
  // GET /api/bindings[?agentId=<id>]
  // ---------------------------------------------------------------------------

  private handleBindings(url: string, res: ServerResponse): void {
    const agentId = new URL(url, "http://localhost").searchParams.get("agentId");
    const all = this.bindingStore?.all() ?? [];
    const bindings = agentId ? all.filter((b) => b.agentId === agentId) : all;
    this.sendJson(res, 200, { bindings });
  }

  // ---------------------------------------------------------------------------
  // POST /api/bindings/:bbTabId/release  — operator force-release
  // ---------------------------------------------------------------------------

  private handleBindingRelease(url: string, res: ServerResponse): void {
    // URL: /api/bindings/<bbTabId>/release
    const bbTabId = url.split("/")[3] ?? "";
    if (!bbTabId) {
      this.sendJson(res, 400, { error: "Missing bbTabId" });
      return;
    }

    // Clear the in-memory lease on the live tab (if the tab still exists).
    const liveTab = this.cdp.tabManager.allTabs().find((t) => t.bbTabId === bbTabId);
    if (liveTab) {
      liveTab.leaseOwner = undefined;
      liveTab.leaseMode = "shared";
      void this.cdp.dropViewport(liveTab.targetId);
    }

    // Remove the persistent binding (whether or not the tab is live).
    const removed = this.bindingStore?.all().some((b) => b.bbTabId === bbTabId) ?? false;
    this.bindingStore?.remove(bbTabId);

    this.sendJson(res, 200, { bbTabId, released: true, wasLive: !!liveTab, hadBinding: removed });
  }

  // ---------------------------------------------------------------------------
  // POST /shutdown
  // ---------------------------------------------------------------------------

  private handleShutdown(_req: IncomingMessage, res: ServerResponse): void {
    this.sendJson(res, 200, { code: 0, message: "Shutting down" });

    setTimeout(() => {
      try { installLogInterceptor.flush?.(); } catch {}
      if (this.onShutdown) {
        this.onShutdown();
      }
    }, 100);
  }

  // ---------------------------------------------------------------------------
  // Utility
  // ---------------------------------------------------------------------------

  /** Read the body, or answer 413 and return null when it exceeds MAX_BODY_BYTES. */
  private readBody(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const tooLarge = () => {
        // Drain the rest so the 413 reaches the client instead of a reset.
        req.removeAllListeners("data");
        req.resume();
        this.sendJson(res, 413, { error: "Request body too large", limit: MAX_BODY_BYTES });
        resolve(null);
      };
      if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return tooLarge();
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) return tooLarge();
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (total <= MAX_BODY_BYTES) resolve(Buffer.concat(chunks).toString("utf-8"));
      });
      req.on("error", reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, data: unknown): void {
    // Every failure leaves the daemon with error, hint and action (see shared/errors.ts).
    if (data && typeof data === "object" && (data as { success?: unknown }).success === false) {
      data = withErrorInfo(data as { success: false; error?: string });
    }
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}

// ---------------------------------------------------------------------------
// URL query-string helpers
// ---------------------------------------------------------------------------

function parseIntParam(url: string, name: string, def: number): number {
  const m = new RegExp(`[?&]${name}=(\\d+)`).exec(url);
  if (!m) return def;
  const v = parseInt(m[1], 10);
  return Number.isFinite(v) && v > 0 ? v : def;
}

function parseStringParam(url: string, name: string, def: string): string {
  const m = new RegExp(`[?&]${name}=([^&]*)`).exec(url);
  return m ? decodeURIComponent(m[1]) : def;
}

// ---------------------------------------------------------------------------
// In-process log store (singleton)
//
// Captures lines written to stderr via a lightweight interceptor so the
// /api/logs endpoint can serve them without touching the filesystem.
// ---------------------------------------------------------------------------

export interface LogEntry {
  ts: number;
  level: "info" | "warn" | "error" | "debug";
  msg: string;
}

import { RingBuffer } from "./ring-buffer.js";

class LogStore {
  private readonly buf = new RingBuffer<LogEntry>(1000);

  push(entry: LogEntry): void {
    this.buf.push(entry);
  }

  recent(limit: number, level: string, since = 0): LogEntry[] {
    const all = this.buf.toArray();
    const filtered = all.filter(
      (e) => (!level || e.level === level) && e.ts > since,
    );
    return filtered.slice(-limit).reverse();
  }
}

export const logStore = new LogStore();

/**
 * Host header check against DNS rebinding: only IP literals (the WSL client
 * dials the Windows host IP) and localhost. A rebinding attack always uses a
 * hostname it controls, so it never passes.
 */
export function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.replace(/:\d+$/, "");
  return host === "localhost" || isIP(host.replace(/^\[|\]$/g, "")) !== 0;
}

/**
 * Append-only log file capped at `maxBytes`: when a write would cross it, the
 * file becomes `<path>.1` (older ones shift up to `<path>.<keep>`) and a fresh
 * one starts. Writes are synchronous, so a daemon that exits right after a
 * fatal error still leaves its last lines on disk.
 */
export class RotatingLogFile {
  private fd: number | null = null;
  private size = 0;

  constructor(
    readonly path: string,
    private readonly maxBytes = 10 * 1024 * 1024,
    private readonly keep = 3,
  ) {}

  /** Open (or create, mode 600) the file; false when it cannot be opened. */
  open(): boolean {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      this.fd = openSync(this.path, "a", 0o600);
      try { chmodSync(this.path, 0o600); } catch {}
      this.size = fstatSync(this.fd).size;
      return true;
    } catch {
      this.fd = null;
      return false;
    }
  }

  write(text: string): void {
    if (this.fd === null) return;
    const bytes = Buffer.byteLength(text);
    if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    if (this.fd === null) return;
    try {
      writeSync(this.fd, text);
      this.size += bytes;
    } catch {}
  }

  private rotate(): void {
    try { closeSync(this.fd!); } catch {}
    this.fd = null;
    try { unlinkSync(`${this.path}.${this.keep}`); } catch {}
    for (let i = this.keep - 1; i >= 1; i--) {
      try { renameSync(`${this.path}.${i}`, `${this.path}.${i + 1}`); } catch {}
    }
    try { renameSync(this.path, `${this.path}.1`); } catch {}
    this.open();
  }
}

/**
 * Console method → log level. The daemon's routine log goes through
 * console.error (stderr), so that stays "info"; failures use console.warn
 * ("warn"), and crashes go through {@link logError} ("error").
 */
const METHOD_TO_LEVEL: Record<string, LogEntry["level"]> = {
  error: "info",
  warn: "warn",
  info: "info",
  log: "info",
  debug: "debug",
};

let logFile: RotatingLogFile | null = null;
/** Set while a console method writes, so the stderr hook does not record its line twice. */
let inConsoleWrite = false;

function recordLog(level: LogEntry["level"], msg: string): void {
  const trimmed = msg.trimEnd();
  if (!trimmed) return;
  const entry: LogEntry = { ts: Date.now(), level, msg: trimmed };
  logStore.push(entry);
  logFile?.write(`${new Date(entry.ts).toISOString()} [${level}] ${trimmed}\n`);
}

function writeStderr(write: () => void): void {
  inConsoleWrite = true;
  try {
    write();
  } finally {
    inConsoleWrite = false;
  }
}

/**
 * Call once at daemon startup. Every console call and every other write to
 * stderr (Node warnings, a dependency's own output) is kept in `logStore` for
 * /api/logs and, when `logFilePath` is given, appended to that file, rotated
 * by size. The original output still reaches stdout/stderr.
 */
export function installLogInterceptor(
  logFilePath?: string,
  { maxBytes = 10 * 1024 * 1024, keep = 3 }: { maxBytes?: number; keep?: number } = {},
): void {
  if (logFilePath) {
    const file = new RotatingLogFile(logFilePath, maxBytes, keep);
    // Best-effort: if the file cannot be opened, keep logging to stderr.
    if (file.open()) {
      logFile = file;
      file.write(`\n===== ma-browser daemon started ${new Date().toISOString()} (pid ${process.pid}) =====\n`);
    }
  }

  for (const method of ["log", "warn", "error", "debug", "info"] as const) {
    const orig = (console[method] as (...a: unknown[]) => void).bind(console);
    (console[method] as (...a: unknown[]) => void) = (...args: unknown[]) => {
      const msg = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
      // Node prints its own warnings ("(node:123) Warning: ...") through console.error.
      recordLog(method === "error" && /^\(node:\d+\) /.test(msg) ? "warn" : METHOD_TO_LEVEL[method] ?? "info", msg);
      writeStderr(() => orig(...args));
    };
  }

  const stderrWrite = process.stderr.write.bind(process.stderr) as (...a: unknown[]) => boolean;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (!inConsoleWrite) recordLog("warn", typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return stderrWrite(chunk, ...rest);
  }) as typeof process.stderr.write;

  // Writes are synchronous, so there is nothing to flush. The fd stays open so
  // the shutdown path's own log lines still reach the file; the OS closes it
  // at exit.
  installLogInterceptor.flush = () => {};
}

installLogInterceptor.flush = (): void => {};  // placeholder before first call

/** Log at error level (crashes, fatal startup failures), to stderr and the log file. */
export function logError(msg: string): void {
  recordLog("error", msg);
  writeStderr(() => process.stderr.write(`${msg}\n`));
}
