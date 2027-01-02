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
 * Make the browser show `snap`, in two phases, adding only.
 * Phase 1 opens every window, tab and group the snapshot has as new ones, and touches no tab that
 * was open before. Then it checks the new windows against the snapshot, tab by tab. When anything
 * fails, it closes what it opened, one tab at a time, and checks that each one is gone. Only when
 * the new windows match does phase 2 close the tabs that were open before.
 * Returns the target ID of each snapshot tab, window by window, and what it did.
 * A failure says what was done and what was undone.
 */
async function reconcile(snap) {
  const done = { windowsCreated: 0, created: 0, grouped: 0, closed: 0 };
  const before = (await chrome.windows.getAll({ populate: true, windowTypes: WINDOW_TYPES })).flatMap((w) => w.tabs.map((t) => t.id));
  const opened = [];
  const placed = [];
  const groupIds = new Map();
  try {
    // Phase 1: new windows, in them new tabs in the snapshot's order, then pinning, groups, the active tab, collapse.
    for (const sw of snap.windows) {
      const [first, ...rest] = sw.tabs;
      const w = await chrome.windows.create({ url: first.url, focused: false, type: sw.type === "popup" ? "popup" : "normal" });
      opened.push(w.tabs[0].id);
      done.windowsCreated++;
      done.created++;
      const ids = [w.tabs[0].id];
      for (const st of rest) {
        const tab = await chrome.tabs.create({ windowId: w.id, url: st.url, active: false });
        opened.push(tab.id);
        done.created++;
        ids.push(tab.id);
      }
      for (const [j, st] of sw.tabs.entries()) if (st.pinned) await chrome.tabs.update(ids[j], { pinned: true });
      for (const [g, sg] of snap.groups.entries()) {
        const tabIds = sw.tabs.flatMap((t, j) => (t.group === g ? [ids[j]] : []));
        if (!tabIds.length) continue;
        const gid = await chrome.tabs.group({ tabIds, createProperties: { windowId: w.id } });
        await chrome.tabGroups.update(gid, { title: sg.title, color: sg.color });
        groupIds.set(g, gid);
        done.grouped++;
      }
      await chrome.tabs.update(ids[sw.tabs.findIndex((t) => t.active)], { active: true });
      placed.push({ windowId: w.id, ids });
    }
    for (const [g, gid] of groupIds) if (snap.groups[g].collapsed) await chrome.tabGroups.update(gid, { collapsed: true });
    const problems = await differences(snap, placed, groupIds);
    if (problems.length) throw new Error(`the new windows do not match the snapshot: ${problems.join("; ")}`);
  } catch (err) {
    throw new Error(`${err?.message ?? err} (restore ${await undo(opened)}; the tabs that were open before were not touched)`);
  }

  // Phase 2: close the tabs that were open before, one at a time, each checked.
  const old = before.filter((id) => !opened.includes(id));
  for (const id of old) {
    try {
      await chrome.tabs.remove(id);
      if (await exists(id)) throw new Error("it is still open");
    } catch (err) {
      const left = [];
      for (const o of old) if (await exists(o)) left.push(urlOf(await chrome.tabs.get(o)));
      throw new Error(`restore opened the snapshot's ${opened.length} tab(s) in ${placed.length} new window(s) and checked them, then closing a tab that was open before failed (${err?.message ?? err}): ${done.closed} of the ${old.length} were closed, ${left.length} are still open: ${left.join(", ")}`);
    }
    done.closed++;
  }
  const ids = await targetIds();
  return { targets: placed.map((p) => p.ids.map((id) => ids.get(id) ?? null)), ...done };
}

const exists = (id) => chrome.tabs.get(id).then(() => true, () => false);

/** Close `opened`, one tab at a time, each checked; say what was opened and how much of it is gone. */
async function undo(opened) {
  const left = [];
  for (const id of [...opened].reverse()) {
    await chrome.tabs.remove(id).catch(() => {});
    if (await exists(id)) left.push(id);
  }
  return left.length
    ? `had opened ${opened.length} tab(s); ${opened.length - left.length} are gone again, ${left.length} could not be closed (Chrome tab IDs ${left.join(", ")})`
    : `had opened ${opened.length} tab(s); all ${opened.length} are gone again`;
}

/** How the new windows differ from the snapshot: per tab URL, position, pinning, group (name, color, collapsed) and the active tab. */
async function differences(snap, placed, groupIds) {
  const problems = [];
  for (const [i, sw] of snap.windows.entries()) {
    const { windowId, ids } = placed[i];
    const tabs = (await chrome.windows.getAll({ populate: true, windowTypes: WINDOW_TYPES })).find((w) => w.id === windowId)?.tabs ?? [];
    if (tabs.length !== sw.tabs.length) problems.push(`window ${i + 1} has ${tabs.length} tab(s), the snapshot ${sw.tabs.length}`);
    for (const [j, st] of sw.tabs.entries()) {
      const t = tabs.find((x) => x.id === ids[j]);
      const where = `window ${i + 1} tab ${j + 1} (${st.url})`;
      if (!t) { problems.push(`${where} is gone`); continue; }
      if (urlOf(t) !== st.url) problems.push(`${where} shows ${urlOf(t)}`);
      if (t.index !== j) problems.push(`${where} is at position ${t.index + 1}`);
      if (t.pinned !== st.pinned) problems.push(`${where} is ${t.pinned ? "" : "not "}pinned`);
      if (t.active !== st.active) problems.push(`${where} is ${t.active ? "" : "not "}the active tab`);
      const want = st.group === null ? -1 : groupIds.get(st.group);
      if (t.groupId !== want) problems.push(`${where} is in the wrong group`);
    }
  }
  for (const [g, gid] of groupIds) {
    const now = await chrome.tabGroups.get(gid);
    const sg = snap.groups[g];
    if (now.title !== sg.title || now.color !== sg.color || !!now.collapsed !== sg.collapsed) problems.push(`group ${JSON.stringify(sg.title)} is ${JSON.stringify(now.title)}/${now.color}${now.collapsed ? "/collapsed" : ""}`);
  }
  return problems;
}

// Chrome stops an idle worker after 30 s. With this listener it starts again
// whenever a tab is created, which is just before the daemon needs it.
chrome.tabs.onCreated.addListener(() => {});
