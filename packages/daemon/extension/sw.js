// The daemon calls maTabGroups with Runtime.evaluate on this service worker
// (packages/daemon/src/tab-groups.ts): CDP itself has no tab-group commands.

/** Chrome's tab ID of a CDP target. getTargets() attaches to nothing, so no "is debugging" bar shows. */
async function tabOf(targetId) {
  const target = (await chrome.debugger.getTargets()).find((t) => t.id === targetId);
  if (target?.tabId === undefined) throw new Error("no tab for target " + targetId);
  return chrome.tabs.get(target.tabId);
}

globalThis.maTabGroups = {
  /**
   * Put a tab into the group titled `title`, creating the group if there is
   * none. A group in the tab's own window wins over one in another window.
   * Titles are compared here: chrome.tabGroups.query({title}) takes patterns.
   */
  async add(targetId, title, color) {
    const tab = await tabOf(targetId);
    const same = (await chrome.tabGroups.query({})).filter((g) => g.title === title);
    const group = same.find((g) => g.windowId === tab.windowId) ?? same[0];
    const groupId = await chrome.tabs.group(group
      ? { tabIds: [tab.id], groupId: group.id }
      : { tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    if (!group) await chrome.tabGroups.update(groupId, { title, color });
    return { groupId, reused: !!group };
  },
  async list() {
    const groups = await chrome.tabGroups.query({});
    return Promise.all(groups.map(async (g) => ({
      id: g.id, title: g.title, color: g.color, windowId: g.windowId,
      tabs: (await chrome.tabs.query({ groupId: g.id })).length,
    })));
  },
  /** Take the tab out of its group when that is one of `groupIds` (groups the daemon made). */
  async ungroup(targetId, groupIds) {
    const tab = await tabOf(targetId);
    if (!groupIds.includes(tab.groupId)) return false;
    await chrome.tabs.ungroup(tab.id);
    return true;
  },
  snapshot,
  reconcile,
};

const WINDOW_TYPES = ["normal", "popup"];
const urlOf = (t) => t.url || t.pendingUrl || "";

/** Chrome tab ID -> CDP target ID. */
async function targetIds() {
  return new Map((await chrome.debugger.getTargets()).filter((t) => t.tabId !== undefined).map((t) => [t.tabId, t.id]));
}

/**
 * What the browser shows: windows in order, their tabs left to right with
 * URL, title, pinned, active and group (an index into `groups`, or null),
 * and each group's title, color and collapsed state. Format: TabSnapshot in
 * packages/shared/src/tab-snapshot.ts.
 */
async function snapshot() {
  const ids = await targetIds();
  const byId = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]));
  const groups = [];
  const index = new Map();
  const windows = (await chrome.windows.getAll({ populate: true, windowTypes: WINDOW_TYPES })).map((w) => ({
    type: w.type,
    state: w.state,
    focused: w.focused,
    tabs: w.tabs.sort((a, b) => a.index - b.index).map((t) => {
      if (t.groupId !== -1 && !index.has(t.groupId)) {
        const g = byId.get(t.groupId);
        index.set(t.groupId, groups.length);
        groups.push({ title: g?.title ?? "", color: g?.color ?? "grey", collapsed: !!g?.collapsed });
      }
      return { url: urlOf(t), title: t.title ?? "", pinned: t.pinned, active: t.active, group: t.groupId === -1 ? null : index.get(t.groupId), targetId: ids.get(t.id) };
    }),
  }));
  return { windows, groups };
}

/**
 * Make the browser show `snap`: the same windows, the same tabs in the same
 * order, pinned as they were, the same groups with their names, colors and
 * collapsed state, and every other tab in no group. Tabs already open with a
 * snapshot URL are kept (so Chrome's own session restore loses nothing),
 * missing ones are created, and tabs the snapshot does not have are closed.
 * Groups that already match are left alone. Returns the target ID of each
 * snapshot tab, window by window, and what it changed.
 */
async function reconcile(snap) {
  const done = { created: 0, closed: 0, windowsCreated: 0, grouped: 0, ungrouped: 0, moved: 0 };
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: WINDOW_TYPES });
  const all = wins.flatMap((w) => w.tabs);
  const taken = new Set();

  // 1. Pair windows by shared URLs; a snapshot window left over takes a window
  //    still free (the startup window), else a new one.
  const free = new Map(wins.map((w) => [w.id, w]));
  const winFor = snap.windows.map((sw) => {
    const urls = new Set(sw.tabs.map((t) => t.url));
    let best = null;
    let score = 0;
    for (const w of free.values()) {
      const s = w.tabs.filter((t) => urls.has(urlOf(t))).length;
      if (s > score) [best, score] = [w, s];
    }
    best ??= [...free.values()].find((w) => w.type === sw.type) ?? null;
    if (best) free.delete(best.id);
    return best?.id ?? null;
  });

  // 2. A tab for every snapshot tab: one already showing its URL (in its window first), else a new one.
  //    Nothing is closed yet, so when Chrome refuses one, the tabs opened and moved so far are put
  //    back and the browser shows what it showed before.
  const placed = [];
  const opened = [];
  const movedFrom = [];
  try {
    for (const [i, sw] of snap.windows.entries()) {
      const ids = [];
      for (const st of sw.tabs) {
        if (winFor[i] === null) {
          const w = await chrome.windows.create({ url: st.url, focused: false, type: sw.type === "popup" ? "popup" : "normal" });
          winFor[i] = w.id;
          opened.push(w.tabs[0].id);
          done.windowsCreated++;
          done.created++;
          ids.push(w.tabs[0].id);
          taken.add(w.tabs[0].id);
          continue;
        }
        let tab = all.find((t) => !taken.has(t.id) && t.windowId === winFor[i] && urlOf(t) === st.url)
          ?? all.find((t) => !taken.has(t.id) && urlOf(t) === st.url);
        if (tab && tab.windowId !== winFor[i]) {
          const { windowId, index } = await chrome.tabs.get(tab.id);
          await chrome.tabs.move(tab.id, { windowId: winFor[i], index: -1 });
          movedFrom.push({ id: tab.id, windowId, index });
          done.moved++;
        }
        if (!tab) {
          tab = await chrome.tabs.create({ windowId: winFor[i], url: st.url, active: false });
          opened.push(tab.id);
          done.created++;
        }
        taken.add(tab.id);
        ids.push(tab.id);
      }
      placed.push(ids);
    }
  } catch (err) {
    if (opened.length) await chrome.tabs.remove(opened).catch(() => {});
    for (const { id, windowId, index } of movedFrom.reverse()) await chrome.tabs.move(id, { windowId, index }).catch(() => {});
    throw new Error(`${err?.message ?? err} (nothing was changed: the ${opened.length} tab(s) opened for the snapshot were closed again)`);
  }

  // 3. Close what the snapshot does not have (after creating, so no window empties early).
  const extra = (await chrome.windows.getAll({ populate: true, windowTypes: WINDOW_TYPES })).flatMap((w) => w.tabs).filter((t) => !taken.has(t.id));
  if (extra.length) {
    await chrome.tabs.remove(extra.map((t) => t.id));
    done.closed += extra.length;
  }

  // 4. Pinned first: pinning moves a tab into the pinned area, and pinned tabs take no group.
  for (const [i, sw] of snap.windows.entries()) {
    for (const [j, st] of sw.tabs.entries()) {
      const t = await chrome.tabs.get(placed[i][j]);
      if (t.pinned !== st.pinned) await chrome.tabs.update(t.id, { pinned: st.pinned });
    }
  }

  // 5. Groups: tabs that belong in none leave theirs; each snapshot group gets
  //    its tabs, reusing a group that holds exactly them.
  const loose = [];
  for (const [i, sw] of snap.windows.entries()) {
    for (const [j, st] of sw.tabs.entries()) {
      if (st.group === null && (await chrome.tabs.get(placed[i][j])).groupId !== -1) loose.push(placed[i][j]);
    }
  }
  if (loose.length) {
    await chrome.tabs.ungroup(loose);
    done.ungrouped += loose.length;
  }
  const groupIds = new Map();
  for (const [g, sg] of snap.groups.entries()) {
    const at = snap.windows.findIndex((sw) => sw.tabs.some((t) => t.group === g));
    if (at < 0) continue;
    const tabIds = snap.windows[at].tabs.flatMap((t, j) => (t.group === g ? [placed[at][j]] : []));
    const current = new Set(await Promise.all(tabIds.map(async (id) => (await chrome.tabs.get(id)).groupId)));
    const [only] = current;
    let gid = current.size === 1 && only !== -1 && (await chrome.tabs.query({ groupId: only })).length === tabIds.length ? only : null;
    if (gid === null) {
      gid = await chrome.tabs.group({ tabIds, createProperties: { windowId: winFor[at] } });
      done.grouped++;
    }
    groupIds.set(g, gid);
    const now = await chrome.tabGroups.get(gid);
    if (now.title !== sg.title || now.color !== sg.color) await chrome.tabGroups.update(gid, { title: sg.title, color: sg.color });
  }

  // 6. Order, left to right: each loose tab or whole group goes to the next
  //    position. Everything left of it is final and groups are contiguous, so
  //    a loose tab never lands inside a group and joins it.
  for (const [i, sw] of snap.windows.entries()) {
    let pos = 0;
    const seen = new Set();
    for (const [j, st] of sw.tabs.entries()) {
      const id = placed[i][j];
      if (st.group === null) {
        if ((await chrome.tabs.get(id)).index !== pos) await chrome.tabs.move(id, { index: pos });
        pos++;
        continue;
      }
      if (seen.has(st.group)) continue;
      seen.add(st.group);
      const gid = groupIds.get(st.group);
      const members = sw.tabs.flatMap((t, k) => (t.group === st.group ? [placed[i][k]] : []));
      if ((await chrome.tabs.get(members[0])).index !== pos) await chrome.tabGroups.move(gid, { index: pos });
      for (const [k, mid] of members.entries()) {
        if ((await chrome.tabs.get(mid)).index !== pos + k) await chrome.tabs.move(mid, { index: pos + k });
      }
      pos += members.length;
    }
  }

  // 7. The tab each window showed, then collapse (Chrome opens a group whose tab becomes active).
  for (const [i, sw] of snap.windows.entries()) {
    const j = sw.tabs.findIndex((t) => t.active);
    if (j >= 0 && !(await chrome.tabs.get(placed[i][j])).active) await chrome.tabs.update(placed[i][j], { active: true });
  }
  for (const [g, gid] of groupIds) {
    if ((await chrome.tabGroups.get(gid)).collapsed !== snap.groups[g].collapsed) await chrome.tabGroups.update(gid, { collapsed: snap.groups[g].collapsed });
  }

  const ids = await targetIds();
  return { targets: placed.map((row) => row.map((id) => ids.get(id) ?? null)), ...done };
}

// Chrome stops an idle worker after 30 s. With this listener it starts again
// whenever a tab is created, which is just before the daemon needs it.
chrome.tabs.onCreated.addListener(() => {});
