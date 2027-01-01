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

type FakeChrome = { chrome: unknown; setup(layout: Array<Array<[string, string | null, boolean?]>>, defs?: Record<string, { title: string; color: string; collapsed: boolean }>): void; log: string[] };
type Model = { fakeChrome(): FakeChrome; shown(s: Pick<TabSnapshot, "windows" | "groups">): string[][] };
// The same model of Chrome the stand-in browser (scripts/lib/fake-browser.mjs) serves.
let fakeChrome: Model["fakeChrome"];
let shown: Model["shown"];

type Api = { snapshot(): Promise<Pick<TabSnapshot, "windows" | "groups">>; reconcile(s: TabSnapshot): Promise<{ targets: Array<Array<string | null>>; closed: number }> };
let api: Api;

before(async () => {
  ({ fakeChrome, shown } = (await import(pathToFileURL(fileURLToPath(new URL("../../../../scripts/lib/fake-chrome.mjs", import.meta.url))).href)) as Model);
  (globalThis as { chrome?: unknown }).chrome = fakeChrome().chrome;
  await import(pathToFileURL(fileURLToPath(new URL("../../extension/sw.js", import.meta.url))).href);
  api = (globalThis as unknown as { maTabGroups: Api }).maTabGroups;
});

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
