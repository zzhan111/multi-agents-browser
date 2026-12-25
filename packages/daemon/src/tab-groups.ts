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
import { CommandCancelledError, type CdpConnection } from "./cdp-connection.js";

const LOAD_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 3_000;
/** How long to keep trying to put a tab into its group. */
const ADD_TIMEOUT_MS = 5_000;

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
  /** One call at a time per browser: two tabs opened at once must not both create the group. */
  private readonly queues = new WeakMap<CdpConnection, Promise<unknown>>();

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
    const previous = this.queues.get(conn) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.addNow(conn, targetId, name));
    this.queues.set(conn, run.catch(() => {}));
    return run;
  }

  private async addNow(conn: CdpConnection, targetId: string, name: string): Promise<void> {
    const known = this.loaded.get(conn);
    let id = await (known && known.debuggerUrl === conn.debuggerUrl ? known.id : this.load(conn));
    const deadline = Date.now() + ADD_TIMEOUT_MS;
    // A worker is listed before its script has run, so wait for the function too.
    const call = `(async () => {
      for (let i = 0; i < 40 && !globalThis.maTabGroups; i++) await new Promise((r) => setTimeout(r, 25));
      return maTabGroups.add(${JSON.stringify(targetId)}, ${JSON.stringify(name)}, ${JSON.stringify(groupColor(name))});
    })()`;
    let missing = 0;
    let failed: unknown = new Error("the tab-group extension's service worker did not start");
    while (Date.now() < deadline) {
      const targets = await conn.getTargets();
      // Closed meanwhile: trying on would hold up the next tab's grouping.
      if (!targets.some((t) => t.id === targetId)) throw new Error("the tab was closed");
      const worker = targets.find((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`));
      if (worker) {
        try {
          await conn.evaluateInTarget(worker.id, call, CALL_TIMEOUT_MS);
          return;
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
