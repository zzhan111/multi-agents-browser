/**
 * Links and buttons that open a tab by themselves (`target=_blank`,
 * `window.open`) make Chrome switch to the new tab and raise its window, which
 * interrupts whoever is using the machine. No CDP setting changes that, so
 * while an agent's click or key press is at work the page's own request is
 * caught before it reaches the browser, and the daemon opens the address in a
 * background tab.
 *
 * What cannot be opened that way still goes to the browser as usual (and takes
 * the foreground): pop-up windows (`window.open` with a size, `popup` or any
 * other window feature, mostly login dialogs that talk to their opener),
 * `rel=opener` links, blank windows the page writes into, blob: and data:
 * addresses, form posts, and frames of another site.
 */

import type { BrowserPool } from "./browser-pool.js";
import type { AgentSession } from "./session-state.js";
import type { TabState } from "./tab-state.js";
import { CommandCancelledError, cdpCallContext } from "./cdp-connection.js";

export interface OpenedTab {
  tab: string;
  tabId: string;
  url: string;
}

/** What the page asked for. `id` ties a later change of the same window to it. */
interface PageRequest {
  id: number;
  url?: string;
  referrer?: string;
  /** Window name: opening the same name again reuses the tab. */
  name?: string;
  /** window.open() handed the page an object whose location it may still set. */
  handle?: boolean;
  navigate?: string;
  close?: boolean;
}

/**
 * Chrome lets a page open one window within five seconds of a click; later
 * attempts are blocked by its pop-up blocker anyway. The guard watches as long.
 */
const WATCH_MS = 5_500;
const POLL_MS = 200;
const PAGE_CALL_MS = 1_000;

/**
 * Runs in the page (on the clicked element, or on the window for key presses)
 * and returns { take(), stop() }. The object is only reachable through its CDP
 * handle, so the page cannot use it.
 */
const INSTALL = String.raw`function () {
  const start = this && this.ownerDocument ? this.ownerDocument.defaultView : window;
  const wins = [];
  const walk = (w) => {
    try { void w.document.body; } catch { return; }
    if (wins.includes(w)) return;
    wins.push(w);
    for (let i = 0; i < w.frames.length; i++) walk(w.frames[i]);
  };
  walk(start);
  try { walk(start.top); } catch {}

  const requests = [];
  const undo = [];
  let active = true;
  let opened = 0;

  /** The window name to open under when "target" means a new window ("" for _blank), else null. */
  const newWindowName = (target) => {
    const t = String(target ?? "").trim();
    if (t === "" || /^_(self|top|parent)$/i.test(t)) return null;
    if (/^_blank$/i.test(t)) return "";
    return wins.some((w) => { try { return w.name === t; } catch { return false; } }) ? null : t;
  };
  const webUrl = (w, url) => {
    try {
      const u = new URL(String(url), w.document.baseURI);
      return /^https?:$/.test(u.protocol) ? u : null;
    } catch { return null; }
  };
  /** As Chrome's default policy: the full address within a site, only the origin across sites. */
  const referrerFor = (w, url, noReferrer) => {
    const meta = w.document.querySelector("meta[name=referrer i]");
    if (noReferrer || !/^http/.test(w.location.protocol) || (meta && /no-referrer|same-origin/i.test(meta.content))) return undefined;
    return url.origin === w.location.origin ? w.location.href.split("#")[0] : w.location.origin + "/";
  };

  /** Stands in for the window object window.open() returns. */
  const handleFor = (w, id, url, name) => {
    let closed = false;
    const go = (to) => { const u = webUrl(w, to); if (u) { url = u.href; requests.push({ id, navigate: url }); } };
    const location = { assign: go, replace: go, reload() {}, toString: () => url, get href() { return url; }, set href(to) { go(to); } };
    const handle = {
      name, opener: w, length: 0, focus() {}, blur() {}, postMessage() {},
      close() { if (!closed) { closed = true; requests.push({ id, close: true }); } },
      get closed() { return closed; },
      get location() { return location; },
      set location(to) { go(to); },
    };
    handle.self = handle.window = handle.top = handle.parent = handle;
    return handle;
  };

  for (const w of wins) {
    const nativeOpen = w.open;
    const guardedOpen = new Proxy(nativeOpen, {
      apply(target, self, args) {
        const native = () => Reflect.apply(target, self, args);
        if (!active) return native();
        const name = newWindowName(args[1] === undefined ? "_blank" : args[1]);
        const url = args[0] === undefined || args[0] === "" ? null : webUrl(w, args[0]);
        const features = String(args[2] ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean);
        const on = (f) => features.some((x) => x === f || x === f + "=1" || x === f + "=yes" || x === f + "=true");
        // Any other feature (a size, popup) asks for a pop-up window.
        if (name === null || !url || features.some((f) => !/^(noopener|noreferrer)(=|$)/.test(f))) return native();
        // Without a recent click Chrome's pop-up blocker decides.
        if (w.navigator.userActivation && !w.navigator.userActivation.isActive) return native();
        // One window per click, as Chrome allows.
        if (opened++) return null;
        const silent = on("noopener") || on("noreferrer");
        const id = opened;
        requests.push({ id, url: url.href, name, referrer: referrerFor(w, url, on("noreferrer")), handle: !silent });
        return silent ? null : handleFor(w, id, url.href, name);
      },
    });
    w.open = guardedOpen;
    undo.push(() => { if (w.open === guardedOpen) w.open = nativeOpen; });

    /** What following this link would open in a new tab, or null. */
    const linkRequest = (link, ev) => {
      const href = typeof link.href === "string" ? link.href : link.href && link.href.baseVal;
      if (!href) return null;
      const url = webUrl(w, href);
      const rel = String(link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
      const base = w.document.querySelector("base[target]");
      const target = link.getAttribute("target") || (base && base.target);
      const name = ev.ctrlKey || ev.metaKey || ev.shiftKey ? "" : newWindowName(target);
      if (name === null || !url || rel.includes("opener")) return null;
      // A same-origin download link saves a file and opens nothing.
      if (link.hasAttribute("download") && url.origin === w.location.origin) return null;
      return { url: url.href, name, referrer: referrerFor(w, url, rel.includes("noreferrer")) };
    };
    /** Take the click over once every handler of the page had its chance to cancel it. */
    const takeOver = (link, ev) => {
      if (!active || ev.defaultPrevented) return;
      const request = linkRequest(link, ev);
      if (!request) return;
      ev.preventDefault();
      if (opened++) return;
      requests.push({ id: opened, ...request });
    };
    const isLink = (n) => n && n.nodeType === 1 && (n.localName === "a" || n.localName === "area") && n.href;
    const onClick = (ev) => {
      const link = ev.composedPath().find(isLink);
      if (!link || !linkRequest(link, ev)) return;
      const last = () => takeOver(link, ev);
      w.addEventListener("click", last, { once: true });
      undo.push(() => w.removeEventListener("click", last));
      // stopPropagation keeps the event from the listener above; the microtask
      // runs after the handler that called it and before the browser follows the link.
      for (const method of ["stopPropagation", "stopImmediatePropagation"]) {
        const original = ev[method];
        ev[method] = function () { original.call(ev); w.queueMicrotask(last); };
      }
    };
    w.addEventListener("click", onClick, true);
    undo.push(() => w.removeEventListener("click", onClick, true));

    // A link the page builds and clicks without adding it to the document
    // sends its event nowhere but to the link itself.
    const proto = w.HTMLElement.prototype;
    const nativeClick = proto.click;
    const guardedClick = new Proxy(nativeClick, {
      apply(target, self, args) {
        if (active && isLink(self) && !self.isConnected) self.addEventListener("click", (ev) => takeOver(self, ev), { once: true });
        return Reflect.apply(target, self, args);
      },
    });
    proto.click = guardedClick;
    undo.push(() => { if (proto.click === guardedClick) proto.click = nativeClick; });
  }

  return {
    take: () => requests.splice(0),
    stop: () => { active = false; for (const f of undo.splice(0)) { try { f(); } catch {} } },
  };
}`;

/** One armed page: from the click until the page can no longer open windows because of it. */
class Watch {
  private stopped = false;
  /** Called once nothing more will be collected. */
  onEnd: () => void = () => {};
  private readonly windows = new Map<number, string>();
  readonly opened: OpenedTab[] = [];

  constructor(
    private readonly pool: BrowserPool,
    private readonly targetId: string,
    private readonly tab: TabState,
    private readonly session: AgentSession | undefined,
    private readonly objectId: string,
    private readonly onOpen?: (targetId: string) => void,
  ) {}

  private call<T>(fn: "take" | "stop"): Promise<T | undefined> {
    return this.pool.sessionCommand<{ result?: { value?: T } }>(this.targetId, "Runtime.callFunctionOn", {
      objectId: this.objectId,
      functionDeclaration: `function () { return this.${fn}(); }`,
      returnByValue: true,
    }, PAGE_CALL_MS).then((r) => r.result?.value);
  }

  /** Collect and carry out what the page asked for so far. False once the page is gone. */
  async collect(): Promise<boolean> {
    const requests = await this.call<PageRequest[]>("take").catch((err) => {
      if (err instanceof CommandCancelledError) throw err;
      return null;
    });
    if (!requests) return false;
    for (const request of requests) await this.carryOut(request);
    return true;
  }

  private async carryOut(request: PageRequest): Promise<void> {
    const known = this.windows.get(request.id);
    if (request.close || request.navigate) {
      if (!known) return;
      if (request.close) await this.pool.closeTarget(known).catch(() => {});
      else void this.pool.sessionCommand(known, "Page.navigate", { url: request.navigate }, PAGE_CALL_MS * 30).catch(() => {});
      return;
    }
    if (!request.url) return;
    try {
      const targetId = await this.pool.openFromPage(this.tab, { url: request.url, referrer: request.referrer, name: request.name, onCreated: this.onOpen }, this.session);
      this.windows.set(request.id, targetId);
      const shortId = this.pool.tabManager.getTab(targetId)?.shortId ?? targetId;
      this.opened.push({ tab: shortId, tabId: targetId, url: request.url });
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
      console.warn(`[Daemon] Tab ${this.tab.shortId}: could not open ${request.url} in the background: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Keep watching for windows the page opens later (after a request, a timer), without holding up the tab. */
  linger(): void {
    const until = Date.now() + WATCH_MS;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      if (Date.now() >= until) return this.stop();
      if (!(await this.collect())) return this.onEnd();
      setTimeout(() => void tick().catch(() => {}), POLL_MS).unref();
    };
    setTimeout(() => void tick().catch(() => {}), POLL_MS).unref();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.onEnd();
    await this.call("stop").catch(() => {});
    await this.pool.sessionCommand(this.targetId, "Runtime.releaseObject", { objectId: this.objectId }, PAGE_CALL_MS).catch(() => {});
  }
}

export class NewTabGuard {
  /** The latest watch on each tab: a new click replaces it. */
  private readonly watches = new Map<string, Watch>();

  constructor(private readonly pool: BrowserPool) {}

  /** Disarm any lingering watch on `targetId` (e.g. before an `--allow-opener` click/press). */
  async stop(targetId: string): Promise<void> {
    const watch = this.watches.get(targetId);
    if (!watch) return;
    this.watches.delete(targetId);
    await watch.stop();
  }

  /**
   * Run `act` (a click or key press on `targetId`) so that a tab the page
   * opens because of it opens in the background. Returns the tabs opened by
   * the time `act` finished; later ones are handled too, but not reported.
   */
  async run(
    targetId: string,
    tab: TabState,
    session: AgentSession | undefined,
    act: () => Promise<void>,
    options: { backendNodeId?: number; onOpen?: (targetId: string) => void } = {},
  ): Promise<OpenedTab[]> {
    await this.watches.get(targetId)?.stop();
    this.watches.delete(targetId);
    const objectId = await this.install(targetId, options.backendNodeId);
    if (!objectId) {
      // The page would not take the script (it is navigating, or not HTML): act as before.
      await act();
      return [];
    }
    const watch = new Watch(this.pool, targetId, tab, session, objectId, options.onOpen);
    this.watches.set(targetId, watch);
    watch.onEnd = () => { if (this.watches.get(targetId) === watch) this.watches.delete(targetId); };
    try {
      await act();
      if (await watch.collect()) cdpCallContext.exit(() => watch.linger());
      else watch.onEnd();
    } catch (err) {
      cdpCallContext.exit(() => void watch.stop());
      throw err;
    }
    return [...watch.opened];
  }

  private async install(targetId: string, backendNodeId?: number): Promise<string | undefined> {
    try {
      const send = <T>(method: string, params: Record<string, unknown>) => this.pool.sessionCommand<T>(targetId, method, params, PAGE_CALL_MS);
      type Evaluated = { result?: { objectId?: string }; exceptionDetails?: unknown };
      let evaluated: Evaluated;
      if (backendNodeId === undefined) {
        evaluated = await send<Evaluated>("Runtime.evaluate", { expression: `(${INSTALL}).call(window)` });
      } else {
        const { object } = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
        evaluated = await send<Evaluated>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: INSTALL });
      }
      return evaluated.exceptionDetails ? undefined : evaluated.result?.objectId;
    } catch (err) {
      if (err instanceof CommandCancelledError) throw err;
      return undefined;
    }
  }
}
