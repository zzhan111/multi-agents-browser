/**
 * Tab groups (`open --group <name>`). CDP has no commands for them, so the
 * daemon loads a small extension (packages/daemon/extension) into the browser
 * over the debugging port and calls chrome.tabGroups through its service
 * worker. An extension loaded this way lasts until the browser exits and
 * leaves nothing in the profile, so it is loaded again on every connection;
 * loading the same directory twice only restarts its worker.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TabSnapshot } from "@ma-browser/shared";
import { CommandCancelledError, type CdpConnection } from "./cdp-connection.js";

const LOAD_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;
/** Rebuilding a browser full of tabs opens each of them. */
const RECONCILE_TIMEOUT_MS = 120_000;
/** How long to keep trying to reach the extension's worker. */
const WORKER_TIMEOUT_MS = 5_000;

/** What reconcile in extension/sw.js reports: each snapshot tab's target ID, window by window, what it opened and how many tabs that were open before it closed. */
export interface ReconcileResult {
  targets: Array<Array<string | null>>;
  windowsCreated: number;
  created: number;
  grouped: number;
  closed: number;
}

/** Chrome's group colors, without grey (its default) and red (reads as an error). */
const COLORS = ["blue", "green", "purple", "cyan", "orange", "pink", "yellow"];

/** A project keeps its color from one day to the next. */
export function groupColor(name: string): string {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return COLORS[hash % COLORS.length];
}

export function extensionDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // dist/daemon.js in a checkout or an npm install
    path.resolve(here, "../packages/daemon/extension"),
    // packages/daemon/src or packages/daemon/dist
    path.resolve(here, "../extension"),
  ];
  const found = candidates.find((dir) => existsSync(path.join(dir, "manifest.json")));
  if (!found) throw new Error("the tab-group extension is missing from this installation");
  return found;
}

export class TabGroups {
  /** Extension ID per connection, for the browser process it was loaded into. */
  private readonly loaded = new WeakMap<CdpConnection, { debuggerUrl: string | null; id: Promise<string> }>();
  private readonly queues = new WeakMap<CdpConnection, Promise<unknown>>();
  /** Groups the daemon made, per browser process (a group ID lasts as long as the browser). */
  private readonly created = new WeakMap<CdpConnection, Set<number>>();

  /** Load the extension into a freshly connected browser. */
  load(conn: CdpConnection): Promise<string> {
    const id = (async () => {
      const r = await conn.browserCommand<{ id: string }>("Extensions.loadUnpacked", { path: extensionDir() }, LOAD_TIMEOUT_MS);
      if (typeof r?.id !== "string") throw new Error("Extensions.loadUnpacked returned no extension ID");
      return r.id;
    })();
    id.catch(() => {});
    this.loaded.set(conn, { debuggerUrl: conn.debuggerUrl, id });
    return id;
  }

  /** Put the tab into the group called `name`. Rejects with the technical reason when it cannot. */
  async add(conn: CdpConnection, targetId: string, name: string): Promise<void> {
    const { groupId, reused } = await this.queued(conn, () =>
      this.call<{ groupId: number; reused: boolean }>(conn, "add", [targetId, name, groupColor(name)], CALL_TIMEOUT_MS, targetId));
    if (!reused) this.ownGroups(conn).add(groupId);
  }

  /**
   * Take the tab out of its group when the daemon made that group, so a group
   * an agent is done with goes away (and out of Chrome's saved tab groups)
   * with its last tab. Groups the user made are left alone. Returns whether it ungrouped.
   */
  async ungroupOwn(conn: CdpConnection, targetId: string): Promise<boolean> {
    const own = [...this.ownGroups(conn)];
    if (!own.length) return false;
    return this.queued(conn, () => this.call<boolean>(conn, "ungroup", [targetId, own], CALL_TIMEOUT_MS, targetId));
  }

  /** What the browser shows, in the TabSnapshot format (without version, time and browser). */
  snapshot(conn: CdpConnection): Promise<Pick<TabSnapshot, "windows" | "groups">> {
    return this.queued(conn, () => this.call(conn, "snapshot", [], SNAPSHOT_TIMEOUT_MS));
  }

  /** Make the browser show `snapshot` (see reconcile in extension/sw.js). */
  reconcile(conn: CdpConnection, snapshot: TabSnapshot): Promise<ReconcileResult> {
    return this.queued(conn, () => this.call(conn, "reconcile", [snapshot], RECONCILE_TIMEOUT_MS));
  }

  private ownGroups(conn: CdpConnection): Set<number> {
    let own = this.created.get(conn);
    if (!own) this.created.set(conn, (own = new Set()));
    return own;
  }

  /** One call at a time per browser: two tabs opened at once must not both create the group. */
  private queued<T>(conn: CdpConnection, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(conn) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    this.queues.set(conn, next.catch(() => {}));
    return next;
  }

  /** Call maTabGroups[method](...args) in the extension's worker, starting it if Chrome stopped it. */
  private async call<T>(conn: CdpConnection, method: string, args: unknown[], timeoutMs: number, targetId?: string): Promise<T> {
    const known = this.loaded.get(conn);
    let id = await (known && known.debuggerUrl === conn.debuggerUrl ? known.id : this.load(conn));
    const deadline = Date.now() + WORKER_TIMEOUT_MS;
    // A worker is listed before its script has run, so wait for the function too.
    const call = `(async () => {
      for (let i = 0; i < 40 && !globalThis.maTabGroups; i++) await new Promise((r) => setTimeout(r, 25));
      return maTabGroups[${JSON.stringify(method)}](...${JSON.stringify(args)});
    })()`;
    let missing = 0;
    let failed: unknown = new Error("the tab-group extension's service worker did not start");
    while (Date.now() < deadline) {
      const targets = await conn.getTargets();
      // Closed meanwhile: trying on would hold up the next tab's grouping.
      if (targetId && !targets.some((t) => t.id === targetId)) throw new Error("the tab was closed");
      const worker = targets.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`));
      if (worker) {
        try {
          return (await conn.evaluateInTarget(worker.id, call, timeoutMs)) as T;
        } catch (err) {
          if (err instanceof CommandCancelledError) throw err;
          // Most likely a worker on its way out: loading the extension again
          // (a reconnected daemon does) replaces it.
          failed = err;
        }
      } else if (++missing % 10 === 0) {
        // Chrome had stopped it for being idle; loading the extension again starts it.
        id = await this.load(conn);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw failed;
  }
}
