// Chrome's windows, tabs and tab groups, as far as packages/daemon/extension/sw.js uses them,
// with Chrome's rules: groups are contiguous, a tab moved between two tabs of a group joins it,
// pinned tabs come first and take no group, a new tab opens at the end, and the browser ends
// when its last window closes. packages/daemon/src/__tests__/tab-restore.test.ts runs sw.js
// against it, and scripts/lib/fake-browser.mjs serves it over CDP.

/**
 * @param {{ targetId?: (id: number) => string, onCreated?: (tab: object) => void,
 *   onRemoved?: (tab: object) => void, onLastWindowClosed?: () => void }} [hooks]
 */
export function fakeChrome(hooks = {}) {
  const targetId = hooks.targetId ?? ((id) => `T${id}`);
  let next = 1;
  const wins = new Map();
  const tabs = new Map();
  const groups = new Map();
  const log = [];
  const at = (id) => wins.get(tabs.get(id).windowId).order.indexOf(id);
  const view = (t) => ({ ...t, index: at(t.id) });
  const tidy = () => {
    for (const g of [...groups.values()]) if (![...tabs.values()].some((t) => t.groupId === g.id)) groups.delete(g.id);
    for (const w of [...wins.values()]) if (!w.order.length) wins.delete(w.id);
    if (!wins.size) hooks.onLastWindowClosed?.();
  };
  const place = (id, windowId, index) => {
    const t = tabs.get(id);
    const from = wins.get(t.windowId);
    from.order.splice(from.order.indexOf(id), 1);
    if (windowId !== t.windowId) t.groupId = -1;
    t.windowId = windowId;
    const order = wins.get(windowId).order;
    order.splice(index < 0 || index > order.length ? order.length : index, 0, id);
    // Between two tabs of one group: joins it; next to none of its group: leaves it.
    const i = order.indexOf(id);
    const [l, r] = [tabs.get(order[i - 1]), tabs.get(order[i + 1])];
    if (l && r && l.groupId !== -1 && l.groupId === r.groupId) t.groupId = l.groupId;
    else if (t.groupId !== -1 && l?.groupId !== t.groupId && r?.groupId !== t.groupId) t.groupId = -1;
  };
  const newTab = (windowId, url) => {
    const t = { id: next++, windowId, url, title: url, pinned: false, active: false, groupId: -1 };
    tabs.set(t.id, t);
    wins.get(windowId).order.push(t.id);
    hooks.onCreated?.(t);
    return t;
  };
  const newWindow = (type = "normal") => {
    const w = { id: next++, type, state: "normal", focused: false, order: [] };
    wins.set(w.id, w);
    return w;
  };
  const removeTab = (id) => {
    const t = tabs.get(id);
    const w = wins.get(t.windowId);
    w.order.splice(w.order.indexOf(id), 1);
    tabs.delete(id);
    hooks.onRemoved?.(t);
  };
  const chrome = {
    debugger: { getTargets: async () => [...tabs.values()].map((t) => ({ id: targetId(t.id), tabId: t.id })) },
    windows: {
      getAll: async () => [...wins.values()].map((w) => ({ ...w, tabs: w.order.map((id) => view(tabs.get(id))) })),
      create: async ({ url, type }) => {
        const w = newWindow(type);
        const t = newTab(w.id, url);
        log.push(`window ${url}`);
        return { ...w, tabs: [view(t)] };
      },
      remove: async (id) => {
        log.push(`close window ${id}`);
        for (const tab of [...wins.get(id).order]) removeTab(tab);
        tidy();
      },
    },
    tabs: {
      onCreated: { addListener: () => {} },
      get: async (id) => view(tabs.get(id)),
      query: async (q) => [...tabs.values()].filter((t) => q.groupId === undefined || t.groupId === q.groupId).map(view),
      create: async ({ windowId, url }) => {
        log.push(`create ${url}`);
        return view(newTab(windowId, url));
      },
      remove: async (ids) => {
        for (const id of [ids].flat()) {
          log.push(`close ${tabs.get(id).url}`);
          removeTab(id);
        }
        tidy();
      },
      move: async (id, { windowId, index }) => {
        place(id, windowId ?? tabs.get(id).windowId, index);
        tidy();
      },
      update: async (id, p) => {
        const t = tabs.get(id);
        const order = wins.get(t.windowId).order;
        if (p.pinned !== undefined && p.pinned !== t.pinned) {
          t.pinned = p.pinned;
          t.groupId = -1;
          order.splice(order.indexOf(id), 1);
          const pinnedCount = order.filter((o) => tabs.get(o).pinned).length;
          order.splice(pinnedCount, 0, id);
        }
        if (p.active) for (const o of order) tabs.get(o).active = o === id;
        tidy();
        return view(t);
      },
      group: async ({ tabIds, groupId, createProperties }) => {
        const ids = [tabIds].flat().sort((a, b) => at(a) - at(b));
        const windowId = groupId !== undefined ? groups.get(groupId).windowId : createProperties?.windowId ?? tabs.get(ids[0]).windowId;
        if (ids.some((id) => tabs.get(id).pinned)) throw new Error("Cannot group a pinned tab");
        const gid = groupId ?? next++;
        if (groupId === undefined) groups.set(gid, { id: gid, windowId, title: "", color: "grey", collapsed: false });
        const order = wins.get(windowId).order;
        const first = groupId === undefined ? at(ids[0]) : Math.max(...order.flatMap((o, i) => (tabs.get(o).groupId === gid ? [i] : []))) + 1;
        const before = order.slice(0, first).filter((o) => ids.includes(o)).length;
        for (const id of ids) {
          const w = wins.get(tabs.get(id).windowId);
          w.order.splice(w.order.indexOf(id), 1);
          tabs.get(id).windowId = windowId;
        }
        order.splice(first - before, 0, ...ids);
        for (const id of ids) tabs.get(id).groupId = gid;
        log.push(`group ${ids.map((id) => tabs.get(id).url).join(",")}`);
        tidy();
        return gid;
      },
      ungroup: async (idOrIds) => {
        for (const id of [idOrIds].flat()) {
          const t = tabs.get(id);
          const gid = t.groupId;
          t.groupId = -1;
          const order = wins.get(t.windowId).order;
          const members = order.flatMap((o, i) => (tabs.get(o).groupId === gid ? [i] : []));
          // Out of the middle of its group: Chrome puts it right after the group.
          if (members.some((i) => i < at(id)) && members.some((i) => i > at(id))) place(id, t.windowId, Math.max(...members));
          log.push(`ungroup ${t.url}`);
        }
        tidy();
      },
    },
    tabGroups: {
      query: async () => [...groups.values()].map((g) => ({ ...g })),
      get: async (id) => ({ ...groups.get(id) }),
      update: async (id, p) => Object.assign(groups.get(id), p),
      move: async (id, { index }) => {
        const g = groups.get(id);
        const order = wins.get(g.windowId).order;
        const members = order.filter((o) => tabs.get(o).groupId === id);
        for (const m of members) order.splice(order.indexOf(m), 1);
        order.splice(Math.min(index, order.length), 0, ...members);
      },
    },
  };
  /**
   * Lay out a browser: per window, tabs as [url, group key or null, pinned?, active?]; groups by
   * key ({ title, color, collapsed }).
   */
  const setup = (layout, defs = {}) => {
    for (const row of layout) {
      const w = newWindow();
      const made = new Map();
      for (const [url, key, pinned, active] of row) {
        const t = newTab(w.id, url);
        t.pinned = !!pinned;
        t.active = !!active;
        if (key) {
          if (!made.has(key)) {
            made.set(key, next);
            groups.set(next, { id: next, windowId: w.id, ...defs[key] });
            next++;
          }
          t.groupId = made.get(key);
        }
      }
    }
  };
  /** A new tab at the end of the first window (a new window when there is none), as CDP's Target.createTarget makes it. */
  const createTab = (url) => newTab(wins.keys().next().value ?? newWindow().id, url);
  /** What the browser shows, in the words of shown() below. */
  const layout = () => [...wins.values()].map((w) => w.order.map((id) => {
    const t = tabs.get(id);
    const g = groups.get(t.groupId);
    return label(t.url, t.pinned, g ?? null);
  }));
  return { chrome, setup, log, tabs: () => [...tabs.values()], tab: (id) => tabs.get(id), createTab, removeTab: (id) => { removeTab(id); tidy(); }, layout, targetId };
}

const label = (url, pinned, g) => `${url} ${pinned ? "pinned " : ""}${g ? `${g.title}/${g.color}${g.collapsed ? "/collapsed" : ""}` : "none"}`;

/** What a person compares in a TabSnapshot: per window, url / pinned / group name+color+collapsed or none, in order. */
export function shown(snapshot) {
  return snapshot.windows.map((w) => w.tabs.map((t) => label(t.url, t.pinned, t.group === null ? null : snapshot.groups[t.group])));
}

/**
 * What the user had, for scripts/e2e-b8-restart-behavior.mjs and tab-restore.test.ts: two colored
 * groups (one collapsed), loose tabs (one between the groups), a pinned tab, and a second window
 * with a group of its own. Each window shows one tab.
 */
export const SEED = {
  layout: [
    [["https://mail.example/", null, true], ["https://a.example/1", "work"], ["https://a.example/2", "work", false, true],
      ["https://loose.example/x", null], ["https://b.example/1", "res"], ["https://loose.example/y", null]],
    [["https://loose.example/z", null, false, true], ["https://c.example/1", "other"]],
  ],
  groups: { work: { title: "工作", color: "red", collapsed: false }, res: { title: "资料", color: "blue", collapsed: true }, other: { title: "其他窗口", color: "green", collapsed: false } },
};

/** SEED as a version-1 TabSnapshot (titles as fakeChrome gives them: the URL). */
export function seedSnapshot() {
  const keys = Object.keys(SEED.groups);
  return {
    version: 1, takenAt: "2026-12-31T04:00:00.000Z", browser: "19901",
    groups: keys.map((k) => SEED.groups[k]),
    windows: SEED.layout.map((row, i) => ({
      type: "normal", state: "normal", focused: i === 0,
      tabs: row.map(([url, key, pinned, active]) => ({ url, title: url, pinned: !!pinned, active: !!active, group: key ? keys.indexOf(key) : null })),
    })),
  };
}
