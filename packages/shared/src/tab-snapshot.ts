/**
 * Tab snapshots: what the user's browser shows (windows, tab order, URLs,
 * titles, pinned tabs, tab groups and the tabs in none), saved before a
 * restart so the browser can be put back as it was and compared afterwards.
 * The daemon reads and rebuilds them through the tab-group extension
 * (packages/daemon/extension/sw.js); this module holds the format, the
 * comparison and where the files go.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DAEMON_DIR } from "./daemon-client.js";

export interface SnapshotTab {
  url: string;
  title: string;
  pinned: boolean;
  active: boolean;
  /** Index into TabSnapshot.groups; null for a tab in no group. */
  group: number | null;
  /** CDP target ID when the snapshot was taken (lets a restart keep the tab's short ID). */
  targetId?: string;
}

export interface SnapshotGroup {
  title: string;
  color: string;
  collapsed: boolean;
}

export interface SnapshotWindow {
  /** "normal" or "popup". */
  type: string;
  /** "normal", "maximized", "minimized" or "fullscreen". */
  state: string;
  focused: boolean;
  tabs: SnapshotTab[];
}

export interface TabSnapshot {
  version: 1;
  takenAt: string;
  /** Browser ID (debugging port) it was taken from. */
  browser: string;
  windows: SnapshotWindow[];
  groups: SnapshotGroup[];
}

export interface TabSnapshotReport {
  /** True when nothing the snapshot records differs (page state is not compared). */
  identical: boolean;
  /** Each difference in windows, tabs, order, pinning or groups, for a person to read. */
  differences: string[];
  /** Page state that may not survive a restart; listed apart and not counted as a difference. */
  pageState: string[];
  counts: { windows: [number, number]; tabs: [number, number]; groups: [number, number] };
}

const PAGE_STATE_NOTE = "页面内状态（单页应用里打开的具体模块、填了一半的表单）不在快照里，没有比对；请看一眼要紧的页面。";

const groupLabel = (g: SnapshotGroup | undefined): string => (g ? `「${g.title || "(无名)"}」(${g.color}${g.collapsed ? "，折叠" : ""})` : "不在任何组");

function tabCount(s: TabSnapshot): number {
  return s.windows.reduce((n, w) => n + w.tabs.length, 0);
}

/** Pair each window of `a` with the window of `b` sharing most URLs (an unmatched one pairs with nothing). */
function pairWindows(a: SnapshotWindow[], b: SnapshotWindow[]): Array<[number, number | null]> {
  const free = new Set(b.map((_, i) => i));
  return a.map((w, i) => {
    const urls = new Set(w.tabs.map((t) => t.url));
    let best: number | null = null;
    let bestScore = 0;
    for (const j of free) {
      const score = b[j].tabs.filter((t) => urls.has(t.url)).length;
      if (score > bestScore) [best, bestScore] = [j, score];
    }
    if (best === null && free.size) best = [...free][0];
    if (best !== null) free.delete(best);
    return [i, best];
  });
}

/** Multiset difference of URLs: those in `a` not matched in `b`. */
function missing(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const u of b) left.set(u, (left.get(u) ?? 0) + 1);
  return a.filter((u) => {
    const n = left.get(u) ?? 0;
    if (n > 0) left.set(u, n - 1);
    return n === 0;
  });
}

/** `list` without one occurrence of each of `removed`, taken from the end. */
function without(list: string[], removed: string[]): string[] {
  const out = [...list];
  for (const u of removed) out.splice(out.lastIndexOf(u), 1);
  return out;
}

/**
 * What changed from `before` to `after`: windows, the tabs in each and their
 * order, pinned tabs, tab groups (name, color, collapsed, members) and the
 * tabs in no group. Titles that changed while the URL stayed are page state.
 */
export function compareTabSnapshots(before: TabSnapshot, after: TabSnapshot): TabSnapshotReport {
  const differences: string[] = [];
  const pageState: string[] = [PAGE_STATE_NOTE];
  if (before.windows.length !== after.windows.length) {
    differences.push(`窗口数从 ${before.windows.length} 变成 ${after.windows.length}`);
  }
  for (const [i, j] of pairWindows(before.windows, after.windows)) {
    const w = `窗口 ${i + 1}`;
    const bw = before.windows[i];
    const aw = j === null ? undefined : after.windows[j];
    if (!aw) {
      differences.push(`${w} 不见了（原有 ${bw.tabs.length} 个标签：${bw.tabs.map((t) => t.url).join("、")}）`);
      continue;
    }
    const bUrls = bw.tabs.map((t) => t.url);
    const aUrls = aw.tabs.map((t) => t.url);
    const gone = missing(bUrls, aUrls);
    const added = missing(aUrls, bUrls);
    for (const u of gone) differences.push(`${w} 少了标签 ${u}`);
    for (const u of added) differences.push(`${w} 多了标签 ${u}`);
    // The order of the tabs both have, each URL as often as both have it.
    const [bCommon, aCommon] = [without(bUrls, gone), without(aUrls, added)];
    if (JSON.stringify(bCommon) !== JSON.stringify(aCommon)) {
      differences.push(`${w} 标签顺序变了：原来 ${bCommon.join(" → ")}；现在 ${aCommon.join(" → ")}`);
    }
    // Same URL, n-th occurrence on each side.
    const used = new Set<number>();
    for (const bt of bw.tabs) {
      const k = aw.tabs.findIndex((t, idx) => !used.has(idx) && t.url === bt.url);
      if (k < 0) continue;
      used.add(k);
      const at = aw.tabs[k];
      if (bt.pinned !== at.pinned) differences.push(`${w} 的 ${bt.url} ${bt.pinned ? "原来固定，现在没固定" : "原来没固定，现在固定了"}`);
      const bg = bt.group === null ? undefined : before.groups[bt.group];
      const ag = at.group === null ? undefined : after.groups[at.group];
      if (groupLabel(bg) !== groupLabel(ag)) differences.push(`${w} 的 ${bt.url} 原来${groupLabel(bg)}，现在${groupLabel(ag)}`);
      if (bt.title !== at.title) pageState.push(`${w} 的 ${bt.url} 标题从「${bt.title}」变成「${at.title}」`);
    }
  }
  if (before.groups.length !== after.groups.length) {
    differences.push(`标签组数从 ${before.groups.length} 变成 ${after.groups.length}`);
  }
  return {
    identical: differences.length === 0,
    differences,
    pageState,
    counts: {
      windows: [before.windows.length, after.windows.length],
      tabs: [tabCount(before), tabCount(after)],
      groups: [before.groups.length, after.groups.length],
    },
  };
}

/** Local date as YYYY-MM-DD and time as HHMMSS-mmm, for file names a person can sort. */
function stamp(d: Date): { day: string; time: string } {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return {
    day: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
    time: `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`,
  };
}

/** Write `snapshot` to <home>/backups/<date>/tabs-<time>-<label>.json (owner-only) and return the path. */
export function saveTabSnapshot(snapshot: TabSnapshot, label: string, home = process.env.BB_BROWSER_HOME || DAEMON_DIR): string {
  const { day, time } = stamp(new Date(snapshot.takenAt));
  const dir = path.join(home, "backups", day);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `tabs-${time}-${label.replace(/[^\w-]/g, "_")}.json`);
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return file;
}

/** Read a snapshot file, refusing anything that is not one. */
export function loadTabSnapshot(file: string): TabSnapshot {
  const data = JSON.parse(readFileSync(file, "utf8")) as Partial<TabSnapshot>;
  if (data.version !== 1 || !Array.isArray(data.windows) || !Array.isArray(data.groups)) {
    throw new Error(`${file} is not a tab snapshot (version 1)`);
  }
  return data as TabSnapshot;
}
