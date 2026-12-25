/**
 * Phone viewport emulation of single tabs (`viewport`, `open --viewport`).
 *
 * Chrome drops an emulation as soon as the CDP session that set it goes away
 * (daemon restart, dropped socket), so the settings live here, on disk, keyed
 * by CDP targetId, and are applied again on every new session of the tab.
 */

import { VIEWPORT_TOUCH_POINTS, type ViewportSettings } from "@ma-browser/shared";
import type { StateStore } from "./state-store.js";

const VIEWPORTS_FILE = "viewports.json";

export interface TabViewport {
  settings: ViewportSettings;
  /** Session that set it. The emulation ends when that session gives the tab up. */
  owner: string;
  /** Browser the tab lives in, to forget tabs that closed while no daemon was running. */
  browserId: string;
  /** Last time its owner was known to be around (ms). */
  since: number;
}

export class ViewportStore {
  private readonly byTarget = new Map<string, TabViewport>();

  constructor(private readonly store?: StateStore) {
    const saved = store?.read<Record<string, TabViewport>>(VIEWPORTS_FILE);
    for (const [targetId, entry] of Object.entries(saved ?? {})) {
      if (!entry?.settings || typeof entry.settings.width !== "number") continue;
      this.byTarget.set(targetId, { ...entry, since: Date.now() });
    }
  }

  get(targetId: string): TabViewport | undefined {
    return this.byTarget.get(targetId);
  }

  entries(): Array<[string, TabViewport]> {
    return [...this.byTarget];
  }

  set(targetId: string, entry: TabViewport): void {
    this.byTarget.set(targetId, entry);
    this.save();
  }

  delete(targetId: string): boolean {
    const had = this.byTarget.delete(targetId);
    if (had) this.save();
    return had;
  }

  /** Forget tabs of `browserId` that are not among its live targets. */
  prune(browserId: string, live: ReadonlySet<string>): void {
    let changed = false;
    for (const [targetId, entry] of this.byTarget) {
      if (entry.browserId === browserId && !live.has(targetId)) changed = this.byTarget.delete(targetId) || changed;
    }
    if (changed) this.save();
  }

  private save(): void {
    this.store?.write(VIEWPORTS_FILE, Object.fromEntries(this.byTarget));
  }
}

/** Sends one CDP command to the tab the emulation is for. */
export type SendToTab = (method: string, params: Record<string, unknown>) => Promise<unknown>;

export async function applyViewport(send: SendToTab, v: ViewportSettings): Promise<void> {
  const landscape = v.width > v.height;
  await send("Emulation.setDeviceMetricsOverride", {
    width: v.width,
    height: v.height,
    deviceScaleFactor: v.dpr,
    mobile: v.mobile,
    screenWidth: v.width,
    screenHeight: v.height,
    screenOrientation: { type: landscape ? "landscapePrimary" : "portraitPrimary", angle: landscape ? 90 : 0 },
  });
  await send("Emulation.setTouchEmulationEnabled", v.touch ? { enabled: true, maxTouchPoints: VIEWPORT_TOUCH_POINTS } : { enabled: false });
  // An empty user agent removes the one an earlier preset left.
  await send("Emulation.setUserAgentOverride", v.userAgent
    ? { userAgent: v.userAgent, platform: v.platform, ...(v.userAgentMetadata ? { userAgentMetadata: v.userAgentMetadata } : {}) }
    : { userAgent: "" });
}

export async function clearViewport(send: SendToTab): Promise<void> {
  await send("Emulation.clearDeviceMetricsOverride", {});
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await send("Emulation.setUserAgentOverride", { userAgent: "" });
}

/** The page's own size, to tell when it has changed. */
export const READ_PAGE_SIZE = `innerWidth + "x" + innerHeight`;

/**
 * True in the page once it shows the settings, or, given the size it had with
 * them, once it no longer does. An override reaches the page on another
 * channel than evaluated scripts, first the screen and up to a frame later the
 * window, so the next script could still read the old size.
 */
export function viewportTookEffect(v: ViewportSettings, emulatedSize?: string): string {
  const shows = `screen.width === ${v.width} && screen.height === ${v.height} && Math.abs(devicePixelRatio - ${v.dpr}) < 0.01`;
  if (emulatedSize !== undefined) return `!(${shows}) && ${READ_PAGE_SIZE} !== ${JSON.stringify(emulatedSize)}`;
  // A mobile page without <meta name=viewport> is laid out wider than the screen.
  return v.mobile ? shows : `${shows} && innerWidth === ${v.width}`;
}

/** What the page itself sees, so `viewport status` reports facts, not intentions. */
export const READ_PAGE_VIEWPORT = `({
  innerWidth: window.innerWidth,
  innerHeight: window.innerHeight,
  devicePixelRatio: window.devicePixelRatio,
  maxTouchPoints: navigator.maxTouchPoints,
  userAgent: navigator.userAgent,
})`;
