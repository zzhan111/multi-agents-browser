/**
 * Batch 8 items 4 and 7: the extension's reconcile (extension/sw.js) puts a
 * browser back as a snapshot shows: tabs in no group stay in none, groups get
 * their names and colors back, order and pinned tabs come back. It runs here
 * against a model of Chrome's tab strip with Chrome's rules: groups are
 * contiguous, a tab moved between two tabs of a group joins it, pinned tabs
 * come first and take no group, a new tab opens at the end.
 */

import { before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { TabSnapshot } from "@ma-browser/shared";

interface Tab { id: number; windowId: number; url: string; title: string; pinned: boolean; active: boolean; groupId: number }
interface Group { id: number; windowId: number; title: string; color: string; collapsed: boolean }
interface Win { id: number; type: string; state: string; focused: boolean; order: number[] }

/** Chrome's windows, tabs and tab groups, as far as reconcile uses them. */
function fakeChrome() {
  let next = 1;
  const wins = new Map<number, Win>();
  const tabs = new Map<number, Tab>();
  const groups = new Map<number, Group>();
  const log: string[] = [];
  const at = (id: number) => wins.get(tabs.get(id)!.windowId)!.order.indexOf(id);
  const view = (t: Tab) => ({ ...t, index: at(t.id) });
  const tidy = () => {
    for (const g of [...groups.values()]) if (![...tabs.values()].some((t) => t.groupId === g.id)) groups.delete(g.id);
    for (const w of [...wins.values()]) if (!w.order.length) wins.delete(w.id);
  };
  const place = (id: number, windowId: number, index: number) => {
    const t = tabs.get(id)!;
    const from = wins.get(t.windowId)!;
    from.order.splice(from.order.indexOf(id), 1);
    if (windowId !== t.windowId) t.groupId = -1;
    t.windowId = windowId;
    const order = wins.get(windowId)!.order;
    order.splice(index < 0 || index > order.length ? order.length : index, 0, id);
    // Between two tabs of one group: joins it; next to none of its group: leaves it.
    const i = order.indexOf(id);
    const [l, r] = [tabs.get(order[i - 1]), tabs.get(order[i + 1])];
    if (l && r && l.groupId !== -1 && l.groupId === r.groupId) t.groupId = l.groupId;
    else if (t.groupId !== -1 && l?.groupId !== t.groupId && r?.groupId !== t.groupId) t.groupId = -1;
  };
  const newTab = (windowId: number, url: string): Tab => {
    const t = { id: next++, windowId, url, title: url, pinned: false, active: false, groupId: -1 };
    tabs.set(t.id, t);
    wins.get(windowId)!.order.push(t.id);
    return t;
  };
  const newWindow = (type = "normal"): Win => {
    const w = { id: next++, type, state: "normal", focused: false, order: [] };
    wins.set(w.id, w);
    return w;
  };
  const chrome = {
    debugger: { getTargets: async () => [...tabs.values()].map((t) => ({ id: `T${t.id}`, tabId: t.id })) },
    windows: {
      getAll: async () => [...wins.values()].map((w) => ({ ...w, tabs: w.order.map((id) => view(tabs.get(id)!)) })),
      create: async ({ url, type }: { url: string; type: string }) => {
        const w = newWindow(type);
        const t = newTab(w.id, url);
        log.push(`window ${url}`);
        return { ...w, tabs: [view(t)] };
      },
    },
    tabs: {
      onCreated: { addListener: () => {} },
      get: async (id: number) => view(tabs.get(id)!),
      query: async (q: { groupId?: number }) => [...tabs.values()].filter((t) => q.groupId === undefined || t.groupId === q.groupId).map(view),
      create: async ({ windowId, url }: { windowId: number; url: string }) => {
        log.push(`create ${url}`);
        return view(newTab(windowId, url));
      },
      remove: async (ids: number[]) => {
        for (const id of ids) {
          log.push(`close ${tabs.get(id)!.url}`);
          const w = wins.get(tabs.get(id)!.windowId)!;
          w.order.splice(w.order.indexOf(id), 1);
          tabs.delete(id);
        }
        tidy();
      },
      move: async (id: number, { windowId, index }: { windowId?: number; index: number }) => {
        place(id, windowId ?? tabs.get(id)!.windowId, index);
        tidy();
      },
      update: async (id: number, p: { pinned?: boolean; active?: boolean }) => {
        const t = tabs.get(id)!;
        const order = wins.get(t.windowId)!.order;
        if (p.pinned !== undefined && p.pinned !== t.pinned) {
          t.pinned = p.pinned;
          t.groupId = -1;
          order.splice(order.indexOf(id), 1);
          const pinnedCount = order.filter((o) => tabs.get(o)!.pinned).length;
          order.splice(pinnedCount, 0, id);
        }
        if (p.active) for (const o of order) tabs.get(o)!.active = o === id;
        tidy();
        return view(t);
      },
      group: async ({ tabIds, groupId, createProperties }: { tabIds: number[]; groupId?: number; createProperties?: { windowId: number } }) => {
        const ids = [...tabIds].sort((a, b) => at(a) - at(b));
        const windowId = groupId !== undefined ? groups.get(groupId)!.windowId : createProperties!.windowId;
        for (const id of ids) assert.ok(!tabs.get(id)!.pinned, "Chrome refuses to group a pinned tab");
        const gid = groupId ?? next++;
        if (groupId === undefined) groups.set(gid, { id: gid, windowId, title: "", color: "grey", collapsed: false });
        const order = wins.get(windowId)!.order;
        const first = groupId === undefined ? at(ids[0]) : Math.max(...order.flatMap((o, i) => (tabs.get(o)!.groupId === gid ? [i] : []))) + 1;
        const before = order.slice(0, first).filter((o) => ids.includes(o)).length;
        for (const id of ids) {
          const w = wins.get(tabs.get(id)!.windowId)!;
          w.order.splice(w.order.indexOf(id), 1);
          tabs.get(id)!.windowId = windowId;
        }
        order.splice(first - before, 0, ...ids);
        for (const id of ids) tabs.get(id)!.groupId = gid;
        log.push(`group ${ids.map((id) => tabs.get(id)!.url).join(",")}`);
        tidy();
        return gid;
      },
      ungroup: async (ids: number[]) => {
        for (const id of ids) {
          const t = tabs.get(id)!;
          const gid = t.groupId;
          t.groupId = -1;
          const order = wins.get(t.windowId)!.order;
          const members = order.flatMap((o, i) => (tabs.get(o)!.groupId === gid ? [i] : []));
          // Out of the middle of its group: Chrome puts it right after the group.
          if (members.some((i) => i < at(id)) && members.some((i) => i > at(id))) place(id, t.windowId, Math.max(...members));
          log.push(`ungroup ${t.url}`);
        }
        tidy();
      },
    },
    tabGroups: {
      query: async () => [...groups.values()].map((g) => ({ ...g })),
      get: async (id: number) => ({ ...groups.get(id)! }),
      update: async (id: number, p: Partial<Group>) => Object.assign(groups.get(id)!, p),
      move: async (id: number, { index }: { index: number }) => {
        const g = groups.get(id)!;
        const order = wins.get(g.windowId)!.order;
        const members = order.filter((o) => tabs.get(o)!.groupId === id);
        for (const m of members) order.splice(order.indexOf(m), 1);
        order.splice(Math.min(index, order.length), 0, ...members);
      },
    },
  };
  /** Lay out a browser: per window, tabs as [url, group key or null, pinned?]; groups by key. */
  const setup = (layout: Array<Array<[string, string | null, boolean?]>>, defs: Record<string, Omit<Group, "id" | "windowId">> = {}) => {
    for (const row of layout) {
      const w = newWindow();
      const made = new Map<string, number>();
      for (const [url, key, pinned] of row) {
        const t = newTab(w.id, url);
        t.pinned = !!pinned;
        if (key) {
          if (!made.has(key)) {
            made.set(key, next);
            groups.set(next, { id: next, windowId: w.id, ...defs[key] });
            next++;
          }
          t.groupId = made.get(key)!;
        }
      }
    }
  };
  return { chrome, setup, log };
}

type Api = { snapshot(): Promise<Pick<TabSnapshot, "windows" | "groups">>; reconcile(s: TabSnapshot): Promise<{ targets: Array<Array<string | null>>; closed: number }> };
let api: Api;

before(async () => {
  (globalThis as { chrome?: unknown }).chrome = fakeChrome().chrome;
  await import(pathToFileURL(fileURLToPath(new URL("../../extension/sw.js", import.meta.url))).href);
  api = (globalThis as unknown as { maTabGroups: Api }).maTabGroups;
});

/** What a person compares: per window, url / pinned / group name+color+collapsed or none, in order. */
function shown(s: Pick<TabSnapshot, "windows" | "groups">): string[][] {
  return s.windows.map((w) => w.tabs.map((t) => {
    const g = t.group === null ? "none" : `${s.groups[t.group].title}/${s.groups[t.group].color}${s.groups[t.group].collapsed ? "/collapsed" : ""}`;
    return `${t.url} ${t.pinned ? "pinned " : ""}${g}`;
  }));
}

// What the user had: two colored groups (one collapsed), three tabs in no group (one
// between the groups), a pinned tab, and a second window.
const SNAPSHOT: TabSnapshot = {
  version: 1,
  takenAt: "2026-12-31T04:00:00.000Z",
  browser: "19901",
  groups: [
    { title: "工作", color: "red", collapsed: false },
    { title: "资料", color: "blue", collapsed: true },
    { title: "其他窗口", color: "green", collapsed: false },
  ],
  windows: [
    {
      type: "normal", state: "maximized", focused: true,
      tabs: [
        { url: "https://mail.example/", title: "Mail", pinned: true, active: false, group: null },
        { url: "https://a.example/1", title: "A1", pinned: false, active: false, group: 0 },
        { url: "https://a.example/2", title: "A2", pinned: false, active: true, group: 0 },
        { url: "https://loose.example/x", title: "X", pinned: false, active: false, group: null },
        { url: "https://b.example/1", title: "B1", pinned: false, active: false, group: 1 },
        { url: "https://loose.example/y", title: "Y", pinned: false, active: false, group: null },
      ],
    },
    {
      type: "normal", state: "normal", focused: false,
      tabs: [
        { url: "https://loose.example/z", title: "Z", pinned: false, active: true, group: null },
        { url: "https://c.example/1", title: "C1", pinned: false, active: false, group: 2 },
      ],
    },
  ],
};

test("restore rebuilds a fresh browser as the snapshot shows: tabs in no group stay in none, colors come back", async () => {
  const f = fakeChrome();
  f.setup([[["about:blank", null]]]);
  (globalThis as { chrome?: unknown }).chrome = f.chrome;
  const result = await api.reconcile(SNAPSHOT);
  assert.deepEqual(shown(await api.snapshot()), shown(SNAPSHOT), f.log.join("\n"));
  assert.equal(result.closed, 1, "the startup about:blank goes");
  assert.deepEqual(result.targets.map((row) => row.length), [6, 2], "a target for every snapshot tab");
  const active = (await api.snapshot()).windows.map((w) => w.tabs.findIndex((t) => t.active));
  assert.deepEqual(active, [2, 0], "each window shows the tab it showed");
});

test("restore repairs a browser that grouped the user's loose tabs (the v0.14.6 deploy) and keeps what matches", async () => {
  const f = fakeChrome();
  // As reopened with `open`: everything in the agent's "omega" group, a stale tab, the
  // second window's tabs in the first, and Chrome's own restore of group 资料 intact.
  f.setup([
    [["https://mail.example/", "omega"], ["https://loose.example/x", "omega"], ["https://a.example/1", "omega"],
      ["https://stale.example/", null], ["https://b.example/1", "res"], ["https://a.example/2", "omega"],
      ["https://loose.example/y", "omega"], ["https://loose.example/z", "omega"], ["https://c.example/1", null]],
  ], { omega: { title: "omega", color: "cyan", collapsed: false }, res: { title: "资料", color: "blue", collapsed: true } });
  (globalThis as { chrome?: unknown }).chrome = f.chrome;
  await api.reconcile(SNAPSHOT);
  assert.deepEqual(shown(await api.snapshot()), shown(SNAPSHOT), f.log.join("\n"));
  assert.ok(f.log.includes("close https://stale.example/"));
  assert.ok(!f.log.some((l) => l.startsWith("create ")), `tabs already open are kept, not reopened:\n${f.log.join("\n")}`);
  assert.ok(!f.log.includes("group https://b.example/1"), "a group that already matches is left alone");
});

test("restore on a browser that already matches changes nothing", async () => {
  const f = fakeChrome();
  (globalThis as { chrome?: unknown }).chrome = f.chrome;
  f.setup([[["about:blank", null]]]);
  await api.reconcile(SNAPSHOT);
  const done = f.log.length;
  await api.reconcile(SNAPSHOT);
  assert.deepEqual(f.log.slice(done), []);
  assert.deepEqual(shown(await api.snapshot()), shown(SNAPSHOT));
});
