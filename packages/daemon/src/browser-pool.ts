/**
 * BrowserPool — the set of browsers this daemon drives in parallel.
 *
 * `main` is the default browser, owned by the daemon's bring-up loop
 * (explicit endpoint > running managed browser > discovered browser > managed
 * launch; "discovered" only with `BB_CDP_DISCOVERY=1`). Further browsers join
 * through `cdp_attach` (or `BB_BROWSER_CDP_URLS` / `BB_CDP_DISCOVERY=all`) and
 * reconnect on their own if they drop.
 *
 * All connections share one TabStateManager, so short tab IDs stay globally
 * unique and every tab-scoped call routes to the browser that owns the tab.
 * Calls without a tab go to the caller's current tab's browser, then `main`.
 */

import { unlinkSync } from "node:fs";
import path from "node:path";
import {
  browserIdFor,
  compareTabSnapshots,
  pairedTargets,
  windowStateChanges,
  differencesFromBrowser,
  errorResponse,
  currentManagedBrowserDir,
  isManagedDebugger,
  discoverCdpEndpoints,
  explainCdpFailure,
  inspectCdp,
  isIsolatedUserDataDir,
  isLoopbackHost,
  isProcessAlive,
  launchIsolatedBrowser,
  launchManagedBrowser,
  managedLaunchProblem,
  noteManagedBrowserCloseRequested,
  shellArg,
  parseCdpAddress,
  processHints,
  stopIsolatedBrowser,
  type IsolatedBrowser,
  readManagedPid,
  readManagedPort,
  readPersistedBrowserMode,
  resolveInitialBrowserMode,
  sameUserDataDir,
  saveTabSnapshot,
  loadTabSnapshot,
  snapshotProblems,
  restorableUrl,
  RESTORABLE_CHROME_PAGES,
  RESTORABLE_SCHEMES,
  windowsStealth,
  writePersistedBrowserMode,
  type BrowserDisplayMode,
  type BrowserInfo,
  type BrowserModeInfo,
  type BrowserWindowModeInfo,
  type CdpAddress,
  type LaunchManagedBrowserOptions,
  type PageViewport,
  type Request,
  type Response,
  type ResponseData,
  type TabSnapshot,
  type TabSnapshotReport,
  type ViewportSettings,
  type WindowModeDriver,
} from "@ma-browser/shared";
import {
  CdpConnection,
  CommandCancelledError,
  cdpCallContext,
  isOwnerCancelled,
  onOwnerCancel,
  type CdpTargetInfo,
} from "./cdp-connection.js";
import type { TabState, TabStateManager } from "./tab-state.js";
import type { AgentSession, SessionManager } from "./session-state.js";
import type { StateStore } from "./state-store.js";
import { launchProblemError } from "./launch-problem.js";
import { NewTabGuard } from "./new-tab-guard.js";
import { TabGroups, type ReconcileResult } from "./tab-groups.js";
import { READ_PAGE_SIZE, READ_PAGE_VIEWPORT, ViewportStore, applyViewport, clearViewport, viewportTookEffect, type TabViewport } from "./viewport-emulation.js";

/** Attached browsers, re-attached on the next daemon start (e.g. after a tray mode switch). */
const ATTACHED_FILE = "attached-browsers.json";

/** Backoff before re-attaching an offline saved browser: 1s, 2s, 4s ... capped at 30s. */
function defaultRetryDelay(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
}

type AttachmentResult = { id: string; already: boolean };
interface Attaching {
  controller: AbortController;
  conn?: CdpConnection;
  result: Promise<AttachmentResult>;
}

type JsonObject = Record<string, unknown>;

export interface PoolTarget extends CdpTargetInfo {
  browserId: string;
}

export interface BrowserPoolOptions {
  windowDriver?: WindowModeDriver;
  launcher?: (port: number, opts?: LaunchManagedBrowserOptions) => Promise<{ host: string; port: number } | null>;
  platform?: NodeJS.Platform;
  /** Do not load, persist or restore other runs' attachments in a pinned daemon. */
  strictCdp?: boolean;
  /** Force `main` to be treated as managed (tests). */
  forceManaged?: boolean;
  /** Delay before the Nth re-attach attempt of an offline saved browser (tests shorten it). */
  retryDelay?: (attempt: number) => number;
}

/** An error that knows its code and how the caller recovers; dispatch turns it into an errorResponse. */
export class HintedError extends Error {
  constructor(readonly code: string, message: string, readonly hint: string, readonly action: string) {
    super(message);
  }
}

/** How a new tab is opened. */
export interface NewTabOptions {
  /** Emulated before the page loads. */
  viewport?: ViewportSettings;
  /** Called with the target ID while the tab is still blank. */
  onCreated?: (targetId: string) => void;
}

export class BrowserPool {
  /** Opens tabs that pages open by themselves in the background. */
  readonly newTabGuard: NewTabGuard;
  private readonly tabGroups = new TabGroups();
  private readonly viewports: ViewportStore;
  readonly main: CdpConnection;
  readonly tabManager: TabStateManager;
  /** Browsers attached beyond `main`, keyed by browser ID. */
  private readonly extra = new Map<string, CdpConnection>();
  /** Per-target serial queue: commands on the same tab run one at a time. */
  private tabQueues = new Map<string, Promise<void>>();
  private readonly windowDriver: WindowModeDriver;
  private readonly launcher: (port: number, opts?: LaunchManagedBrowserOptions) => Promise<{ host: string; port: number } | null>;
  private readonly platform: NodeJS.Platform;
  private readonly strictCdp: boolean;
  private readonly forceManaged: boolean;
  private readonly retryDelay: (attempt: number) => number;
  /** Browsers the user wants attached, persisted across runs; offline ones are retried until detached. */
  private readonly desired = new Map<string, CdpAddress>();
  private readonly attaching = new Map<string, Attaching>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each offline saved browser is tried next, and why the last try failed (#65). */
  private readonly nextRetry = new Map<string, { at: number; error?: string }>();
  /** Whether restoreAttachments ran, so every saved browser is being brought back. */
  private restoring = false;
  /** Disposable instances this daemon started (`isolated start`), by browser ID. */
  private readonly isolated = new Map<string, IsolatedBrowser>();
  private stopped = false;

  private modeSwitchInFlight = false;
  /** Browser.close sent by closeManagedBrowser since the daemon started (it logs each). */
  private managedCloses = 0;
  private swapBarrier: Promise<void> | null = null;
  /** Complete admitted commands, including time spent outside CDP and in tab queues. */
  private readonly activeCommands = new Set<Promise<void>>();
  private guardEpoch = 0;
  private stealthSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly stealthSweepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private virtualStealthState: boolean | null = null;
  private readonly virtualStealthStates = new Map<string, boolean>();
  private cachedManagedPid: number | null = null;
  private cachedManagedPort: number | null = null;
  private readonly browserProcessCache = new Map<string, { debuggerUrl: string | null; pid: number | null; userDataDir?: string }>();

  constructor(main: CdpConnection, private readonly store?: StateStore, options: BrowserPoolOptions = {}) {
    this.main = main;
    this.tabManager = main.tabManager;
    this.windowDriver = options.windowDriver ?? windowsStealth;
    this.launcher = options.launcher ?? launchManagedBrowser;
    this.platform = options.platform ?? process.platform;
    this.strictCdp = options.strictCdp ?? false;
    this.forceManaged = options.forceManaged ?? false;
    this.retryDelay = options.retryDelay ?? defaultRetryDelay;
    this.newTabGuard = new NewTabGuard(this);
    this.viewports = new ViewportStore(store);
    this.adopt(main);
    const saved = this.strictCdp ? [] : store?.read<CdpAddress[]>(ATTACHED_FILE);
    if (Array.isArray(saved)) {
      for (const addr of saved) {
        if (addr && typeof addr.host === "string" && Number.isInteger(addr.port) && addr.port > 0 && addr.port <= 65535) {
          this.desired.set(browserIdFor(addr.host, addr.port), addr);
        }
      }
    }
  }

  /** Wire up a connection before its first connect. */
  private adopt(conn: CdpConnection): void {
    conn.onSessionOpened = async (targetId, send) => {
      const saved = this.viewports.get(targetId);
      if (!saved) return;
      await applyViewport(send, saved.settings).catch((err) => {
        console.warn(`[Daemon] Could not restore the viewport of tab ${this.tabManager.getShortId(targetId) ?? targetId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    };
    conn.onTargetsListed = (live) => this.viewports.prune(conn.browserId, live);
    conn.onConnected = () => void this.loadTabGroups(conn);
  }

  /** Try each desired endpoint once now. Offline entries keep retrying until detached. */
  async restoreAttachments(): Promise<void> {
    if (this.strictCdp || this.stopped) return;
    this.restoring = true;
    await Promise.all([...this.desired].map(async ([id, addr]) => {
      try {
        await this.attach(addr);
      } catch (err) {
        console.error(
          `[Daemon] Saved browser ${id} is offline (${err instanceof Error ? err.message : String(err)}); ` +
          `retrying in the background until it returns or is detached`,
        );
        this.scheduleRetry(id, 0, err);
      }
    }));
  }

  /** Re-attach a desired-but-offline browser after a backoff; reschedules itself until it succeeds or is detached. */
  private scheduleRetry(id: string, attempt: number, error?: unknown): void {
    if (this.stopped || !this.desired.has(id) || this.extra.has(id)) return;
    this.clearRetry(id);
    const delay = this.retryDelay(attempt);
    const timer = setTimeout(() => {
      this.retries.delete(id);
      const addr = this.desired.get(id);
      if (this.stopped || !addr) return;
      this.attach(addr).then(() => this.nextRetry.delete(id), (err) => this.scheduleRetry(id, attempt + 1, err));
    }, delay);
    timer.unref?.();
    this.retries.set(id, timer);
    this.nextRetry.set(id, { at: Date.now() + delay, error: error === undefined ? undefined : error instanceof Error ? error.message : String(error) });
  }

  private clearRetry(id: string): void {
    const timer = this.retries.get(id);
    if (timer) clearTimeout(timer);
    this.retries.delete(id);
    this.nextRetry.delete(id);
  }

  /**
   * Saved browsers that are not connected: listed as offline, with the next retry (#65).
   * Only those this daemon is bringing back: the orange tier never restores saved
   * browsers, so they are not listed there unless one was attached and dropped this run.
   */
  private offlineRows(): BrowserInfo[] {
    return [...this.desired]
      .filter(([id]) => !this.extra.has(id) && id !== this.main.browserId && (this.restoring || this.nextRetry.has(id)))
      .map(([id, addr]) => {
        const next = this.nextRetry.get(id);
        return {
          id, host: addr.host, port: addr.port, connected: false, default: false, origin: "attached" as const, tabs: 0, offline: true,
          ...(next ? { nextRetryAt: new Date(next.at).toISOString(), ...(next.error ? { lastError: next.error } : {}) } : {}),
        };
      });
  }

  /** Whether `id` has a pending background re-attach (tests). */
  hasPendingRetry(id: string): boolean {
    return this.retries.has(id);
  }

  private saveAttachments(): void {
    if (!this.strictCdp) this.store?.write(ATTACHED_FILE, [...this.desired.values()]);
  }

  private all(): CdpConnection[] {
    return [this.main, ...this.extra.values()];
  }

  /** The browser used when nothing else picks one: `main`, else the first live attached browser. */
  primary(): CdpConnection {
    if (this.main.connected) return this.main;
    return [...this.extra.values()].find((c) => c.connected) ?? this.main;
  }

  get connectedBrowserCount(): number {
    let count = this.main.connected ? 1 : 0;
    for (const conn of this.extra.values()) if (conn.connected) count++;
    return count;
  }

  get connected(): boolean {
    return this.all().some((c) => c.connected);
  }

  /**
   * Drop and re-open the CDP socket of every connected browser, keeping the
   * browsers, their tabs and short IDs. Clears a half-dead socket (commands
   * time out while the socket still looks open). Returns how many came back.
   */
  async reconnectAll(): Promise<number> {
    let ok = 0;
    for (const conn of this.all().filter((c) => c.connected)) {
      conn.disconnect();
      try {
        await conn.connect();
        ok++;
      } catch (err) {
        console.error(`[Daemon] Reconnect to browser ${conn.browserId} failed: ${err instanceof Error ? err.message : String(err)}`);
        // Hand the browser back to its background loop: bring-up for main, reconnect for attached ones.
        conn.onUnexpectedClose?.();
      }
    }
    return ok;
  }

  get host(): string { return this.primary().host; }
  get port(): number { return this.primary().port; }
  get lastError(): string | null { return this.primary().lastError; }
  get chromeVersion(): string | null { return this.primary().chromeVersion; }

  /** Aggregate in-flight CDP call stats across all browsers in the pool. */
  pendingStats(now = Date.now(), owner?: number): { count: number; oldestMethod?: string; oldestAgeMs?: number } {
    let count = 0;
    let oldestMethod: string | undefined;
    let oldestAgeMs: number | undefined;
    for (const c of this.all()) {
      const s = c.pendingStats(now, owner);
      count += s.count;
      if (s.oldestAgeMs !== undefined && (oldestAgeMs === undefined || s.oldestAgeMs > oldestAgeMs)) {
        oldestAgeMs = s.oldestAgeMs;
        oldestMethod = s.oldestMethod;
      }
    }
    return oldestMethod !== undefined ? { count, oldestMethod, oldestAgeMs } : { count: 0 };
  }

  /** Disconnect all browsers in the pool (for daemon shutdown). */
  disconnectAll(): void {
    this.stopped = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    for (const pending of this.attaching.values()) pending.controller.abort();
    this.attaching.clear();
    if (this.stealthSweepTimer) {
      clearTimeout(this.stealthSweepTimer);
      this.stealthSweepTimer = null;
    }
    for (const timer of this.stealthSweepTimers.values()) clearTimeout(timer);
    this.stealthSweepTimers.clear();
    for (const c of this.all()) {
      c.onPageTargetCreated = null;
      c.onConnected = null;
      c.disconnect();
    }
  }

  /**
   * Admit a complete command before it resolves any target IDs. Once a swap
   * closes admission, new commands wait while already admitted commands drain.
   * The check and registration deliberately have no intervening await.
   */
  async runCommand<T>(fn: () => Promise<T>): Promise<T> {
    while (this.swapBarrier) {
      await this.swapBarrier;
    }
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    this.activeCommands.add(done);
    try {
      return await fn();
    } finally {
      this.activeCommands.delete(done);
      finish();
    }
  }

  private async drainCommands(timeoutMs: number): Promise<void> {
    if (this.activeCommands.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...this.activeCommands]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new HintedError("mode_busy", "Mode switch cancelled: browser commands were still running", "仍有浏览器命令在执行，已取消模式切换。等它们结束后再切换。", "ma-browser mode status")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** True while `main` is undergoing a fallback hot-swap restart. */
  isSwapping(): boolean {
    return this.swapBarrier !== null;
  }

  /** Wait for an in-flight fallback hot-swap to complete (no-op if none). */
  async waitForSwap(): Promise<void> {
    if (this.swapBarrier) {
      await this.swapBarrier;
    }
  }

  /** Resolves once any browser is connected (and any hot-swap has finished). */
  async waitUntilReady(): Promise<void> {
    if (this.swapBarrier) {
      await this.swapBarrier;
    }
    if (this.connected) return;
    return Promise.any(this.all().map((c) => c.waitUntilReady())).catch((err: AggregateError) => {
      throw err.errors?.[0] ?? err;
    });
  }

  /** IDs of attached (non-main) browsers, so the bring-up loop never connects `main` to one twice. */
  extraIds(): Set<string> {
    return new Set(this.extra.keys());
  }

  hasLiveExtra(): boolean {
    return [...this.extra.values()].some((c) => c.connected);
  }

  /** Find a browser by ID, port, or address. */
  find(ref: string): CdpConnection | undefined {
    const addr = parseCdpAddress(ref);
    const id = addr ? browserIdFor(addr.host, addr.port) : ref;
    const matches = this.all().filter((c) => c.browserId === id || c.browserId === ref);
    return matches.find((c) => c.connected) ?? matches[0];
  }

  /** A connected browser for `ref`, with a readable error when it isn't usable. */
  resolveBrowser(ref: string): CdpConnection {
    const conn = this.find(ref);
    if (!conn || (conn === this.main && !conn.connected)) {
      const ids = this.info().filter((b) => b.connected).map((b) => b.id);
      throw new HintedError(
        "browser_not_attached",
        `Browser not attached: ${ref} (attached: ${ids.join(", ") || "none"})`,
        "daemon 没有接入这个浏览器（ID 写错，或还没 attach）。用下面的命令接入它，或先用 ma-browser cdp list 查看可用的浏览器。",
        `ma-browser cdp attach ${shellArg(ref)}`,
      );
    }
    if (!conn.connected) {
      throw new Error(`Browser ${conn.browserId} is disconnected (${conn.lastError ?? "reconnecting"}); retrying in the background`);
    }
    return conn;
  }

  // ---------------------------------------------------------------------------
  // Targets
  // ---------------------------------------------------------------------------

  /** Targets across connected browsers (primary first), optionally limited to one browser. */
  async getTargets(browser?: string): Promise<PoolTarget[]> {
    const conns = browser ? [this.resolveBrowser(browser)] : this.ordered();
    const lists = await Promise.all(
      conns.map(async (c) => {
        try {
          return (await c.getTargets()).map((t) => ({ ...t, browserId: c.browserId }));
        } catch {
          return [];
        }
      }),
    );
    return lists.flat();
  }

  private ordered(): CdpConnection[] {
    const primary = this.primary();
    return [primary, ...this.all().filter((c) => c !== primary)].filter((c) => c.connected);
  }

  /**
   * Resolve a tab reference: short ID, full target ID, or (1-3 digits only) a
   * list index. Short IDs are at least 4 hex chars, so an unknown or stale
   * short ID never falls back to "whatever tab sits at that index".
   */
  findPageTarget<T extends CdpTargetInfo>(targets: T[], ref: string): T | undefined {
    const resolved = this.tabManager.resolveShortId(ref);
    return (resolved ? targets.find((t) => t.id === resolved) : undefined)
      ?? targets.find((t) => t.id === ref)
      ?? (/^\d{1,3}$/.test(ref) ? targets[Number(ref)] : undefined);
  }

  /**
   * Ensure we have a valid page target and return it. Supports resolution by:
   *   - short ID string
   *   - full target ID string
   *   - numeric index
   *   - undefined (use session.currentTargetId; without one, throw no_current_tab)
   *
   * `browser` limits the search to one browser. When `session` is provided,
   * the resolved target is recorded back into session.currentTargetId so each
   * caller maintains its own "current tab".
   */
  async ensurePageTarget(tabRef?: string | number, session?: AgentSession, browser?: string): Promise<PoolTarget> {
    const targets = (await this.getTargets(browser)).filter((t) => t.type === "page");
    if (targets.length === 0) throw new Error(browser ? `No page target found in browser ${browser}` : "No page target found");

    let target: PoolTarget | undefined;

    if (typeof tabRef === "string") {
      target = this.findPageTarget(targets, tabRef);
    } else if (typeof tabRef === "number") {
      target = targets[tabRef];
      if (!target) throw new HintedError("tab_not_found", `Tab not found: index ${tabRef}`, "没有这个索引的标签页，先用 tab list 查看现有标签", "ma-browser tab list");
    } else if (session?.currentTargetId) {
      target = targets.find((t) => t.id === session.currentTargetId);
    }

    if (typeof tabRef === "string" && !target) {
      const known = this.tabManager.getTab(this.tabManager.resolveShortId(tabRef) ?? tabRef);
      const owner = known?.browserId ? this.find(known.browserId) : undefined;
      if (owner && !owner.connected) {
        throw new Error(`Tab ${tabRef} is in browser ${owner.browserId}, which is disconnected (${owner.lastError ?? "reconnecting"})`);
      }
      // A browser that closed gracefully destroyed its tabs first; say which one is down.
      const down = [...this.extra.values()].filter((c) => !c.connected).map((c) => c.browserId);
      throw new Error(`Tab not found: ${tabRef}${down.length ? ` (browser ${down.join(", ")} is disconnected; its tabs are gone)` : ""}`);
    }

    if (!target) {
      // Never guess: targets[0] is usually the user's own tab. A session with
      // no current tab (new, or its tab was closed) must open or pick one.
      throw new HintedError(
        "no_current_tab",
        session?.currentTargetId
          ? "no_current_tab: your current tab was closed; nothing was done"
          : "no_current_tab: this session has not opened or selected a tab yet; nothing was done",
        "这个会话还没有自己的标签页。ma-browser 不会借用用户已打开的标签，请先用 `ma-browser open <网址>` 打开一个页面，或用 tab select 明确选择一个标签",
        "",
      );
    }
    if (session) session.currentTargetId = target.id;
    const tab = this.tabManager.getTab(target.id);
    if (!tab?.unresponsive) {
      await this.attachAndEnable(target.id);
    }
    return target;
  }

  /** The connection that owns `targetId`. */
  async connFor(targetId: string): Promise<CdpConnection> {
    const attached = this.all().find((c) => c.connected && c.hasSession(targetId));
    if (attached) return attached;
    for (const c of this.ordered()) {
      try {
        if ((await c.getTargets()).some((t) => t.id === targetId)) return c;
      } catch {}
    }
    throw new Error(`Tab not found: ${targetId}`);
  }

  /** Browser for a new tab: explicit `browser`, else the session's current tab's browser, else primary. */
  private browserForNewTab(browser?: string, session?: AgentSession): CdpConnection {
    if (browser) return this.resolveBrowser(browser);
    const current = session?.currentTargetId;
    const owner = current ? this.all().find((c) => c.connected && c.hasSession(current)) : undefined;
    const primary = this.primary();
    if (!owner && !primary.connected) throw new Error("CDP not connected");
    return owner ?? primary;
  }

  /**
   * Open a background tab and attach to it. Returns its targetId. The tab
   * starts blank and is marked as the session's before it loads `url`, so a
   * dialog the page opens while loading is handled as on any agent tab.
   */
  async createTarget(url: string, browser?: string, session?: AgentSession, options: NewTabOptions = {}): Promise<string> {
    const conn = this.browserForNewTab(browser, session);
    const { targetId } = await conn.browserCommand<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
    await conn.attachAndEnable(targetId);
    const tab = this.tabManager.getTab(targetId);
    if (tab && session) tab.openedBy = session.id;
    if (options.viewport) await this.setViewport(targetId, options.viewport, session?.id ?? "");
    options.onCreated?.(targetId);
    if (url !== "about:blank") await conn.sessionCommand(targetId, "Page.navigate", { url });
    return targetId;
  }

  /** Open in the background what the page in `opener` wanted to open in front (see new-tab-guard.ts). */
  async openFromPage(
    opener: TabState,
    page: { url: string; referrer?: string; name?: string; onCreated?: (targetId: string) => void },
    session?: AgentSession,
  ): Promise<string> {
    // Nobody waits for the page to load: the click has been made.
    const load = (targetId: string) => this.sessionCommand<{ isDownload?: boolean }>(targetId, "Page.navigate", { url: page.url, ...(page.referrer ? { referrer: page.referrer } : {}) });
    // A named window is reused, as the browser itself would.
    const reused = page.name ? opener.openedWindows.get(page.name) : undefined;
    if (reused && this.tabManager.getTab(reused)) {
      void load(reused).catch(() => {});
      return reused;
    }
    // Inherit the opener's phone viewport before the first navigation so the new
    // tab loads at the same mobile dimensions, DPR and touch capability.
    const inherited = this.viewportOf(opener.targetId);
    const targetId = await this.createTarget("about:blank", opener.browserId, session, {
      onCreated: page.onCreated,
      ...(inherited ? { viewport: { ...inherited.settings } } : {}),
    });
    // A tab that only started a download stays blank: close it, as the browser would.
    void load(targetId).then((r) => (r.isDownload ? this.closeTarget(targetId) : undefined)).catch(() => {});
    if (page.name) opener.openedWindows.set(page.name, targetId);
    // The browser would have put it next to its opener, in the same group.
    if (opener.group) void this.groupTab(targetId, opener.group).catch(() => {});
    return targetId;
  }

  // ---------------------------------------------------------------------------
  // Tab groups
  // ---------------------------------------------------------------------------

  /**
   * Whether the tab-group extension may be loaded into a browser: only into
   * ma-browser's own, the managed one and those of `isolated start`. Never into
   * one that was attached, wherever its profile is, nor into a default browser
   * that is somebody else's.
   */
  private async mayExtend(conn: CdpConnection): Promise<boolean> {
    return conn === this.main ? this.isMainManaged() : this.isolated.has(conn.browserId);
  }

  private async loadTabGroups(conn: CdpConnection): Promise<void> {
    if (!(await this.mayExtend(conn)) || !conn.connected) return;
    await this.tabGroups.load(conn).catch((err) => {
      if (!conn.connected) return;
      console.warn(`[Daemon] Tab groups are not available in browser ${conn.browserId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * Put a tab into the group called `name`, creating the group if needed.
   * Returns null, or why it could not be done (for a person to read).
   */
  async groupTab(targetId: string, name: string): Promise<string | null> {
    const conn = await this.connFor(targetId);
    if (!(await this.mayExtend(conn))) return "这个浏览器不是 ma-browser 自己起的，不往里面装标签组扩展，所以没有分组。";
    try {
      await this.tabGroups.add(conn, targetId, name);
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
      if (!this.tabManager.getTab(targetId)) return "标签在放进标签组之前就关掉了。";
      console.warn(`[Daemon] Could not put tab ${this.tabManager.getShortId(targetId) ?? targetId} into group "${name}": ${err instanceof Error ? err.message : String(err)}`);
      return "没能放进标签组，页面已照常打开。原因见 daemon 日志。";
    }
    const tab = this.tabManager.getTab(targetId);
    if (tab) tab.group = name;
    return null;
  }

  /**
   * An agent is done with the tab (tab release): take it out of the group the
   * daemon put it in, so the group goes away with its last agent tab instead
   * of staying among Chrome's saved tab groups. Groups the user made keep
   * their tabs. Best effort: the release itself never fails on it.
   */
  async ungroupReleasedTab(targetId: string): Promise<void> {
    const tab = this.tabManager.getTab(targetId);
    if (!tab?.group) return;
    try {
      const conn = await this.connFor(targetId);
      if (await this.mayExtend(conn)) await this.tabGroups.ungroupOwn(conn, targetId);
      tab.group = undefined;
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
      console.warn(`[Daemon] Could not take released tab ${tab.shortId} out of group "${tab.group}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Tab snapshots (see packages/shared/src/tab-snapshot.ts)
  // ---------------------------------------------------------------------------

  /**
   * Record what the browser shows and save it under backups/<date>/. Throws a
   * HintedError when it cannot be complete (no extension, or tabs it did not
   * see), so a caller about to restart the browser stops instead.
   */
  async saveTabSnapshot(label: string, browser?: string): Promise<{ snapshot: TabSnapshot; file: string }> {
    const conn = browser ? this.find(browser) : this.main;
    if (!conn?.connected) {
      throw new HintedError("snapshot_failed", `Browser ${browser ?? this.main.browserId} is not connected`, "浏览器没连上，拍不了标签快照。", "ma-browser status");
    }
    if (!(await this.mayExtend(conn))) {
      throw new HintedError("snapshot_failed", `Browser ${conn.browserId} was not started by ma-browser`, "只有 ma-browser 自己起的浏览器能拍标签快照（要装标签组扩展），这个浏览器不能。", "ma-browser cdp list");
    }
    let raw: Pick<TabSnapshot, "windows" | "groups">;
    try {
      raw = await this.tabGroups.snapshot(conn);
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
      throw new HintedError("snapshot_failed", `Could not read the tabs: ${err instanceof Error ? err.message : String(err)}`, "读不到浏览器的标签和分组，没拍成快照。", "ma-browser status");
    }
    const seen = new Set(raw.windows.flatMap((w) => w.tabs.map((t) => t.targetId)));
    const unseen = (await conn.getTargets()).filter((t) => t.type === "page" && !/^(devtools|chrome-extension):/.test(t.url) && !seen.has(t.id));
    if (unseen.length) {
      throw new HintedError("snapshot_failed", `The snapshot misses ${unseen.length} tab(s): ${unseen.map((t) => t.url).join(", ")}`, "快照里少了标签，不完整，不能拿来复原。", "ma-browser tab list");
    }
    const snapshot: TabSnapshot = { version: 1, takenAt: new Date().toISOString(), browser: conn.browserId, ...raw };
    return { snapshot, file: saveTabSnapshot(snapshot, label) };
  }

  /** Make the browser show `snapshot` again, then record and compare what it shows. */
  async restoreTabSnapshot(snapshot: TabSnapshot, browser?: string): Promise<{ result: ReconcileResult; after: string; afterSnapshot: TabSnapshot; report: TabSnapshotReport }> {
    const conn = browser ? this.find(browser) : this.main;
    if (!conn?.connected || !(await this.mayExtend(conn))) {
      throw new HintedError("snapshot_failed", `Browser ${browser ?? this.main.browserId} cannot be restored`, "只有已连上、由 ma-browser 自己起的浏览器能按快照复原。", "ma-browser cdp list");
    }
    const problems = snapshotProblems(snapshot);
    if (problems.length) {
      throw new HintedError("snapshot_failed", `The snapshot is not usable: ${problems.join("; ")}`, "这个快照不完整或已损坏，没有按它复原，浏览器没有改动。", "ma-browser tab snapshot");
    }
    const result = await this.tabGroups.reconcile(conn, snapshot);
    const after = await this.saveTabSnapshot("after-restore", browser);
    return { result, after: after.file, afterSnapshot: after.snapshot, report: compareTabSnapshots(snapshot, after.snapshot) };
  }

  // ---------------------------------------------------------------------------
  // Viewport emulation
  // ---------------------------------------------------------------------------

  viewportOf(targetId: string): TabViewport | undefined {
    return this.viewports.get(targetId);
  }

  /** Emulate a phone viewport on one tab, on behalf of session `owner`. */
  async setViewport(targetId: string, settings: ViewportSettings, owner: string): Promise<void> {
    const conn = await this.connFor(targetId);
    await applyViewport((method, params) => conn.sessionCommand(targetId, method, params), settings);
    this.viewports.set(targetId, { settings, owner, browserId: conn.browserId, since: Date.now() });
    await this.waitForViewport(targetId, viewportTookEffect(settings));
  }

  /** Give the tab its window's own size back. Returns whether it was emulated. */
  async resetViewport(targetId: string): Promise<boolean> {
    // Forgotten first: a tab that cannot be reached now must not get it back on its next session.
    const had = this.viewports.get(targetId);
    this.viewports.delete(targetId);
    const conn = await this.connFor(targetId);
    const size = had && await conn.sessionCommand<{ result?: { value?: string } }>(targetId, "Runtime.evaluate", { expression: READ_PAGE_SIZE, returnByValue: true }, 500)
      .then((r) => r.result?.value, (err) => { if (err instanceof CommandCancelledError) throw err; });
    await clearViewport((method, params) => conn.sessionCommand(targetId, method, params));
    if (had && size) await this.waitForViewport(targetId, viewportTookEffect(had.settings, size));
    return !!had;
  }

  /** Wait briefly until the page shows a changed viewport; a page that is busy gets it later. */
  private async waitForViewport(targetId: string, expression: string): Promise<void> {
    const deadline = Date.now() + 500;
    try {
      while (Date.now() < deadline) {
        const r = await this.sessionCommand<{ result?: { value?: boolean } }>(targetId, "Runtime.evaluate", { expression, returnByValue: true }, 500);
        if (r.result?.value) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
    }
  }

  /** resetViewport() for tabs changing hands: only if emulated, and a failure is logged, not thrown. */
  async dropViewport(targetId: string): Promise<void> {
    if (!this.viewports.get(targetId)) return;
    await this.resetViewport(targetId).catch((err) => {
      if (err instanceof CommandCancelledError) throw err;
      console.warn(`[Daemon] Could not reset the viewport of tab ${this.tabManager.getShortId(targetId) ?? targetId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /**
   * End emulations whose session is gone: `ended` just expired, and after a
   * daemon restart a session that has not come back within `maxIdleMs`.
   */
  async dropOrphanedViewports(ended: ReadonlySet<string>, isKnown: (sessionId: string) => boolean, maxIdleMs: number, now = Date.now()): Promise<void> {
    for (const [targetId, viewport] of this.viewports.entries()) {
      if (!this.tabManager.getTab(targetId)) {
        // Closed since; while its browser is away it may still come back.
        if (this.all().some((c) => c.browserId === viewport.browserId && c.connected)) this.viewports.delete(targetId);
        continue;
      }
      if (ended.has(viewport.owner) || (!isKnown(viewport.owner) && viewport.since < now - maxIdleMs)) await this.dropViewport(targetId);
    }
  }

  /** The size, pixel ratio, touch points and user agent the page sees right now. */
  async pageViewport(targetId: string): Promise<PageViewport> {
    return this.evaluate<PageViewport>(targetId, READ_PAGE_VIEWPORT, true);
  }

  /**
   * Close a tab and return once the browser no longer lists it. Chrome acks
   * Target.closeTarget while still listing the closing tab, so a caller that
   * lists tabs right afterwards (e.g. a site run after auto-heal closed its
   * probe tabs) could pick the dying tab and fail with "Session with given id
   * not found". The last tab of ma-browser's own browser is refused: closing it quits the
   * browser, with no snapshot, outside closeManagedBrowser (the way to close or restart it).
   */
  async closeTarget(targetId: string): Promise<void> {
    const conn = await this.connFor(targetId);
    if (await this.isConnectionManaged(conn)) {
      const pages = (await conn.getTargets()).filter((t) => t.type === "page");
      if (pages.length <= 1 && pages.some((t) => t.id === targetId)) {
        throw new HintedError(
          "last_tab",
          `Tab ${targetId} is the last tab of ma-browser's managed browser ${conn.browserId}; closing it would quit the browser without a tab snapshot`,
          "这是受管浏览器的最后一个标签，关掉它浏览器会直接退出，也不会先拍标签快照，所以没有关。要重启浏览器请用 mode restart，它会先拍快照再关。",
          "ma-browser mode restart",
        );
      }
    }
    await conn.browserCommand("Target.closeTarget", { targetId });
    for (let i = 0; i < 60; i++) {
      const listed = await conn.getTargets().then((ts) => ts.some((t) => t.id === targetId), () => false);
      if (!listed) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async attachAndEnable(targetId: string): Promise<string> {
    return (await this.connFor(targetId)).attachAndEnable(targetId);
  }

  /** Does the tab's renderer still answer CDP? (see CdpConnection.isResponsive) */
  async isResponsive(targetId: string): Promise<boolean> {
    return (await this.connFor(targetId)).isResponsive(targetId);
  }

  /**
   * The tab a timed-out command was working on: the one its CDP calls still
   * wait on, else the tab it named, else the session's current tab.
   */
  commandTab(owner: number, tabRef?: unknown, currentTargetId?: string): TabState | undefined {
    for (const c of this.all()) {
      const tab = c.pendingTab(owner);
      if (tab) return tab;
    }
    if (typeof tabRef === "string") return this.tabManager.getTab(this.tabManager.resolveShortId(tabRef) ?? tabRef);
    return currentTargetId ? this.tabManager.getTab(currentTargetId) : undefined;
  }

  /** A command used up its budget: flag tabs that answered nothing meanwhile (see CdpConnection.markSilentTabs). */
  markSilentTabs(owner: number): void {
    for (const c of this.all()) c.markSilentTabs(owner);
  }

  async sessionCommand<T = unknown>(targetId: string, method: string, params: JsonObject = {}, timeoutMs?: number): Promise<T> {
    return (await this.connFor(targetId)).sessionCommand<T>(targetId, method, params, timeoutMs);
  }

  /**
   * Make the tab the visible one in its window and raise the window. Takes the
   * foreground from the user: only for `open --front` and `tab select`, which
   * ask for exactly that.
   */
  async activateTarget(targetId: string): Promise<void> {
    await (await this.connFor(targetId)).browserCommand("Target.activateTarget", { targetId });
  }

  /** Run `fn` while the browser keeps drawing the tab, wherever it is (see CdpConnection.withFrames). */
  async withFrames<T>(targetId: string, fn: () => Promise<T>): Promise<T> {
    return (await this.connFor(targetId)).withFrames(targetId, fn);
  }

  async pageCommand<T = unknown>(targetId: string, method: string, params: JsonObject = {}): Promise<T> {
    return (await this.connFor(targetId)).pageCommand<T>(targetId, method, params);
  }

  async evaluate<T>(targetId: string, expression: string, returnByValue = true): Promise<T> {
    return (await this.connFor(targetId)).evaluate<T>(targetId, expression, returnByValue);
  }

  async startTraceInjection(targetId: string): Promise<void> {
    return (await this.connFor(targetId)).startTraceInjection(targetId);
  }

  async stopTraceInjection(targetId: string): Promise<void> {
    return (await this.connFor(targetId)).stopTraceInjection(targetId);
  }

  /**
   * Run `fn` on the given tab serially. Concurrent calls for the same targetId
   * are queued; calls for different tabs run in parallel.
   *
   * The queue always advances even if a previous item errored, so a single
   * failing command never blocks the tab permanently.
   */
  runOnTab<T>(targetId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tabQueues.get(targetId) ?? Promise.resolve();
    const turn = prev.then(() => {}, () => {});
    // A command that times out while still waiting for its turn leaves the
    // queue at once and never runs; commands behind it still wait for `prev`.
    const owner = cdpCallContext.getStore();
    const result = owner === undefined
      ? turn.then(fn)
      : new Promise<void>((admit, cancel) => {
        const off = onOwnerCancel(owner, () => cancel(new CommandCancelledError()));
        void turn.then(() => {
          off();
          if (isOwnerCancelled(owner)) cancel(new CommandCancelledError());
          else admit();
        });
      }).then(fn);
    const tail = Promise.all([turn, result.catch(() => {})]).then(() => {});
    this.tabQueues.set(targetId, tail);
    tail.then(() => {
      if (this.tabQueues.get(targetId) === tail) {
        this.tabQueues.delete(targetId);
      }
    });
    return result;
  }

  // ---------------------------------------------------------------------------
  // Attach / detach
  // ---------------------------------------------------------------------------

  /**
   * Attach a browser at `addr`. Returns false if it was already attached.
   * `persist: false` keeps it out of the list re-attached on the next start.
   */
  async attach(addr: CdpAddress, options: { persist?: boolean } = {}): Promise<{ id: string; already: boolean }> {
    const id = browserIdFor(addr.host, addr.port);
    const existing = this.find(id);
    if (existing && (existing !== this.main || this.main.connected)) return { id, already: true };
    // A restore retry and an explicit attach can race for the same browser: share one attempt.
    const inFlight = this.attaching.get(id);
    if (inFlight) return inFlight.result;

    const pending = { controller: new AbortController() } as Attaching;
    pending.result = this.connectExtra(id, addr, pending, options.persist !== false).finally(() => {
      if (this.attaching.get(id) === pending) this.attaching.delete(id);
    });
    this.attaching.set(id, pending);
    return pending.result;
  }

  private async connectExtra(id: string, addr: CdpAddress, pending: Attaching, persist: boolean): Promise<AttachmentResult> {
    const { signal } = pending.controller;
    const ep = await inspectCdp(addr.host, addr.port);
    if (!ep) {
      const why = await explainCdpFailure(addr.host, addr.port);
      throw new HintedError("cdp_unreachable", why.error, why.hint, why.action);
    }
    if (signal.aborted) throw new Error(`Attach to ${id} was cancelled`);

    const conn = new CdpConnection(ep.host, ep.port, this.tabManager);
    this.adopt(conn);
    pending.conn = conn;
    this.extra.set(id, conn);
    try {
      await conn.connect();
      if (signal.aborted) throw new Error("cancelled by detach or shutdown");
    } catch (err) {
      if (this.extra.get(id) === conn) this.extra.delete(id);
      conn.disconnect();
      throw new Error(`Attach to ${id} was interrupted: ${err instanceof Error ? err.message : String(err)}`);
    }
    conn.onUnexpectedClose = () => void this.reconnect(id, conn);
    if (persist) {
      this.desired.set(id, { host: addr.host, port: addr.port });
      this.saveAttachments();
    }
    this.clearRetry(id);
    console.error(`[Daemon] Attached browser ${id} (${conn.tabManager.allTabs().filter((t) => t.browserId === id).length} tab(s))`);
    return { id, already: false };
  }

  /**
   * Detach an attached browser, or forget a saved one that is still offline.
   * Never closes the browser itself.
   */
  detach(ref: string): string {
    const conn = this.find(ref);
    if (conn === this.main) {
      throw new HintedError(
        "default_browser",
        `Browser ${conn.browserId} is the daemon's default browser and can't be detached`,
        "默认浏览器不能单独断开。要断开它，就停掉 daemon。",
        "ma-browser daemon stop",
      );
    }
    const id = conn?.browserId ?? this.offlineIdFor(ref);
    if (!id) throw new Error(`Browser not attached: ${ref}`);
    this.desired.delete(id);
    this.clearRetry(id);
    const pending = this.attaching.get(id);
    if (pending) {
      pending.controller.abort();
      this.attaching.delete(id);
    }
    this.saveAttachments();
    if (!conn) {
      console.error(`[Daemon] Forgot offline browser ${id}`);
      return id;
    }
    this.armStealthPopupGuardFor(conn, 0, false);
    this.virtualStealthStates.delete(id);
    this.browserProcessCache.delete(id);
    this.extra.delete(id);
    conn.disconnect();
    for (const tab of this.tabManager.allTabs()) {
      if (tab.browserId === id) this.tabManager.parkTab(tab.targetId);
    }
    console.error(`[Daemon] Detached browser ${id}`);
    return id;
  }

  // ---------------------------------------------------------------------------
  // Isolated instances (gray tier)
  // ---------------------------------------------------------------------------

  /**
   * Start a disposable browser (temp profile, random loopback port, headless
   * unless `headed`) and attach it. It is never saved for re-attachment: it
   * lives until `stopIsolated`, its own exit, or daemon shutdown.
   */
  async startIsolated(headed: boolean): Promise<{ id: string; instance: IsolatedBrowser }> {
    if (this.stopped) throw new Error("isolated_start: the daemon is shutting down");
    let instance: IsolatedBrowser;
    try {
      instance = await launchIsolatedBrowser({ headed });
    } catch (err) {
      throw new HintedError(
        "isolated_launch_failed",
        `isolated_start: ${err instanceof Error ? err.message : String(err)}`,
        headed && process.platform === "linux" && !process.env.WAYLAND_DISPLAY && !process.env.DISPLAY
          ? "图形会话还没起来，有头的一次性浏览器没有地方显示。登录桌面后重试，或去掉 `--headed`。"
          : "没能启动一次性浏览器：本机没找到 Chrome/Chromium，或者它没能打开调试端口（原因见 error）。装好 Chromium 或设置 MA_BROWSER_EXECUTABLE 后重试。",
        "ma-browser isolated start",
      );
    }
    const id = browserIdFor(instance.host, instance.port);
    this.isolated.set(id, instance);
    instance.child.once("exit", () => {
      // Closed by hand or crashed: clean up as if stopped.
      if (this.isolated.get(id) === instance) void this.stopIsolated(id).catch(() => {});
    });
    try {
      await this.attach({ host: instance.host, port: instance.port }, { persist: false });
    } catch (err) {
      await this.stopIsolated(id).catch(() => {});
      throw err;
    }
    console.error(`[Daemon] Started isolated browser ${id} (${headed ? "headed" : "headless"}, ${instance.dir})`);
    return { id, instance };
  }

  /** Stop an isolated instance: detach it, drop its tabs, end the process and delete its temp profile. */
  async stopIsolated(ref: string): Promise<string> {
    const id = this.isolated.has(ref) ? ref : [...this.isolated.keys()].find((k) => this.find(ref)?.browserId === k);
    const instance = id ? this.isolated.get(id) : undefined;
    if (!id || !instance) {
      const known = [...this.isolated.keys()];
      throw new HintedError(
        "not_isolated",
        `isolated_stop: ${ref} is not an isolated browser started by this daemon (running: ${known.join(", ") || "none"})`,
        "isolated stop 只关闭 isolated start 起的一次性浏览器，不会关闭其他浏览器。用 status 查看各浏览器的 ID。",
        "ma-browser status",
      );
    }
    this.isolated.delete(id);
    // Forget its tabs before detaching: detach would park them for a re-attach that never comes.
    for (const tab of this.tabManager.allTabs()) {
      if (tab.browserId === id) this.tabManager.removeTab(tab.targetId);
    }
    if (this.extra.has(id) || this.attaching.has(id)) this.detach(id);
    await stopIsolatedBrowser(instance);
    console.error(`[Daemon] Stopped isolated browser ${id}; removed ${instance.dir}`);
    return id;
  }

  /** Stop every isolated instance (daemon shutdown). */
  async stopAllIsolated(): Promise<void> {
    await Promise.all([...this.isolated.keys()].map((id) => this.stopIsolated(id).catch(() => {})));
  }

  /** Restore a stealth-hidden external browser before detaching so it never becomes a lost ghost window. */
  async detachAndRestore(ref: string): Promise<string> {
    const conn = this.find(ref);
    if (!conn) return this.detach(ref); // offline saved browser: nothing to restore
    if (conn === this.main) {
      throw new HintedError(
        "default_browser",
        `Browser ${conn.browserId} is the daemon's default browser and can't be detached`,
        "默认浏览器不能单独断开。要断开它，就停掉 daemon。",
        "ma-browser daemon stop",
      );
    }
    await this.restoreExternalConnectionIfHidden(conn);
    return this.detach(ref);
  }

  /** Restore any stealth-hidden external (non-managed) browser windows on daemon shutdown. */
  async restoreExternalHiddenWindows(): Promise<void> {
    if (this.platform !== "win32") return;
    const candidates = [this.main, ...this.extra.values()];
    await Promise.all(candidates.map(async (conn) => {
      if (!conn.connected) return;
      if (conn === this.main && (await this.isMainManaged())) return;
      await this.restoreExternalConnectionIfHidden(conn);
    }));
  }

  private async restoreExternalConnectionIfHidden(conn: CdpConnection): Promise<void> {
    if (this.platform !== "win32" || !conn.connected || !isLoopbackHost(conn.host)) return;
    if (await this.isConnectionManaged(conn)) return;
    const proc = await this.resolveExtraProcess(conn);
    if (!proc.pid || !isProcessAlive(proc.pid) || !isIsolatedUserDataDir(proc.userDataDir)) return;
    const trackedHidden = this.virtualStealthStates.get(conn.browserId) === true;
    const winHidden = trackedHidden
      ? true
      : await this.windowDriver.status(proc.pid).then((s) => s.windowCount > 0 && s.stealth).catch(() => false);
    if (winHidden) {
      this.armStealthPopupGuardFor(conn, 0, false);
      await this.windowDriver.show(proc.pid, false).catch(() => {});
      this.virtualStealthStates.set(conn.browserId, false);
    }
  }

  /** ID of a saved browser that is offline or still attaching, matched by ID, port or address. */
  private offlineIdFor(ref: string): string | undefined {
    const addr = parseCdpAddress(ref);
    const id = addr ? browserIdFor(addr.host, addr.port) : ref;
    return this.desired.has(id) || this.attaching.has(id) ? id : undefined;
  }

  /** Reconnect a dropped attached browser with capped backoff until it returns or is detached. */
  private async reconnect(id: string, conn: CdpConnection): Promise<void> {
    console.error(`[Daemon] Attached browser ${id} dropped; reconnecting in the background...`);
    for (let attempt = 0; this.extra.get(id) === conn && !conn.connected; attempt++) {
      await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * 2 ** Math.min(attempt, 4))));
      if (this.extra.get(id) !== conn) return;
      try {
        await conn.connect();
        this.browserProcessCache.delete(id);
        console.error(`[Daemon] Attached browser ${id} reconnected`);
        return;
      } catch {}
    }
  }

  info(): BrowserInfo[] {
    const primary = this.primary();
    const tabs = this.tabManager.allTabs();
    return this.all()
      .filter((c) => c !== this.main || c.connected || this.extra.size === 0)
      .map((c): BrowserInfo => ({
        id: c.browserId,
        host: c.host,
        port: c.port,
        connected: c.connected,
        default: c === primary,
        origin: c === this.main ? "auto" as const : this.isolated.has(c.browserId) ? "isolated" as const : "attached" as const,
        chromeVersion: c.chromeVersion ?? undefined,
        tabs: tabs.filter((t) => t.browserId === c.browserId).length,
        lastError: c.connected ? undefined : c.lastError ?? undefined,
      }))
      .concat(this.offlineRows());
  }

  // ---------------------------------------------------------------------------
  // Managed browser mode (Stealth zero-restart + Hot-swap fallback)
  // ---------------------------------------------------------------------------

  private isNativeHeadlessConnection(): boolean {
    return /\bHeadlessChrome\b/i.test(this.main.userAgent ?? "");
  }

  private async resolveManagedPid(): Promise<number | null> {
    const mPort = readManagedPort();
    if (!isLoopbackHost(this.main.host) || (mPort !== null && mPort !== this.main.port)) {
      this.cachedManagedPid = null;
      this.cachedManagedPort = null;
      return null;
    }

    // A PID file identifies the managed process, not whichever browser `main`
    // happens to drive. Only trust it when the recorded endpoint matches.
    const filePid = mPort === this.main.port ? readManagedPid() : null;
    if (filePid && isProcessAlive(filePid)) {
      this.cachedManagedPid = filePid;
      this.cachedManagedPort = this.main.port;
      return filePid;
    }
    if (this.cachedManagedPort === this.main.port && this.cachedManagedPid && isProcessAlive(this.cachedManagedPid)) {
      return this.cachedManagedPid;
    }
    this.cachedManagedPid = null;
    this.cachedManagedPort = null;
    if (this.platform === "win32" && this.windowDriver.findManagedPid && this.main.connected) {
      const profileDir = path.join(currentManagedBrowserDir(), "profile");
      const found = await this.windowDriver.findManagedPid(this.main.port, profileDir).catch(() => null);
      if (found && isProcessAlive(found)) {
        this.cachedManagedPid = found;
        this.cachedManagedPort = this.main.port;
        return found;
      }
    }
    return null;
  }

  /** Whether the default browser runs on ma-browser's own profile, by its process. */
  private mainProfile: { debuggerUrl: string | null; own: Promise<boolean>; until: number } | null = null;

  /**
   * Whether the default browser is ma-browser's own: the one it launched, or one
   * that restarted itself (a new debugger URL) on ma-browser's own profile. The
   * recorded port proves nothing: another browser may hold it by now.
   */
  private async isMainManaged(): Promise<boolean> {
    if (this.forceManaged) return true;
    const { host, port, debuggerUrl } = this.main;
    if (!isLoopbackHost(host)) return false;
    if (isManagedDebugger(host, port, debuggerUrl)) return true;
    let known = this.mainProfile;
    if (!known || known.debuggerUrl !== debuggerUrl || Date.now() > known.until) {
      const ownProfile = path.join(currentManagedBrowserDir(), "profile");
      const own = processHints(true).then((hints) => {
        const profile = hints.find((h) => h.port === port)?.userDataDir;
        return !!profile && sameUserDataDir(profile, ownProfile);
      });
      // Asked on every status poll and slow on Windows, so remembered; a "no" can
      // also mean that the process list was not readable, so not for good.
      const check = { debuggerUrl, own, until: Infinity };
      void own.then((yes) => { if (!yes) check.until = Date.now() + 60_000; });
      known = this.mainProfile = check;
    }
    return known.own;
  }

  /** info() plus whether each connected browser is ma-browser's own. */
  async infoWithManaged(): Promise<BrowserInfo[]> {
    const rows = this.info();
    await Promise.all(this.all().map(async (conn) => {
      const row = rows.find((r) => r.id === conn.browserId);
      if (row && conn.connected) row.managed = await this.isConnectionManaged(conn);
    }));
    return rows;
  }

  private isNativeHeadless(conn: CdpConnection): boolean {
    return /\bHeadlessChrome\b/i.test(conn.userAgent ?? "");
  }

  private async isConnectionManaged(conn: CdpConnection): Promise<boolean> {
    if (conn === this.main) return this.isMainManaged();
    return isLoopbackHost(conn.host) && isManagedDebugger(conn.host, conn.port, conn.debuggerUrl);
  }

  private async resolveExtraProcess(conn: CdpConnection): Promise<{ pid: number | null; userDataDir?: string }> {
    if (!conn.connected || !isLoopbackHost(conn.host) || this.platform !== "win32") {
      return { pid: null };
    }
    const cached = this.browserProcessCache.get(conn.browserId);
    if (cached && cached.debuggerUrl === conn.debuggerUrl && cached.pid && isProcessAlive(cached.pid)) {
      return { pid: cached.pid, userDataDir: cached.userDataDir };
    }
    if (!this.windowDriver.findBrowserProcess) {
      return { pid: null };
    }
    const match = await this.windowDriver.findBrowserProcess(conn.port).catch(() => null);
    const result = match && isProcessAlive(match.pid)
      ? { pid: match.pid, userDataDir: match.userDataDir }
      : { pid: null };
    this.browserProcessCache.set(conn.browserId, {
      debuggerUrl: conn.debuggerUrl,
      pid: result.pid,
      userDataDir: result.userDataDir,
    });
    return result;
  }

  private buildBrowserLabel(managed: boolean, userDataDir?: string, origin?: "auto" | "attached"): string {
    if (managed) return "受管";
    if (userDataDir) {
      const base = path.basename(userDataDir.replace(/(?:\\|\/)+$/, ""));
      if (base) return base;
    }
    return origin === "auto" ? "外部默认" : "用户";
  }

  private armStealthPopupGuard(enabled: boolean): void {
    if (this.stealthSweepTimer) {
      clearTimeout(this.stealthSweepTimer);
      this.stealthSweepTimer = null;
    }
    if (!enabled || this.platform !== "win32") {
      this.main.onPageTargetCreated = null;
      return;
    }
    this.main.onPageTargetCreated = () => {
      if (this.stealthSweepTimer) return;
      this.stealthSweepTimer = setTimeout(() => {
        this.stealthSweepTimer = null;
        void this.resolveManagedPid().then((pid) => {
          if (pid) void this.windowDriver.hide(pid).catch(() => {});
        });
      }, 80);
      this.stealthSweepTimer.unref?.();
    };
  }

  private armStealthPopupGuardFor(conn: CdpConnection, pid: number, enabled: boolean): void {
    if (conn === this.main) {
      this.armStealthPopupGuard(enabled);
      return;
    }
    const existing = this.stealthSweepTimers.get(conn.browserId);
    if (existing) {
      clearTimeout(existing);
      this.stealthSweepTimers.delete(conn.browserId);
    }
    if (!enabled || this.platform !== "win32" || !pid) {
      conn.onPageTargetCreated = null;
      return;
    }
    conn.onPageTargetCreated = () => {
      if (this.stealthSweepTimers.has(conn.browserId)) return;
      const timer = setTimeout(() => {
        this.stealthSweepTimers.delete(conn.browserId);
        void this.resolveExtraProcess(conn).then((proc) => {
          if (proc.pid && isProcessAlive(proc.pid)) {
            void this.windowDriver.hide(proc.pid).catch(() => {});
          }
        });
      }, 80);
      timer.unref?.();
      this.stealthSweepTimers.set(conn.browserId, timer);
    };
  }

  /**
   * Ensure the managed browser's OS window matches the configured initial mode
   * immediately after connecting (or reconnecting).
   */
  async syncInitialWindowMode(): Promise<void> {
    if (this.platform !== "win32" || !this.main.connected || this.isNativeHeadlessConnection()) {
      this.armStealthPopupGuard(false);
      return;
    }
    if (!(await this.isMainManaged())) return;
    const desired = resolveInitialBrowserMode();
    if (desired.mode === "headless" && !desired.nativeHeadless) {
      this.virtualStealthState = true;
      this.virtualStealthStates.set(this.main.browserId, true);
      this.armStealthPopupGuard(true);
      const pid = await this.resolveManagedPid();
      if (pid) {
        await this.windowDriver.hide(pid).catch(() => {});
      }
    } else {
      this.virtualStealthState = false;
      this.virtualStealthStates.set(this.main.browserId, false);
      this.armStealthPopupGuard(false);
    }
  }

  /** Query the current display mode of the managed browser. */
  async getModeStatus(): Promise<BrowserModeInfo> {
    if (this.main.connected && !(await this.isMainManaged())) {
      const trayRunning = this.platform === "win32"
        ? await this.windowDriver.status(0).then((st) => st.trayRunning).catch(() => false)
        : false;
      return { mode: null, backend: null, connected: true, trayRunning };
    }
    if (this.platform === "win32") {
      if (!this.main.connected) {
        const st = await this.windowDriver.status(0).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
        return { mode: null, backend: null, connected: false, trayRunning: st.trayRunning };
      }
      if (this.isNativeHeadlessConnection()) {
        const st = await this.windowDriver.status(0).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
        return { mode: "headless", backend: "native", connected: true, trayRunning: st.trayRunning };
      }
      const pid = await this.resolveManagedPid();
      const st = await this.windowDriver.status(pid).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
      const isStealth = st.windowCount > 0
        ? st.stealth
        : (this.virtualStealthState ?? readPersistedBrowserMode() === "headless");
      return {
        mode: isStealth ? "headless" : "headed",
        backend: "stealth",
        connected: true,
        trayRunning: st.trayRunning,
      };
    }

    if (!this.main.connected) {
      return { mode: null, backend: null, connected: false, trayRunning: false };
    }
    return {
      mode: this.isNativeHeadlessConnection() ? "headless" : "headed",
      backend: "native",
      connected: true,
      trayRunning: false,
    };
  }

  private async inspectAllBrowserModes(knownTrayRunning?: boolean): Promise<{
    modes: BrowserWindowModeInfo[];
    conns: Map<string, CdpConnection>;
    pids: Map<string, number>;
    trayRunning: boolean;
  }> {
    const primary = this.primary();
    const tabs = this.tabManager.allTabs();
    const list = this.all().filter((c) => c !== this.main || c.connected || this.extra.size === 0);
    const conns = new Map<string, CdpConnection>();
    const pids = new Map<string, number>();

    let trayRunning = knownTrayRunning ?? false;
    if (knownTrayRunning === undefined && this.platform === "win32") {
      trayRunning = await this.windowDriver.status(0).then((s) => s.trayRunning).catch(() => false);
    }

    const meta = await Promise.all(list.map(async (conn) => {
      conns.set(conn.browserId, conn);
      const managed = conn.connected ? await this.isConnectionManaged(conn) : false;
      let pid: number | null = null;
      let userDataDir: string | undefined;
      if (conn.connected && this.platform === "win32" && isLoopbackHost(conn.host) && !this.isNativeHeadless(conn)) {
        if (conn === this.main && managed) {
          pid = await this.resolveManagedPid();
        } else {
          const proc = await this.resolveExtraProcess(conn);
          pid = proc.pid;
          userDataDir = proc.userDataDir;
        }
      }
      return { conn, managed, pid, userDataDir };
    }));

    const pidCounts = new Map<number, number>();
    for (const item of meta) {
      if (item.pid && isProcessAlive(item.pid)) {
        pidCounts.set(item.pid, (pidCounts.get(item.pid) ?? 0) + 1);
      }
    }

    const modes = await Promise.all(meta.map(async ({ conn, managed, pid, userDataDir }): Promise<BrowserWindowModeInfo> => {
      const origin: "auto" | "attached" = conn === this.main ? "auto" : "attached";
      const tabCount = tabs.filter((t) => t.browserId === conn.browserId).length;
      const base = {
        id: conn.browserId,
        host: conn.host,
        port: conn.port,
        managed,
        label: this.buildBrowserLabel(managed, userDataDir, origin),
        tabs: tabCount,
        connected: conn.connected,
        default: conn === primary,
        origin,
        ...(userDataDir ? { userDataDir } : {}),
        ...(pid ? { pid } : {}),
      };

      if (!conn.connected) {
        return { ...base, mode: null, backend: null, canStealth: false, canToggle: false, readonlyReason: "重连中" };
      }
      if (!isLoopbackHost(conn.host)) {
        const native = this.isNativeHeadless(conn);
        return {
          ...base,
          mode: native ? "headless" : "headed",
          backend: native ? "native" : null,
          canStealth: false,
          canToggle: false,
          readonlyReason: "远程浏览器不支持窗口隐身",
        };
      }
      if (this.isNativeHeadless(conn)) {
        const canToggle = conn === this.main && managed;
        return {
          ...base,
          mode: "headless",
          backend: "native",
          canStealth: false,
          canToggle,
          ...(canToggle ? {} : { readonlyReason: "原生无头实例不支持窗口显隐" }),
        };
      }
      if (this.platform !== "win32") {
        const canToggle = conn === this.main && managed;
        return {
          ...base,
          mode: "headed",
          backend: "native",
          canStealth: false,
          canToggle,
          ...(canToggle ? {} : { readonlyReason: "非 Windows 平台不支持接管窗口隐身" }),
        };
      }

      if (conn === this.main && managed) {
        const st = await this.windowDriver.status(pid).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
        trayRunning = trayRunning || st.trayRunning;
        const isStealth = st.windowCount > 0
          ? st.stealth
          : (this.virtualStealthState ?? readPersistedBrowserMode() === "headless");
        if (pid) pids.set(conn.browserId, pid);
        return {
          ...base,
          mode: isStealth ? "headless" : "headed",
          backend: "stealth",
          canStealth: true,
          canToggle: true,
        };
      }

      if (!pid || !isProcessAlive(pid)) {
        return {
          ...base,
          mode: "headed",
          backend: null,
          canStealth: false,
          canToggle: false,
          readonlyReason: "未定位到独立本机浏览器进程，仅支持查看",
        };
      }
      if (!isIsolatedUserDataDir(userDataDir)) {
        return {
          ...base,
          mode: "headed",
          backend: null,
          canStealth: false,
          canToggle: false,
          readonlyReason: "与日常浏览器共用配置目录，仅支持查看，禁止隐藏以免误藏主窗口",
        };
      }
      if ((pidCounts.get(pid) ?? 0) > 1) {
        return {
          ...base,
          mode: "headed",
          backend: null,
          canStealth: false,
          canToggle: false,
          readonlyReason: "与其他窗口共用浏览器进程，仅支持查看",
        };
      }

      const st = await this.windowDriver.status(pid).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
      trayRunning = trayRunning || st.trayRunning;
      const isStealth = st.windowCount > 0
        ? st.stealth
        : (this.virtualStealthStates.get(conn.browserId) ?? false);
      this.virtualStealthStates.set(conn.browserId, isStealth);
      pids.set(conn.browserId, pid);
      return {
        ...base,
        mode: isStealth ? "headless" : "headed",
        backend: "stealth",
        canStealth: true,
        canToggle: true,
      };
    }));

    // Offline saved browsers, so the tray menu shows them too (#65).
    for (const row of this.offlineRows()) {
      const when = row.nextRetryAt ? `，${new Date(row.nextRetryAt).toLocaleTimeString("zh-CN", { hour12: false })} 重试` : "";
      modes.push({
        id: row.id, host: row.host, port: row.port, managed: false, label: "离线", tabs: 0, connected: false, default: false, origin: "attached",
        mode: null, backend: null, canStealth: false, canToggle: false, readonlyReason: `离线${when}`, offline: true,
        ...(row.nextRetryAt ? { nextRetryAt: row.nextRetryAt } : {}),
      });
    }
    return { modes, conns, pids, trayRunning };
  }

  private async applyStealthToConnection(
    conn: CdpConnection,
    pid: number | null,
    managed: boolean,
    currentMode: "headed" | "headless" | null,
    action: BrowserDisplayMode,
    focus: boolean,
    knownTrayRunning: boolean,
  ): Promise<BrowserModeInfo> {
    if (currentMode === action) {
      let windowFocused: boolean | undefined;
      let trayRunning = knownTrayRunning;
      if (action === "headed" && focus && pid) {
        const pages = (await conn.getTargets().catch(() => [])).filter((t) => t.type === "page");
        if (pages.length === 0) {
          const created = await conn.browserCommand<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
          await conn.attachAndEnable(created.targetId);
        }
        const res = await this.windowDriver.show(pid, true);
        trayRunning = res.trayRunning;
        windowFocused = Boolean(res.focused);
      }
      if (conn === this.main && managed) {
        writePersistedBrowserMode(action);
      }
      return {
        mode: action,
        backend: "stealth",
        connected: true,
        trayRunning,
        changed: false,
        restarted: false,
        ...(windowFocused !== undefined ? { windowFocused } : {}),
      };
    }

    if (action === "headless") {
      this.armStealthPopupGuardFor(conn, pid ?? 0, true);
      let trayRunning = knownTrayRunning;
      if (pid) {
        const res = await this.windowDriver.hide(pid);
        trayRunning = res.trayRunning;
      }
      this.virtualStealthStates.set(conn.browserId, true);
      if (conn === this.main && managed) {
        this.virtualStealthState = true;
        writePersistedBrowserMode("headless");
      }
      return {
        mode: "headless",
        backend: "stealth",
        connected: true,
        trayRunning,
        changed: true,
        restarted: false,
      };
    }

    // stealth headless -> headed
    this.armStealthPopupGuardFor(conn, pid ?? 0, false);
    const pages = (await conn.getTargets().catch(() => [])).filter((t) => t.type === "page");
    if (pages.length === 0) {
      const created = await conn.browserCommand<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
      await conn.attachAndEnable(created.targetId);
    }
    let trayRunning = knownTrayRunning;
    let windowFocused: boolean | undefined;
    if (pid) {
      const res = await this.windowDriver.show(pid, focus);
      trayRunning = res.trayRunning;
      if (focus) windowFocused = Boolean(res.focused);
    }
    this.virtualStealthStates.set(conn.browserId, false);
    if (conn === this.main && managed) {
      this.virtualStealthState = false;
      writePersistedBrowserMode("headed");
    }
    return {
      mode: "headed",
      backend: "stealth",
      connected: true,
      trayRunning,
      changed: true,
      restarted: false,
      ...(windowFocused !== undefined ? { windowFocused } : {}),
    };
  }

  private async switchManagedMain(
    action: BrowserDisplayMode | "restart",
    wantNative: boolean,
    focus: boolean,
    sessions?: SessionManager,
  ): Promise<BrowserModeInfo> {
    const current = await this.getModeStatus();
    if (!current.connected || current.mode === null) {
      throw new HintedError("mode_busy", "Mode switch cancelled: the managed browser connection changed", "受管浏览器的连接刚刚变了，等几秒再切换。", "ma-browser mode status");
    }
    // Restart in the mode it is in, through the same snapshot-first path as a switch.
    if (action === "restart") return this.hotSwapMainBrowser(current.mode, current.backend === "native" && current.mode === "headless", focus, sessions);
    const canStealth = this.platform === "win32" && current.backend === "stealth" && !(wantNative || this.platform !== "win32");
    if (canStealth) {
      const pid = await this.resolveManagedPid();
      return this.applyStealthToConnection(this.main, pid, true, current.mode, action, focus, current.trayRunning);
    }

    const targetBackend = (wantNative || this.platform !== "win32") && action === "headless"
      ? "native"
      : (this.platform === "win32" ? "stealth" : "native");
    if (current.mode === action && current.backend === targetBackend) {
      return {
        mode: action,
        backend: current.backend,
        connected: true,
        trayRunning: current.trayRunning,
        changed: false,
        restarted: false,
      };
    }
    return this.hotSwapMainBrowser(
      action,
      targetBackend === "native" && action === "headless",
      focus,
      sessions,
    );
  }

  /**
   * Handle `browser_mode` (`status` | `headed` | `headless`), targeting either
   * the managed `main` browser (default), a specific browser ID (`request.browser`),
   * or `"all"` controllable local browsers.
   */
  async handleBrowserMode(request: Request, sessions?: SessionManager): Promise<Response> {
    const action = request.modeAction ?? "status";
    const targetRef = request.browser?.trim();

    if (action === "status") {
      const mainStatus = await this.getModeStatus();
      const { modes } = await this.inspectAllBrowserModes(mainStatus.trayRunning);
      if (targetRef && targetRef !== "all") {
        const resolved = this.find(targetRef)?.browserId ?? targetRef;
        const entry = modes.find((m) => m.id === resolved);
        const browserMode: BrowserModeInfo = entry
          ? {
              mode: entry.mode,
              backend: entry.backend,
              connected: entry.connected,
              trayRunning: mainStatus.trayRunning,
            }
          : { mode: null, backend: null, connected: false, trayRunning: mainStatus.trayRunning };
        return ok(request.id, { browserMode, browserModes: modes });
      }
      return ok(request.id, { browserMode: mainStatus, browserModes: modes });
    }

    if (action !== "headed" && action !== "headless" && action !== "restart") {
      return errorResponse(request.id, "bad_request", `Invalid browser mode: ${String(action)}`, "浏览器模式只能是 headed 或 headless（或 restart 重启）。", "ma-browser mode status");
    }
    if (this.modeSwitchInFlight) {
      return errorResponse(request.id, "mode_busy", "Another browser mode switch is in progress", "已有一次模式切换在执行，等它结束后再试。", "ma-browser mode status");
    }
    if (!targetRef && !this.main.connected) {
      return errorResponse(request.id, "cdp_disconnected", "The managed browser is not connected yet", "受管浏览器还没连上，等几秒再切换。", "ma-browser mode status");
    }

    this.modeSwitchInFlight = true;
    try {
      if (!targetRef) {
        if (!(await this.isMainManaged())) {
          return errorResponse(request.id, "unsupported", "The default browser is not the ma-browser managed browser; only it switches between headed and headless", "当前默认浏览器不是 ma-browser 受管浏览器，不能切换有头/无头模式。", "ma-browser mode status");
        }
        const browserMode = await this.switchManagedMain(
          action,
          Boolean(request.nativeHeadless),
          Boolean(request.focus),
          sessions,
        );
        const { modes } = await this.inspectAllBrowserModes(browserMode.trayRunning);
        return ok(request.id, { browserMode, browserModes: modes });
      }

      if (action === "restart") {
        return errorResponse(request.id, "unsupported", "Only the managed browser restarts", "mode restart 只重启 ma-browser 受管浏览器，不带 --browser。", "ma-browser mode restart");
      }

      if (targetRef === "all") {
        const { modes, conns, pids, trayRunning: initTray } = await this.inspectAllBrowserModes();
        const controllable = modes.filter((m) => m.connected && m.canToggle);
        if (controllable.length === 0) {
          return errorResponse(request.id, "unsupported", "No connected browser can show or hide its windows", "当前没有能切换窗口显隐的已连接浏览器。", "ma-browser mode status");
        }
        const focusTarget = controllable.find((m) => m.default)?.id ?? controllable[controllable.length - 1].id;
        let changed = false;
        let restarted = false;
        let trayRunning = initTray;
        let windowFocused: boolean | undefined;
        let anySucceeded = false;
        const failures: string[] = [];

        for (const entry of controllable) {
          const shouldFocus = Boolean(request.focus) && action === "headed" && entry.id === focusTarget;
          try {
            let res: BrowserModeInfo;
            if (entry.id === this.main.browserId && entry.managed) {
              res = await this.switchManagedMain(action, Boolean(request.nativeHeadless), shouldFocus, sessions);
            } else {
              const conn = conns.get(entry.id);
              const pid = pids.get(entry.id) ?? null;
              if (!conn || !pid) throw new Error(`No process found for browser ${entry.id}`);
              res = await this.applyStealthToConnection(conn, pid, entry.managed, entry.mode, action, shouldFocus, trayRunning);
            }
            anySucceeded = true;
            changed = changed || Boolean(res.changed);
            restarted = restarted || Boolean(res.restarted);
            trayRunning = trayRunning || res.trayRunning;
            if (res.windowFocused !== undefined) {
              windowFocused = Boolean(windowFocused) || res.windowFocused;
            }
          } catch (err) {
            failures.push(`${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (!anySucceeded) {
          return errorResponse(request.id, "mode_failed", `Mode switch failed for every browser: ${failures.join("; ") || "unknown reason"}`, "所有浏览器的模式切换都失败了，原因见 error。", "ma-browser mode status");
        }
        const { modes: updatedModes } = await this.inspectAllBrowserModes(trayRunning);
        if (failures.length > 0) {
          return errorResponse(request.id, "mode_failed", `Mode switch failed for some browsers: ${failures.join("; ")}`, "部分浏览器的模式切换失败了，原因见 error；其余已经切换。", "ma-browser mode status");
        }
        const browserMode: BrowserModeInfo = {
          mode: action,
          backend: "stealth",
          connected: true,
          trayRunning,
          changed,
          restarted,
          ...(windowFocused !== undefined ? { windowFocused } : {}),
        };
        return ok(request.id, { browserMode, browserModes: updatedModes });
      }

      // Specific browser target
      const conn = this.find(targetRef);
      if (!conn) {
        return errorResponse(request.id, "browser_not_attached", `Browser not attached: ${targetRef}`, "没有这个浏览器，先列出已接入的浏览器，用列表里的 ID。", "ma-browser cdp list");
      }
      if (!conn.connected) {
        return errorResponse(request.id, "cdp_disconnected", `Browser ${conn.browserId} is not connected`, "这个浏览器还没连上，等几秒再切换。", "ma-browser mode status");
      }
      const managed = await this.isConnectionManaged(conn);
      if (conn === this.main && managed) {
        const browserMode = await this.switchManagedMain(
          action,
          Boolean(request.nativeHeadless),
          Boolean(request.focus),
          sessions,
        );
        const { modes } = await this.inspectAllBrowserModes(browserMode.trayRunning);
        return ok(request.id, { browserMode, browserModes: modes });
      }

      const { modes, pids, trayRunning } = await this.inspectAllBrowserModes();
      const entry = modes.find((m) => m.id === conn.browserId);
      if (!entry || !entry.canStealth) {
        return errorResponse(request.id, "unsupported", `Browser ${conn.browserId} cannot show or hide its windows`, entry?.readonlyReason ? `这个浏览器不能切换窗口显隐：${entry.readonlyReason}。` : "这个浏览器不能切换窗口显隐。", "ma-browser mode status");
      }
      const pid = pids.get(conn.browserId) ?? null;
      const browserMode = await this.applyStealthToConnection(
        conn,
        pid,
        managed,
        entry.mode,
        action,
        Boolean(request.focus),
        trayRunning,
      );
      const { modes: updatedModes } = await this.inspectAllBrowserModes(browserMode.trayRunning);
      return ok(request.id, { browserMode, browserModes: updatedModes });
    } catch (err) {
      return fail(request.id, err);
    } finally {
      this.modeSwitchInFlight = false;
    }
  }

  /**
   * The one place the managed browser is closed: `scripts/check-repo.sh` allows `Browser.close`
   * nowhere else, and every restart (mode restart, headed, headless, --native, --browser all or the
   * main browser's ID, the tray's and the worker's toggles, which call them) goes through
   * hotSwapMainBrowser to here. In order: save a tab snapshot and wait for the file, read the file
   * back, check it (a snapshot tab restore accepts, taken after this call began, of this browser,
   * every group a tab names present), read the browser again and check the file shows the same
   * windows and tabs (URL, title, pinned, active, group), run `prepare`, then send Browser.close.
   * A failed check throws a snapshot_failed HintedError and the browser is not closed; a page that
   * changed between the two readings (a title that counts messages) gets two more tries.
   */
  private async closeManagedBrowser(prepare: (saved: TabSnapshot) => Promise<void>): Promise<{ snapshot: TabSnapshot; file: string }> {
    const since = Date.now();
    // A tab restore would not open again (javascript:, data:, blob:, view-source:, ...) would be lost:
    // refuse before anything is saved or closed, naming each such tab so the user can close it.
    const shown = await this.tabGroups.snapshot(this.main).catch((err) => {
      if (err instanceof CommandCancelledError) throw err;
      return null; // unreadable: saveTabSnapshot below reports it
    });
    const lost = (shown?.windows ?? []).flatMap((w) => w.tabs).filter((t) => !restorableUrl(t.url));
    if (lost.length) {
      const list = lost.map((t) => {
        const id = (t.targetId && this.tabManager.getShortId(t.targetId)) ?? t.targetId ?? "?";
        // A chrome: page is named by its URL: the scheme alone does not say why it is refused.
        const scheme = t.url.startsWith("chrome:") ? t.url.slice(0, 80) : /^[a-z][a-z0-9+.-]*:/i.exec(t.url)?.[0] ?? t.url.slice(0, 20);
        return `tab ${id} ${JSON.stringify(t.title)} (${scheme})`;
      });
      throw new HintedError(
        "unrestorable_tabs",
        `${lost.length} tab(s) could not be opened again after the restart: ${list.join("; ")}; the browser was not closed`,
        `这些标签重启后打不开（只能恢复 about:blank、${RESTORABLE_SCHEMES.filter((x) => x !== "chrome:").join("、")}，以及 chrome://<页面>/，页面只限 ${RESTORABLE_CHROME_PAGES.join("、")}），所以没有重启，浏览器保持原样：${list.join("；")}。请先关掉这些标签，再重启。`,
        "ma-browser tab list",
      );
    }
    let problems: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { file } = await this.saveTabSnapshot("before-restart");
      let saved: TabSnapshot;
      try {
        saved = loadTabSnapshot(file);
      } catch (err) {
        problems = [err instanceof Error ? err.message : String(err)];
        break;
      }
      problems = [];
      if (Date.parse(saved.takenAt) < since) problems.push(`it was taken at ${saved.takenAt}, before this close began`);
      if (saved.browser !== this.main.browserId) problems.push(`it is of browser ${saved.browser}, not ${this.main.browserId}`);
      if (problems.length) break;
      let live: Pick<TabSnapshot, "windows" | "groups">;
      try {
        live = await this.tabGroups.snapshot(this.main);
      } catch (err) {
        if (err instanceof CommandCancelledError) throw err;
        problems = [`the browser could not be read again: ${err instanceof Error ? err.message : String(err)}`];
        break;
      }
      problems = differencesFromBrowser(saved, live);
      if (!problems.length) {
        await prepare(saved);
        this.managedCloses++;
        console.error(`[Daemon] Closing the managed browser ${this.main.browserId} (close ${this.managedCloses} of this daemon) after its snapshot ${file} was read back and matched the browser`);
        noteManagedBrowserCloseRequested();
        await this.main.browserCommand("Browser.close").catch(() => {});
        return { snapshot: saved, file };
      }
      // The file does not show the browser: it must not be taken for a snapshot of it.
      try { unlinkSync(file); } catch {}
      if (attempt < 3) await new Promise((r) => setTimeout(r, 300));
    }
    throw new HintedError(
      "snapshot_failed",
      `The snapshot taken before the close does not hold: ${problems.join("; ")}; the browser was not closed`,
      "重启前拍的标签快照没通过核对（和浏览器里实际的标签对不上，或文件不完整），浏览器没有关，保持原样。",
      "ma-browser tab snapshot",
    );
  }

  /**
   * Restart ONLY the managed browser under the live daemon. The only path
   * that closes it: a complete tab snapshot is saved first, and without one
   * the browser is not touched (scripts/e2e-b8-restart-behavior.mjs tests every mode switch for
   * it). After the restart Chrome restores its own session; a second snapshot is compared with the
   * first, and only when they differ are the tabs reopened from the snapshot (windows, order,
   * groups, pinned tabs, tabs in no group). Short IDs and session cursors move to the new targets.
   */
  private async hotSwapMainBrowser(
    targetMode: BrowserDisplayMode,
    useNativeHeadless: boolean,
    focus: boolean,
    sessions?: SessionManager,
  ): Promise<BrowserModeInfo> {
    let releaseBarrier!: () => void;
    this.swapBarrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const savedOnUnexpectedClose = this.main.onUnexpectedClose;
    this.main.onUnexpectedClose = null;

    try {
      // 1. Admission is closed by swapBarrier. Drain complete commands first:
      // a wait, tab queue or scheduler-admitted dispatch may have no CDP calls.
      // On timeout, leave the browser running instead of invalidating live work.
      const drainDeadline = Date.now() + 3_000;
      await this.drainCommands(Math.max(0, drainDeadline - Date.now()));
      while (this.main.pendingStats().count > 0 && Date.now() < drainDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this.main.pendingStats().count > 0) {
        throw new HintedError("mode_busy", "Mode switch cancelled: browser requests were still pending", "仍有浏览器请求在执行，已取消模式切换。等它们结束后再切换。", "ma-browser mode status");
      }

      // 2. Snapshot, checked, then Browser.close: when any step fails this throws and
      //    nothing below runs, so the browser keeps running as it is.
      let oldIds: Array<Array<string | undefined>> = [];
      const viewports = new Map<string, TabViewport>();
      let oldPid: number | null = null;
      const previousPort = this.main.port;
      const before = await this.closeManagedBrowser(async (saved) => {
        oldIds = saved.windows.map((w) => w.tabs.map((t) => t.targetId));
        for (const id of oldIds.flat()) {
          const viewport = id ? this.viewports.get(id) : undefined;
          if (id && viewport) viewports.set(id, viewport);
        }
        oldPid = await this.resolveManagedPid();
        // 3. Persist target mode; keep the TabState entries across the close.
        writePersistedBrowserMode(targetMode);
        this.armStealthPopupGuard(false);
        this.main.preservingTabsForSwap = true;
      });
      this.main.disconnect();
      this.cachedManagedPid = null;
      this.cachedManagedPort = null;

      const endedPid: number | null = oldPid;
      if (endedPid && isProcessAlive(endedPid)) {
        const exitDeadline = Date.now() + 5_000;
        while (isProcessAlive(endedPid) && Date.now() < exitDeadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      // 4. Launch replacement managed browser and connect `main`.
      const launched = await this.launcher(previousPort, {
        mode: targetMode,
        nativeHeadless: useNativeHeadless,
        restoreSession: true,
        bypassGrace: true,
      });
      if (!launched) {
        const problem = managedLaunchProblem();
        const why = problem && launchProblemError(problem);
        throw new HintedError(
          "mode_failed",
          `Could not launch the managed browser after the mode switch${why ? `: ${why.message}` : ""}`,
          why?.hint ?? "模式切换后没能重新启动受管浏览器。查看 daemon 日志，或重启 daemon。",
          "ma-browser daemon shutdown && ma-browser tab list",
        );
      }

      this.main.repoint(launched.host, launched.port);
      await this.main.connect();

      // 5. Chrome restores its own session (each tab with its back and forward history, each
      //    window with its state); wait for it to settle, then compare what it shows with the
      //    snapshot. When they match, that is the restart: nothing is reopened. Only when they
      //    differ are the tabs reopened from the snapshot, which loses both, and the report says so.
      let count = -1;
      for (let stable = 0, i = 0; stable < 4 && i < 40; i++) {
        const now = (await this.main.getTargets().catch(() => [])).filter((t) => t.type === "page").length;
        stable = now === count ? stable + 1 : 0;
        count = now;
        await new Promise((r) => setTimeout(r, 250));
      }
      const failedRestore = (err: unknown): never => {
        if (err instanceof CommandCancelledError) throw err;
        throw new HintedError(
          "restore_failed",
          `The browser restarted but was not put back as the snapshot shows: ${err instanceof Error ? err.message : String(err)}`,
          `浏览器已经重启，但没能按重启前的快照复原。快照在 ${before.file}，可以再按它复原一次。`,
          `ma-browser tab restore ${shellArg(before.file)}`,
        );
      };
      const native = await this.saveTabSnapshot("after-restart").catch(failedRestore);
      const nativeReport = compareTabSnapshots(before.snapshot, native.snapshot);
      let targets: Array<Array<string | null>>;
      let snapshotAfter: string;
      let restartReport: TabSnapshotReport;
      if (nativeReport.identical) {
        targets = pairedTargets(before.snapshot, native.snapshot);
        snapshotAfter = native.file;
        const lost = windowStateChanges(before.snapshot, native.snapshot);
        restartReport = { ...nativeReport, restoredBy: "chrome", ...(lost.length ? { lost, confirm: "标签页由 Chrome 自己原样恢复，但有窗口的状态变了，请看一眼这些窗口。" } : {}) };
      } else {
        const restored = await this.restoreTabSnapshot(before.snapshot).catch(failedRestore);
        targets = restored.result.targets;
        snapshotAfter = restored.after;
        const reopened = restored.result.created;
        restartReport = {
          ...restored.report,
          restoredBy: "snapshot",
          chromeDifferences: nativeReport.differences,
          lost: [`按快照重开了 ${reopened} 个标签：它们的前进/后退历史没有了`, ...windowStateChanges(before.snapshot, restored.afterSnapshot)],
          confirm: "Chrome 自己的会话恢复没有把标签原样带回来（见 chromeDifferences），所以按重启前的快照重开了标签：前进/后退历史和窗口状态（如最大化）可能没了。请确认要紧的页面和窗口。",
        };
      }
      const reboundOldIds = new Set<string>();
      for (const [i, row] of oldIds.entries()) {
        for (const [j, oldId] of row.entries()) {
          const newId = targets[i]?.[j];
          if (!oldId || !newId) continue;
          const rebound = this.tabManager.rebindTab(oldId, newId);
          if (rebound) rebound.browserId = this.main.browserId;
          sessions?.remapTarget(oldId, newId);
          reboundOldIds.add(oldId);
          const viewport = viewports.get(oldId);
          if (viewport) {
            await this.setViewport(newId, viewport.settings, viewport.owner).catch((err) => {
              console.warn(`[Daemon] Could not restore the viewport of tab ${this.tabManager.getShortId(newId) ?? newId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
        }
      }
      // Drop any un-rebound stale entries from the previous browser instance, and
      // the tabs a fallback restore closed (their targetDestroyed was held back during the swap).
      for (const id of oldIds.flat()) if (id && !reboundOldIds.has(id)) this.tabManager.removeTab(id);
      const live = new Set((await this.main.getTargets().catch(() => [])).map((t) => t.id));
      for (const tab of this.tabManager.allTabs()) {
        if (tab.browserId === this.main.browserId && !live.has(tab.targetId)) this.tabManager.removeTab(tab.targetId);
      }

      // 6. Apply Windows stealth/foreground state if applicable.
      let windowFocused: boolean | undefined;
      let trayRunning = false;
      if (this.platform === "win32") {
        const newPid = await this.resolveManagedPid();
        if (targetMode === "headless" && !useNativeHeadless) {
          this.virtualStealthState = true;
          this.armStealthPopupGuard(true);
          if (newPid) {
            const res = await this.windowDriver.hide(newPid);
            trayRunning = res.trayRunning;
          }
        } else {
          this.virtualStealthState = false;
          this.armStealthPopupGuard(false);
          if (newPid && targetMode === "headed") {
            const res = await this.windowDriver.show(newPid, focus);
            trayRunning = res.trayRunning;
            if (focus) windowFocused = Boolean(res.focused);
          } else {
            const st = await this.windowDriver.status(0).catch(() => ({ trayRunning: false, windowCount: 0, stealth: false }));
            trayRunning = st.trayRunning;
          }
        }
      }

      const finalBackend = useNativeHeadless ? "native" : (this.platform === "win32" ? "stealth" : "native");
      return {
        mode: targetMode,
        backend: finalBackend,
        connected: true,
        trayRunning,
        changed: true,
        restarted: true,
        ...(windowFocused !== undefined ? { windowFocused } : {}),
        snapshotBefore: before.file,
        snapshotAfter,
        restartReport,
      };
    } finally {
      this.main.preservingTabsForSwap = false;
      this.main.onUnexpectedClose = savedOnUnexpectedClose;
      this.swapBarrier = null;
      releaseBarrier();
      if (!this.main.connected && savedOnUnexpectedClose) {
        savedOnUnexpectedClose();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// cdp_list / cdp_attach / cdp_detach — need no connected browser
// ---------------------------------------------------------------------------

function allowRemote(request: Request): boolean {
  return request.allowRemote === true || process.env.BB_CDP_ALLOW_REMOTE === "1";
}

async function listBrowsers(pool: BrowserPool): Promise<BrowserInfo[]> {
  const live = await pool.infoWithManaged();
  const found = await discoverCdpEndpoints({ thorough: true });
  const rows: BrowserInfo[] = found.map((ep) => {
    const held = live.find((b) => b.id === ep.id);
    return {
      id: ep.id,
      host: ep.host,
      port: ep.port,
      browser: ep.browser,
      managed: held?.managed ?? ep.managed,
      userDataDir: ep.userDataDir,
      pid: ep.pid,
      tabs: ep.tabs,
      attached: !!held,
      connected: held?.connected ?? false,
      default: held?.default ?? false,
      origin: held?.origin,
    };
  });
  // Attached browsers the scan can't see (remote hosts, or currently down).
  for (const b of live) {
    if (!rows.some((r) => r.id === b.id)) rows.push({ ...b, attached: true });
  }
  return rows;
}

function ok(id: string, data: Record<string, unknown>): Response {
  return { id, success: true, data: data as ResponseData };
}

function fail(id: string, error: unknown): Response {
  if (error instanceof HintedError) return errorResponse(id, error.code, error.message, error.hint, error.action);
  return { id, success: false, error: error instanceof Error ? error.message : String(error) };
}

export async function dispatchCdpRequest(pool: BrowserPool, request: Request): Promise<Response> {
  try {
    if (request.action === "cdp_list") {
      return ok(request.id, { browsers: await listBrowsers(pool) });
    }

    if (request.action === "cdp_attach") {
      if (request.all) {
        const found = await discoverCdpEndpoints({ thorough: true });
        if (found.length === 0) {
          return errorResponse(request.id, "not_found", "No CDP endpoints found on this machine", "本机没有开调试端口的浏览器。用 --remote-debugging-port=9222 和非默认的 --user-data-dir 启动 Chrome，再重新接入。", "ma-browser cdp attach --all");
        }
        const attached: string[] = [];
        const failed: Array<{ id: string; error: string }> = [];
        for (const ep of found) {
          try {
            const r = await pool.attach(ep);
            if (!r.already) attached.push(r.id);
          } catch (err) {
            failed.push({ id: ep.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return ok(request.id, { attached, failed, browsers: pool.info() });
      }
      if (!request.browser) return errorResponse(request.id, "bad_request", "Missing browser to attach", "要指定端口、host:port、URL，或用 --all 接入全部。", "ma-browser cdp list");
      const addr = parseCdpAddress(request.browser);
      if (!addr) return fail(request.id, `Invalid CDP address: ${request.browser}`);
      if (!isLoopbackHost(addr.host) && !allowRemote(request)) {
        return errorResponse(
          request.id,
          "permission",
          `Refusing non-loopback CDP host ${addr.host}: anyone who can reach that port controls the browser`,
          "默认只接入本机回环地址上的浏览器。确实信任这台主机时，加 --allow-remote（或设置 BB_CDP_ALLOW_REMOTE=1）再接入。",
          `ma-browser cdp attach ${shellArg(String(request.browser))} --allow-remote`,
        );
      }
      const r = await pool.attach(addr);
      return ok(request.id, { attached: r.already ? [] : [r.id], already: r.already, browser: r.id, browsers: pool.info() });
    }

    if (request.action === "isolated_start") {
      const { id, instance } = await pool.startIsolated(request.headed === true);
      return ok(request.id, {
        browser: id,
        isolated: { port: instance.port, headed: instance.headed, dir: instance.dir },
        browsers: pool.info(),
      });
    }

    if (request.action === "isolated_stop") {
      if (!request.browser) {
        return fail(request.id, new HintedError(
          "bad_request",
          "isolated_stop: missing browser id",
          "isolated stop 需要 isolated start 返回的浏览器 ID。用 status 查看各浏览器的 ID。",
          "ma-browser status",
        ));
      }
      const id = await pool.stopIsolated(request.browser);
      return ok(request.id, { stopped: id, browsers: pool.info() });
    }

    if (request.action === "cdp_detach") {
      if (!request.browser) return fail(request.id, "Missing browser to detach");
      const id = await pool.detachAndRestore(request.browser);
      return ok(request.id, { detached: id, browsers: pool.info() });
    }

    return fail(request.id, `Unknown cdp action: ${request.action}`);
  } catch (err) {
    return fail(request.id, err);
  }
}
