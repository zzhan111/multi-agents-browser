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
