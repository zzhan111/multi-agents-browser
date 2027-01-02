import { test } from "node:test";
import assert from "node:assert/strict";
import { compareTabSnapshots, type TabSnapshot } from "../tab-snapshot.js";

const tab = (url: string, group: number | null = null, extra: Partial<TabSnapshot["windows"][0]["tabs"][0]> = {}) =>
  ({ url, title: url, pinned: false, active: false, group, ...extra });
const snap = (windows: TabSnapshot["windows"][0]["tabs"][], groups: TabSnapshot["groups"] = []): TabSnapshot => ({
  version: 1, takenAt: "2026-12-31T00:00:00.000Z", browser: "19901", groups,
  windows: windows.map((tabs) => ({ type: "normal", state: "normal", focused: false, tabs })),
});
const work = { title: "工作", color: "red", collapsed: false };

test("compare finds nothing when only the window order and page titles changed", () => {
  const before = snap([[tab("https://a/"), tab("https://b/", 0)], [tab("https://z/")]], [work]);
  const after = snap([[tab("https://z/")], [tab("https://a/", null, { title: "A (3 unread)" }), tab("https://b/", 0)]], [work]);
  const r = compareTabSnapshots(before, after);
  assert.equal(r.identical, true, r.differences.join("\n"));
  assert.ok(r.pageState.some((p) => p.includes("A (3 unread)")), "a title change is page state, listed apart");
  assert.deepEqual(r.counts, { windows: [2, 2], tabs: [3, 3], groups: [1, 1] });
});

test("compare reports a loose tab put into a group, a recolored group, order, pinning and missing tabs", () => {
  const before = snap([[tab("https://p/", null, { pinned: true }), tab("https://a/", 0), tab("https://x/"), tab("https://y/")]], [work]);
  const after = snap([[tab("https://p/"), tab("https://y/"), tab("https://a/", 0), tab("https://x/", 0), tab("https://new/")]], [{ ...work, color: "blue" }]);
  const r = compareTabSnapshots(before, after);
  assert.equal(r.identical, false);
  const text = r.differences.join("\n");
  assert.match(text, /https:\/\/x\/ 原来不在任何组，现在「工作」\(blue\)/);
  assert.match(text, /https:\/\/a\/ 原来「工作」\(red\)，现在「工作」\(blue\)/);
  assert.match(text, /https:\/\/p\/ 原来固定，现在没固定/);
  assert.match(text, /标签顺序变了/);
  assert.match(text, /多了标签 https:\/\/new\//);
  assert.doesNotMatch(text, /少了标签/);
});

test("compare reports a window that is gone and counts duplicate URLs", () => {
  const before = snap([[tab("https://a/"), tab("https://a/")], [tab("https://w/")]]);
  const after = snap([[tab("https://a/")]]);
  const r = compareTabSnapshots(before, after);
  assert.deepEqual(r.differences, ["窗口数从 2 变成 1", "窗口 1 少了标签 https://a/", "窗口 2 不见了（原有 1 个标签：https://w/）"]);
});

// B8r8 §3.1 (F-7): the 16 URLs that f761a50's restorableUrl let through, each of which emptied the
// user's tabs. The URL parser strips or rewrites each of them, so each opens under another URL.
const EXT = "ehhlhjdkkbdmhnmpmphbpkfmjbdbnckl";
const BAD_URLS = [
  "chrome://settings/ ", "chrome://set\ttings/", "chrome://set\ntings/", "chrome://settings/\r",
  "chrome://quit@settings/", "chrome://user:pass@settings/", "chrome://settings:80/", "chrome://settings/../quit",
  "file://", "file:///home/user/doc1.html ", "file:///ho\tme/user/doc1.html",
  `chrome-extension://${"a".repeat(32)}`, `chrome-extension://user@${EXT}/options.html`, `chrome-extension://${EXT}:80/options.html`,
  `chrome-extension://ehhl\thj${EXT.slice(6)}/options.html`,
  "http://127.0.0.1:8000/base-1 ", "http://127.0.0.1:8000/ba\tse-1",
];

// B8r7 §3.3: the reviewer's 18 snapshots. 9 must be refused, 2 are tab strips Chrome has, and
// 7 got through a69515f's check and then emptied or polluted the user's tabs. file: is restored
// since the allow-list widened, so its case is now valid.
test("snapshotProblems refuses every tab strip Chrome cannot have and every URL restore must not open", async () => {
  const { snapshotProblems, restorableUrl, RESTORABLE_CHROME_PAGES, NEVER_CHROME_PAGES } = await import("../tab-snapshot.js");
  assert.deepEqual(RESTORABLE_CHROME_PAGES.filter((p) => NEVER_CHROME_PAGES.includes(p)), [], "no page that ends the browser is on the list");
  type Tab = TabSnapshot["windows"][0]["tabs"][0];
  const base = (): TabSnapshot => ({
    version: 1, takenAt: "2027-01-02T00:00:00.000Z", browser: "19901", groups: [{ title: "G", color: "blue", collapsed: false }],
    windows: [{ type: "normal", state: "normal", focused: true, tabs: [
      tab("http://127.0.0.1:8000/ok-1", null, { active: true }), tab("http://127.0.0.1:8000/ok-2", 0),
    ] }],
  });
  const popup = (tabs: Tab[]) => (s: TabSnapshot) => {
    s.windows = [{ type: "popup", state: "normal", focused: true, tabs }];
    s.groups = tabs.some((t) => t.group !== null) ? s.groups : [];
  };
  const second = (url: string) => (s: TabSnapshot) => { s.windows[0].tabs[1] = tab(url, null); s.groups = []; };
  const refused: Array<[string, (s: TabSnapshot) => void, RegExp]> = [
    ["data:", second("data:text/html,hi"), /URL "data:text\/html,hi", which restore does not open/],
    ["blob:", second("blob:http://127.0.0.1:8000/0b1e"), /URL "blob:.*which restore does not open/],
    ["about:srcdoc", second("about:srcdoc"), /URL "about:srcdoc", which restore does not open/],
    ["JAVASCRIPT:", second("JAVASCRIPT:alert(1)"), /URL "JAVASCRIPT:alert\(1\)", which restore does not open/],
    ["group 0.5", (s) => { (s.windows[0].tabs[1] as { group: number }).group = 0.5; }, /names group 0\.5, which does not exist/],
    ["color magenta", (s) => { s.groups[0].color = "magenta"; }, /group 0 is not a tab group/],
    ["null tab", (s) => { (s.windows[0].tabs as unknown[])[1] = null; }, /window 1 tab 2 is not a tab: null/],
    ["type app", (s) => { s.windows[0].type = "app"; }, /window 1 has type "app"/],
    ["new_04 popup with a group", popup([tab("http://127.0.0.1:8000/ok-1", 0, { active: true })]), /is a popup with a tab in a group/],
    ["new_07 chrome://", second("chrome://"), /URL "chrome:\/\/", which restore does not open/],
    ["new_08 chrome://quit", second("chrome://quit"), /URL "chrome:\/\/quit", which restore does not open/],
    ["new_09 chrome://inducebrowsercrashforrealz", second("chrome://inducebrowsercrashforrealz"), /URL "chrome:\/\/inducebrowsercrashforrealz", which restore does not open/],
    ["new_01 unpinned before pinned", (s) => { s.windows[0].tabs[1] = tab("http://127.0.0.1:8000/ok-2", null, { pinned: true }); s.groups = []; }, /tab 2 is pinned after unpinned tab 1; pinned tabs come first/],
    ["new_02 popup with two tabs", popup([tab("http://127.0.0.1:8000/ok-1", null, { active: true }), tab("http://127.0.0.1:8000/ok-2")]), /is a popup with 2 tabs; a popup has 1/],
    ["new_06 chrome:settings", second("chrome:settings"), /URL "chrome:settings", which restore does not open/],
    ["chrome://restart", second("chrome://restart"), /URL "chrome:\/\/restart", which restore does not open/],
    ["chrome://quit/ with a path", second("chrome://quit/now"), /which restore does not open/],
    ["HTTPS:// in capitals", second("HTTPS://127.0.0.1:8000/ok-2"), /which restore does not open/],
    ["chrome-extension: without an extension ID", second("chrome-extension://options/"), /which restore does not open/],
    ...["chrome://settings/../passwords", "chrome://settings/%2e%2e/quit", "chrome://user@settings/passwords", "chrome://settings:80/passwords",
      "chrome://settings/pass words", "chrome://quit/", "chrome://restart/", "chrome://crash/", "chrome://kill/", "chrome://hang/", "chrome://quit/settings",
      "chrome://inducebrowsercrashforrealz/", "chrome://settings"].map((url): [string, (s: TabSnapshot) => void, RegExp] => [`chrome sub-page ${url}`, second(url), /which restore does not open/]),
    ["chrome://help/ opens under another URL", second("chrome://help/"), /which restore does not open/],
    ["chrome://inspect/ opens under another URL", second("chrome://inspect/"), /which restore does not open/],
    ...BAD_URLS.map((url): [string, (s: TabSnapshot) => void, RegExp] => [`B8r8 ${JSON.stringify(url)}`, second(url), /which restore does not open/]),
  ];
  const valid: Array<[string, (s: TabSnapshot) => void]> = [
    ["the base", () => {}],
    ["file:", second("file:///home/user/notes.html")],
    ["new_03 popup with one pinned tab", popup([tab("http://127.0.0.1:8000/ok-1", null, { active: true, pinned: true })])],
    ["new_05 collapsed group holding the active tab", (s) => { s.groups[0].collapsed = true; s.windows[0].tabs[0].active = false; s.windows[0].tabs[1].active = true; }],
    ["chrome://newtab/", second("chrome://newtab/")],
    ["chrome://settings/", second("chrome://settings/")],
    ["chrome://settings/passwords", second("chrome://settings/passwords")],
    ["chrome://history/ with a query", second("chrome://history/?q=camera")],
    ["chrome://settings/ with a path and a fragment", second("chrome://settings/privacy#cookies")],
    ["file:///", second("file:///")],
    ["a web page on a port, with a query and a fragment", second("http://127.0.0.1:8000/a?b=1#c")],
    ["an extension page", second("chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html")],
    ["pinned, pinned, loose", (s) => { s.windows[0].tabs = [tab("https://a/", null, { pinned: true }), tab("https://b/", null, { pinned: true }), tab("https://c/", null, { active: true })]; s.groups = []; }],
  ];
  for (const [what, change, reason] of refused) {
    const s = base();
    change(s);
    const problems = snapshotProblems(s);
    assert.ok(problems.some((p) => reason.test(p)), `${what}: ${JSON.stringify(problems)}`);
  }
  for (const [what, change] of valid) {
    const s = base();
    change(s);
    assert.deepEqual(snapshotProblems(s), [], what);
  }
  assert.equal(restorableUrl("about:blank"), true);
  assert.equal(restorableUrl("http:/127.0.0.1/"), false, "http: without // opens under another URL");
  for (const url of ["http://user@127.0.0.1/", "file://host:21/x", "chrome://settings/%2e%2e/quit", "https://a/\u0000"]) {
    assert.equal(restorableUrl(url), false, url);
  }
});
