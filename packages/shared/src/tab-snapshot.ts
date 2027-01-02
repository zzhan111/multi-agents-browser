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
  /**
   * mode restart only. "chrome": Chromium's own session restore already showed the snapshot and
   * nothing was reopened, so the tabs keep their back and forward history and the windows their
   * state. "snapshot": it did not (chromeDifferences says how), so the tabs were reopened from the
   * snapshot as a fallback.
   */
  restoredBy?: "chrome" | "snapshot";
  /** mode restart, restoredBy "snapshot": how Chromium's own restore differed from the snapshot. */
  chromeDifferences?: string[];
  /** What the restart lost that `differences` does not count: reopened tabs' history, window states. */
  lost?: string[];
  /** Set when a person should check the browser, saying what to check. */
  confirm?: string;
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

/** Each window whose state (normal, maximized, minimized, fullscreen) changed from `before` to `after`. */
export function windowStateChanges(before: TabSnapshot, after: TabSnapshot): string[] {
  return pairWindows(before.windows, after.windows).flatMap(([i, j]) => {
    const [was, now] = [before.windows[i].state, j === null ? undefined : after.windows[j].state];
    return now !== undefined && was !== now ? [`窗口 ${i + 1} 原来是 ${was}，现在是 ${now}`] : [];
  });
}

/**
 * For each tab of `before`, window by window, the target ID of the tab in the same place in
 * `after`, when the two show the same tabs (compareTabSnapshots found no difference).
 */
export function pairedTargets(before: TabSnapshot, after: TabSnapshot): Array<Array<string | null>> {
  const pairs = new Map(pairWindows(before.windows, after.windows));
  return before.windows.map((w, i) => {
    const j = pairs.get(i);
    return w.tabs.map((_, k) => (j === null || j === undefined ? null : after.windows[j].tabs[k]?.targetId ?? null));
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

const GROUP_COLORS = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
// The window types the extension records and restore can open (sw.js WINDOW_TYPES).
const WINDOW_TYPES = new Set(["normal", "popup"]);
const WINDOW_STATES = new Set(["normal", "minimized", "maximized", "fullscreen", "locked-fullscreen"]);

/** The schemes restore opens again, besides about:blank. javascript:, data:, blob:, view-source: and the rest are refused. */
export const RESTORABLE_SCHEMES = ["http:", "https:", "chrome:", "file:", "chrome-extension:"];

/**
 * Chrome's own pages restore opens again, with any path below them (chrome://settings/passwords,
 * chrome://history/?q=x). Any other chrome:// page is refused: the extension API refuses some, and
 * help and inspect open under another URL.
 */
export const RESTORABLE_CHROME_PAGES = [
  "about", "accessibility", "apps", "bookmarks", "chrome-urls", "components", "credits", "downloads", "extensions",
  "flags", "gpu", "history", "management", "net-internals", "new-tab-page", "newtab",
  "password-manager", "policy", "settings", "system", "terms", "version", "whats-new",
];

/** chrome:// pages that end, crash or hang the browser: never opened, whatever the list says. */
export const NEVER_CHROME_PAGES = [
  "quit", "restart", "crash", "crashdump", "kill", "hang", "shorthang", "gpucrash", "gpuhang", "gpuclean",
  "inducebrowsercrashforrealz", "inducebrowserdcheckforrealz", "inducebrowserheapcorruption", "memory-exhaust", "ppapiflashcrash", "ppapiflashhang",
];

/**
 * Whether restore may open `url`: a web page, a local file, a blank tab, one of Chrome's pages above
 * or an extension's page. The URL must be exactly as Chrome writes it: the WHATWG parser gives back
 * the same string (so no blank or control character, no "..", no upper-case scheme, no missing "//"),
 * with no user name or password, and for chrome:, file: and chrome-extension: no port. A chrome:
 * page must be on RESTORABLE_CHROME_PAGES and never on NEVER_CHROME_PAGES. An extension page needs
 * its 32-letter ID and a path.
 */
export function restorableUrl(url: string): boolean {
  if (url === "about:blank") return true;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f]/.test(url)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.href !== url || !RESTORABLE_SCHEMES.includes(u.protocol) || !url.startsWith(`${u.protocol}//`)) return false;
  if (u.username || u.password || u.pathname.split("/").includes("..")) return false;
  if (u.protocol === "http:" || u.protocol === "https:") return u.hostname !== "";
  if (u.port) return false;
  if (u.protocol === "chrome:") return RESTORABLE_CHROME_PAGES.includes(u.hostname) && !NEVER_CHROME_PAGES.includes(u.hostname) && u.pathname.startsWith("/");
  if (u.protocol === "chrome-extension:") return /^[a-p]{32}$/.test(u.hostname) && u.pathname.length > 1;
  return true;
}

/**
 * What makes `data` unusable as a version-1 snapshot, each as a sentence; empty when it is one.
 * Besides the shape, a snapshot must be a tab strip Chrome can have: restorable URLs, one active
 * tab per window, pinned tabs first and in no group, each group in one window and in one run of
 * tabs, and a popup window with one tab in no group.
 * Restore and the browser's close both refuse a snapshot with any problem, before they change anything.
 */
export function snapshotProblems(data: unknown): string[] {
  const s = data as Partial<TabSnapshot> | null;
  if (!s || typeof s !== "object") return ["not a JSON object"];
  const problems: string[] = [];
  if (s.version !== 1) problems.push(`version is ${JSON.stringify(s.version)}, not 1`);
  if (typeof s.takenAt !== "string" || Number.isNaN(Date.parse(s.takenAt))) problems.push(`takenAt ${JSON.stringify(s.takenAt)} is not a time`);
  if (typeof s.browser !== "string" || !s.browser) problems.push("browser is empty");
  if (!Array.isArray(s.groups)) problems.push("groups is not a list");
  if (!Array.isArray(s.windows) || !s.windows.length) problems.push("no windows");
  if (problems.length) return problems;
  const groups = s.groups as SnapshotGroup[];
  const used = new Set<number>();
  const windowOf = new Map<number, number>();
  groups.forEach((g, i) => {
    if (typeof g?.title !== "string" || !GROUP_COLORS.has(g.color) || typeof g.collapsed !== "boolean") problems.push(`group ${i} is not a tab group: ${JSON.stringify(g)}`);
  });
  (s.windows as SnapshotWindow[]).forEach((w, i) => {
    if (!WINDOW_TYPES.has(w?.type) || !WINDOW_STATES.has(w?.state) || typeof w?.focused !== "boolean") problems.push(`window ${i + 1} has type ${JSON.stringify(w?.type)}, state ${JSON.stringify(w?.state)}`);
    if (!Array.isArray(w?.tabs) || !w.tabs.length) return void problems.push(`window ${i + 1} has no tabs`);
    const active = w.tabs.filter((t) => t?.active).length;
    if (active !== 1) problems.push(`window ${i + 1} has ${active} active tabs, not 1`);
    // Chrome gives a popup window one tab and no groups, and keeps pinned tabs left of the others.
    if (w.type === "popup" && w.tabs.length !== 1) problems.push(`window ${i + 1} is a popup with ${w.tabs.length} tabs; a popup has 1`);
    if (w.type === "popup" && w.tabs.some((t) => t?.group !== null)) problems.push(`window ${i + 1} is a popup with a tab in a group; a popup takes no group`);
    const firstLoose = w.tabs.findIndex((t) => !t?.pinned);
    const latePinned = firstLoose < 0 ? -1 : w.tabs.findIndex((t, j) => j > firstLoose && t?.pinned);
    if (latePinned >= 0) problems.push(`window ${i + 1} tab ${latePinned + 1} is pinned after unpinned tab ${firstLoose + 1}; pinned tabs come first`);
    const ended = new Set<number>();
    w.tabs.forEach((t, j) => {
      const where = `window ${i + 1} tab ${j + 1}`;
      const before = j > 0 ? w.tabs[j - 1]?.group : null;
      if (before !== null && before !== undefined && before !== t?.group) ended.add(before);
      if (typeof t?.url !== "string" || !t.url || typeof t.title !== "string" || typeof t.pinned !== "boolean" || typeof t.active !== "boolean") problems.push(`${where} is not a tab: ${JSON.stringify(t)}`);
      else if (!restorableUrl(t.url)) problems.push(`${where} has URL ${JSON.stringify(t.url)}, which restore does not open (only about:blank, ${RESTORABLE_SCHEMES.join(", ")} written exactly as Chrome writes them, and of chrome:// only ${RESTORABLE_CHROME_PAGES.join(", ")} and the paths below them)`);
      else if (t.group !== null && !(Number.isInteger(t.group) && t.group >= 0 && t.group < groups.length)) problems.push(`${where} (${t.url}) names group ${JSON.stringify(t.group)}, which does not exist`);
      else if (t.group !== null) {
        used.add(t.group);
        if (t.pinned) problems.push(`${where} (${t.url}) is pinned and in group ${t.group}; pinned tabs take no group`);
        if (ended.has(t.group)) problems.push(`group ${t.group} is split in window ${i + 1}: ${where} (${t.url}) comes after other tabs`);
        const other = windowOf.get(t.group);
        if (other !== undefined && other !== i) problems.push(`group ${t.group} spans windows ${other + 1} and ${i + 1}`);
        windowOf.set(t.group, i);
      }
    });
  });
  groups.forEach((_, i) => { if (!used.has(i)) problems.push(`group ${i} holds no tab`); });
  return problems;
}

/**
 * How `saved` differs from `live`, a second reading of the same browser: every window's type and
 * state, and every tab's URL, title, pinning, whether it is the active one and its group (name,
 * color, collapsed), in order. Empty when the file shows what the browser shows.
 */
export function differencesFromBrowser(saved: TabSnapshot, live: Pick<TabSnapshot, "windows" | "groups">): string[] {
  const tab = (s: Pick<TabSnapshot, "groups">, t: SnapshotTab) => JSON.stringify([t.url, t.title, t.pinned, t.active, t.group === null ? null : s.groups[t.group]]);
  const differences: string[] = [];
  if (saved.windows.length !== live.windows.length) differences.push(`${saved.windows.length} window(s) saved, the browser has ${live.windows.length}`);
  saved.windows.forEach((w, i) => {
    const l = live.windows[i];
    if (!l) return;
    if (w.type !== l.type || w.state !== l.state) differences.push(`window ${i + 1} saved as ${w.type}/${w.state}, the browser shows ${l.type}/${l.state}`);
    if (w.tabs.length !== l.tabs.length) differences.push(`window ${i + 1}: ${w.tabs.length} tab(s) saved, the browser has ${l.tabs.length}`);
    w.tabs.forEach((t, j) => {
      const lt = l.tabs[j];
      if (lt && tab(saved, t) !== tab(live, lt)) differences.push(`window ${i + 1} tab ${j + 1}: saved ${tab(saved, t)}, the browser shows ${tab(live, lt)}`);
    });
  });
  return differences;
}

/** Read a snapshot file, refusing anything that is not a complete version-1 snapshot (see snapshotProblems). */
export function loadTabSnapshot(file: string): TabSnapshot {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not a tab snapshot: ${err instanceof Error ? err.message : String(err)}`);
  }
  const problems = snapshotProblems(data);
  if (problems.length) throw new Error(`${file} is not a usable tab snapshot: ${problems.join("; ")}`);
  return data as TabSnapshot;
}
