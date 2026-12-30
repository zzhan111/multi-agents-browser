/**
 * TabState — per-tab event state with global seq counter.
 *
 * Each tab maintains its own ring-buffered event collections:
 *   - networkRequests (max 500)
 *   - consoleMessages (max 200)
 *   - jsErrors (max 100)
 *
 * A global monotonic `seq` counter is shared across all events and
 * operations. Each event or action increments seq so that callers can
 * use the `since` mechanism for incremental queries.
 */

import { randomUUID } from "node:crypto";
import type {
  NetworkRequestInfo,
  ConsoleMessageInfo,
  JSErrorInfo,
  RefInfo,
  TraceEvent,
} from "@ma-browser/shared";
import { RingBuffer } from "./ring-buffer.js";

// ---------------------------------------------------------------------------
// Seq-tagged event wrappers
// ---------------------------------------------------------------------------

export type SeqNetworkRequest = NetworkRequestInfo & { seq: number };
export type SeqConsoleMessage = ConsoleMessageInfo & { seq: number };
export type SeqJSError = JSErrorInfo & { seq: number };
export type SeqTraceEvent = TraceEvent & { seq: number };

// ---------------------------------------------------------------------------
// Per-tab state
// ---------------------------------------------------------------------------

const NETWORK_CAPACITY = 500;
const CONSOLE_CAPACITY = 200;
const ERRORS_CAPACITY = 100;
// Trace buffer capacity is overridable via BB_TRACE_CAPACITY so long sessions
// don't silently drop early events. When the buffer first fills, a warning is
// logged once per tab so users notice instead of discovering missing steps later.
const TRACE_CAPACITY = (() => {
  const raw = process.env.BB_TRACE_CAPACITY;
  if (!raw) return 1000;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 100 ? n : 1000;
})();
export { TRACE_CAPACITY };

/** One session's refs from its latest snapshot of a tab. */
export interface SnapshotRefs {
  refs: Record<string, RefInfo>;
  /** Remote JS array holding the snapshot's elements by ref number; it dies with the document. */
  elementsObjectId?: string;
  /** Each ref's backendNodeId: outlives the CDP session, so a re-attach finds the very same node. */
  backendIds?: Record<string, number>;
  /** Main-frame loaderId when the snapshot was taken; a new document has a new one. */
  loaderId?: string;
}

/** The tab is the session's own: it opened it through ma-browser or holds its lease. */
export function isOwnTab(tab: TabState, sessionId?: string): boolean {
  return !!sessionId && (tab.openedBy === sessionId || tab.leaseOwner === sessionId);
}

export class TabState {
  targetId: string;
  shortId: string;
  /** Stable logical tab ID, decoupled from the CDP targetId (which changes on browser restart). */
  readonly bbTabId: string = randomUUID();
  /** Browser this tab lives in (see browserIdFor): the CDP port for loopback. */
  browserId?: string;

  networkRequests = new RingBuffer<SeqNetworkRequest>(NETWORK_CAPACITY);
  consoleMessages = new RingBuffer<SeqConsoleMessage>(CONSOLE_CAPACITY);
  jsErrors = new RingBuffer<SeqJSError>(ERRORS_CAPACITY);

  /** Lookup in-flight network requests by requestId for response/failure updates. */
  private networkByRequestId = new Map<string, SeqNetworkRequest>();

  /** seq of the last user-initiated action on this tab. */
  lastActionSeq = 0;

  /**
   * Each session's refs from its latest snapshot of this tab (session ID →
   * refs), so two agents snapshotting the same tab never overwrite each other.
   */
  refs = new Map<string, SnapshotRefs>();

  /** A JavaScript dialog is open on this tab and nobody has answered it yet. */
  pendingDialog: { type: string; message: string } | null = null;

  /** Agent commands currently running on this tab (see CommandDispatch). */
  agentCommands = 0;

  /** Active frame ID for iframe navigation, null = main frame. */
  activeFrameId: string | null = null;

  /** Dialog auto-handler config. */
  dialogHandler: { accept: boolean; promptText?: string } | null = null;

  /** Trace recording flag. */
  traceRecording = false;

  /** The renderer crashed (Inspector.targetCrashed); cleared once the tab reloads or navigates. */
  crashed = false;

  /** The renderer stopped answering CDP (alive but hung); re-checked before each command. */
  unresponsive = false;

  /** Why this tab was marked unresponsive (e.g. which CDP call timed out). */
  unresponsiveReason?: string;

  /** Session ID that opened this tab through ma-browser (undefined = opened elsewhere). */
  openedBy?: string;

  /** Tab group the daemon put this tab into. */
  group?: string;

  /** Windows this page opened by name (window name -> targetId), so that the same name reuses the tab. */
  readonly openedWindows = new Map<string, string>();

  /** Session ID that holds the lease on this tab (undefined = unclaimed). */
  leaseOwner?: string;
  /** "exclusive" blocks other sessions; "shared" allows concurrent access. */
  leaseMode: "shared" | "exclusive" = "shared";

  /** Trace events buffer. */
  traceEvents = new RingBuffer<SeqTraceEvent>(TRACE_CAPACITY);

  /** Last navigation URL recorded into trace, for dedup across CDP redirects. */
  private lastTraceNavUrl: string | undefined;

  /** Whether the buffer-full warning has already been logged for this tab. */
  private traceOverflowWarned = false;

  constructor(
    targetId: string,
    shortId: string,
    private readonly nextSeq: () => number,
  ) {
    this.targetId = targetId;
    this.shortId = shortId;
  }

  // --------------- Action seq ---------------

  /** Increment global seq and record it as this tab's last action. */
  recordAction(): number {
    const seq = this.nextSeq();
    this.lastActionSeq = seq;
    return seq;
  }

  // --------------- Network events ---------------

  addNetworkRequest(requestId: string, info: Omit<NetworkRequestInfo, "requestId">): void {
    const seq = this.nextSeq();
    const entry: SeqNetworkRequest = { ...info, requestId, seq };
    const evicted = this.networkRequests.push(entry);
    // A redirect can reuse an ID while a newer entry for it is still in the ring.
    if (evicted && this.networkByRequestId.get(evicted.requestId) === evicted) {
      this.networkByRequestId.delete(evicted.requestId);
    }
    this.networkByRequestId.set(requestId, entry);
  }

  updateNetworkResponse(
    requestId: string,
    data: {
      status?: number;
      statusText?: string;
      responseHeaders?: Record<string, string>;
      mimeType?: string;
    },
  ): void {
    const existing = this.networkByRequestId.get(requestId);
    if (!existing) return;
    if (data.status !== undefined) existing.status = data.status;
    if (data.statusText !== undefined) existing.statusText = data.statusText;
    if (data.responseHeaders !== undefined) existing.responseHeaders = data.responseHeaders;
    if (data.mimeType !== undefined) existing.mimeType = data.mimeType;
  }

  updateNetworkFailure(requestId: string, reason: string): void {
    const existing = this.networkByRequestId.get(requestId);
    if (!existing) return;
    existing.failed = true;
    existing.failureReason = reason;
  }

  // --------------- Console events ---------------

  addConsoleMessage(info: Omit<ConsoleMessageInfo, never>): void {
    const seq = this.nextSeq();
    this.consoleMessages.push({ ...info, seq });
  }

  // --------------- JS Error events ---------------

  addJSError(info: Omit<JSErrorInfo, never>): void {
    const seq = this.nextSeq();
    this.jsErrors.push({ ...info, seq });
  }

  // --------------- Trace events ---------------

  addTraceEvent(info: TraceEvent): void {
    const seq = this.nextSeq();
    if (
      !this.traceOverflowWarned &&
      this.traceEvents.size >= this.traceEvents.capacity
    ) {
      this.traceOverflowWarned = true;
      console.warn(
        `[ma-browser] trace buffer full for tab ${this.shortId} (cap=${this.traceEvents.capacity}); oldest events will be discarded. Set BB_TRACE_CAPACITY to raise the limit.`,
      );
    }
    this.traceEvents.push({ ...info, seq });
  }

  /** Record a navigation event, deduping consecutive identical URLs. */
  addTraceNavigation(url: string): void {
    if (!url) return;
    if (this.lastTraceNavUrl === url) return;
    this.lastTraceNavUrl = url;
    this.addTraceEvent({ type: "navigation", timestamp: Date.now(), url });
  }

  getTraceEvents(options?: {
    since?: number | "last_action";
    limit?: number;
  }): { items: SeqTraceEvent[]; cursor: number } {
    let items = this.traceEvents.toArray();
    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }
    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }
    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  // --------------- Query helpers ---------------

  getNetworkRequests(options?: {
    since?: number | "last_action";
    filter?: string;
    method?: string;
    status?: string;
    limit?: number;
  }): { items: SeqNetworkRequest[]; cursor: number } {
    let items = this.networkRequests.toArray();

    // since
    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    // filter (URL substring)
    if (options?.filter) {
      const f = options.filter;
      items = items.filter((item) => item.url.includes(f));
    }

    // method
    if (options?.method) {
      const m = options.method.toUpperCase();
      items = items.filter((item) => item.method === m);
    }

    // status
    if (options?.status) {
      const s = options.status;
      if (s === "4xx") {
        items = items.filter((item) => item.status !== undefined && item.status >= 400 && item.status < 500);
      } else if (s === "5xx") {
        items = items.filter((item) => item.status !== undefined && item.status >= 500 && item.status < 600);
      } else {
        const code = Number(s);
        if (!Number.isNaN(code)) {
          items = items.filter((item) => item.status === code);
        }
      }
    }

    // limit
    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  getConsoleMessages(options?: {
    since?: number | "last_action";
    filter?: string;
    limit?: number;
  }): { items: SeqConsoleMessage[]; cursor: number } {
    let items = this.consoleMessages.toArray();

    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    if (options?.filter) {
      const f = options.filter;
      items = items.filter((item) => item.text.includes(f));
    }

    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  getJSErrors(options?: {
    since?: number | "last_action";
    filter?: string;
    limit?: number;
  }): { items: SeqJSError[]; cursor: number } {
    let items = this.jsErrors.toArray();

    if (options?.since !== undefined) {
      const threshold =
        options.since === "last_action" ? this.lastActionSeq : options.since;
      items = items.filter((item) => item.seq > threshold);
    }

    if (options?.filter) {
      const f = options.filter;
      items = items.filter(
        (item) => item.message.includes(f) || (item.url?.includes(f) ?? false),
      );
    }

    if (options?.limit !== undefined && options.limit > 0 && items.length > options.limit) {
      items = items.slice(-options.limit);
    }

    const sinceThreshold = options?.since !== undefined
      ? (options.since === "last_action" ? this.lastActionSeq : options.since)
      : 0;
    const cursor = items.length > 0 ? Math.max(...items.map((i) => i.seq)) : sinceThreshold;
    return { items, cursor };
  }

  // --------------- Clear helpers ---------------

  clearNetwork(): void {
    this.networkRequests.clear();
    this.networkByRequestId.clear();
  }

  clearConsole(): void {
    this.consoleMessages.clear();
  }

  clearErrors(): void {
    this.jsErrors.clear();
  }

  clearTrace(): void {
    this.traceEvents.clear();
    this.lastTraceNavUrl = undefined;
    this.traceOverflowWarned = false;
  }
}

// ---------------------------------------------------------------------------
// TabStateManager — manages all tabs + global seq
// ---------------------------------------------------------------------------

const MAX_PARKED_TABS = 500;

export class TabStateManager {
  private seq = 0;
  private tabs = new Map<string, TabState>(); // targetId -> TabState
  private shortToTarget = new Map<string, string>(); // shortId -> targetId
  private targetToShort = new Map<string, string>(); // targetId -> shortId
  /** Tabs of a detached browser (targetId -> state), restored if it is attached again. */
  private parked = new Map<string, TabState>();
  /** Generate a globally unique short ID for a target. */
  private generateShortId(targetId: string): string {
    for (let len = 4; len <= targetId.length; len++) {
      const candidate = targetId.slice(-len).toLowerCase();
      if (!this.shortToTarget.has(candidate)) {
        return candidate;
      }
    }
    // Extremely unlikely fallback
    return targetId.toLowerCase();
  }

  /** Get next seq (globally monotonic). */
  nextSeq(): number {
    return ++this.seq;
  }

  /** Get current seq without incrementing. */
  currentSeq(): number {
    return this.seq;
  }

  /** Register a new tab. Returns the TabState. */
  addTab(targetId: string): TabState {
    const existing = this.tabs.get(targetId);
    if (existing) return existing;

    const parked = this.parked.get(targetId);
    if (parked) {
      this.parked.delete(targetId);
      if (this.shortToTarget.has(parked.shortId)) parked.shortId = this.generateShortId(targetId);
      this.tabs.set(targetId, parked);
      this.shortToTarget.set(parked.shortId, targetId);
      this.targetToShort.set(targetId, parked.shortId);
      return parked;
    }

    const shortId = this.generateShortId(targetId);
    const tab = new TabState(targetId, shortId, () => this.nextSeq());
    this.tabs.set(targetId, tab);
    this.shortToTarget.set(shortId, targetId);
    this.targetToShort.set(targetId, shortId);
    return tab;
  }

  /** Remove a tab (on targetDestroyed / detach). */
  removeTab(targetId: string): void {
    const tab = this.tabs.get(targetId);
    if (!tab) return;
    this.shortToTarget.delete(tab.shortId);
    this.targetToShort.delete(targetId);
    this.tabs.delete(targetId);
  }

  /**
   * Take a tab out of service without forgetting it (its browser was
   * detached): it leaves the tab list and its short ID stops resolving, but
   * attaching the browser again restores its lease, refs and event buffers.
   */
  parkTab(targetId: string): void {
    const tab = this.tabs.get(targetId);
    if (!tab) return;
    this.removeTab(targetId);
    this.parked.set(targetId, tab);
    // Tabs closed while their browser was detached never report it; cap the memory.
    if (this.parked.size > MAX_PARKED_TABS) this.parked.delete(this.parked.keys().next().value!);
  }

  /**
   * Rebind an existing logical TabState to a new CDP targetId (e.g. after a
   * browser hot-swap), preserving its `shortId`, `bbTabId`, lease, `lastActionSeq`,
   * and event ring buffers while clearing stale DOM `refs` and `activeFrameId`.
   */
  rebindTab(oldTargetId: string, newTargetId: string): TabState | undefined {
    if (oldTargetId === newTargetId) return this.tabs.get(oldTargetId);
    const tab = this.tabs.get(oldTargetId);
    if (!tab) return undefined;

    // If CdpConnection.connect() already registered a temporary TabState for
    // newTargetId, drop that temporary entry so the preserved shortId wins cleanly.
    const provisional = this.tabs.get(newTargetId);
    if (provisional && provisional !== tab) {
      this.shortToTarget.delete(provisional.shortId);
      this.targetToShort.delete(newTargetId);
      this.tabs.delete(newTargetId);
    }

    this.tabs.delete(oldTargetId);
    this.targetToShort.delete(oldTargetId);

    tab.targetId = newTargetId;
    tab.refs.clear();
    tab.activeFrameId = null;

    this.tabs.set(newTargetId, tab);
    this.shortToTarget.set(tab.shortId, newTargetId);
    this.targetToShort.set(newTargetId, tab.shortId);
    return tab;
  }


  /** Get tab by targetId. */
  getTab(targetId: string): TabState | undefined {
    return this.tabs.get(targetId);
  }

  /** Resolve a short ID to a targetId. */
  resolveShortId(shortId: string): string | undefined {
    return this.shortToTarget.get(shortId);
  }

  /** Get the short ID for a targetId. */
  getShortId(targetId: string): string | undefined {
    return this.targetToShort.get(targetId);
  }

  /** Get all active tabs. */
  allTabs(): TabState[] {
    return Array.from(this.tabs.values());
  }

  /** Get tab count. */
  get tabCount(): number {
    return this.tabs.size;
  }
}
