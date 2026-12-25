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
};

// Chrome stops an idle worker after 30 s. With this listener it starts again
// whenever a tab is created, which is just before the daemon needs it.
chrome.tabs.onCreated.addListener(() => {});
