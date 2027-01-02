/**
 * Batch 8 items 4 and 7, B8r8 F-8: the extension's reconcile (extension/sw.js) puts a browser back
 * as a snapshot shows, adding only: it opens the snapshot's windows, tabs and groups as new ones,
 * checks them, and only then closes the tabs that were open before. When anything fails it closes
 * what it opened and leaves the tabs that were open before as they were. It runs here against a
 * model of Chrome's tab strip with Chrome's rules: groups are contiguous, a tab moved between two
 * tabs of a group joins it, pinned tabs come first and take no group, a new tab opens at the end.
 */

import { before, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { TabSnapshot } from "@ma-browser/shared";

type FakeChrome = { chrome: unknown; setup(layout: Array<Array<[string, string | null, boolean?, boolean?]>>, defs?: Record<string, { title: string; color: string; collapsed: boolean }>): void; log: string[]; tabs(): Array<{ id: number }> };
type Model = { fakeChrome(): FakeChrome; shown(s: Pick<TabSnapshot, "windows" | "groups">): string[][]; seedSnapshot(): TabSnapshot };
// The same model of Chrome the stand-in browser (scripts/lib/fake-browser.mjs) serves.
let fakeChrome: Model["fakeChrome"];
let shown: Model["shown"];

type Api = { snapshot(): Promise<Pick<TabSnapshot, "windows" | "groups">>; reconcile(s: TabSnapshot): Promise<{ targets: Array<Array<string | null>>; windowsCreated: number; created: number; grouped: number; closed: number }> };
let api: Api;

before(async () => {
  let seedSnapshot: Model["seedSnapshot"];
  ({ fakeChrome, shown, seedSnapshot } = (await import(pathToFileURL(fileURLToPath(new URL("../../../../scripts/lib/fake-chrome.mjs", import.meta.url))).href)) as Model);
  SNAPSHOT = seedSnapshot();
  (globalThis as { chrome?: unknown }).chrome = fakeChrome().chrome;
  await import(pathToFileURL(fileURLToPath(new URL("../../extension/sw.js", import.meta.url))).href);
  api = (globalThis as unknown as { maTabGroups: Api }).maTabGroups;
});

// What the user had (scripts/lib/fake-chrome.mjs SEED, as the stand-in browser starts with it).
let SNAPSHOT: TabSnapshot;

/** Everything a snapshot records of the browser, windows and tabs in order, without target IDs. */
async function state(): Promise<string> {
  const s = await api.snapshot();
  return JSON.stringify({ groups: s.groups, windows: s.windows.map((w) => ({ ...w, tabs: w.tabs.map(({ targetId: _t, ...t }) => t) })) });
}

/** Chrome's tabs.create refusing the `n`-th call (counted from 1), after `before` runs. */
function refuseCreate(f: FakeChrome, n: number, before?: () => Promise<void>): void {
  const chrome = f.chrome as { tabs: { create(p: { url: string }): Promise<unknown> } };
  const create = chrome.tabs.create;
  let calls = 0;
  chrome.tabs.create = async (p) => {
    if (++calls === n) {
      await before?.();
      throw new Error("I'm sorry. I'm afraid I can't do that.");
    }
    return create(p);
  };
}

const use = (f: FakeChrome) => { (globalThis as { chrome?: unknown }).chrome = f.chrome; };

test("restore rebuilds a fresh browser as the snapshot shows: tabs in no group stay in none, colors come back", async () => {
  const f = fakeChrome();
  f.setup([[["about:blank", null]]]);
  use(f);
  const result = await api.reconcile(SNAPSHOT);
  assert.deepEqual(shown(await api.snapshot()), shown(SNAPSHOT), f.log.join("\n"));
  assert.deepEqual([result.windowsCreated, result.created, result.grouped, result.closed], [2, 8, 3, 1], "the startup about:blank goes last");
  assert.deepEqual(result.targets.map((row) => row.length), [6, 2], "a target for every snapshot tab");
  const active = (await api.snapshot()).windows.map((w) => w.tabs.findIndex((t) => t.active));
  assert.deepEqual(active, [2, 0], "each window shows the tab it showed");
});

test("restore repairs a browser that grouped the user's loose tabs (the v0.14.6 deploy) by opening new tabs, moving none", async () => {
  const f = fakeChrome();
  // As reopened with `open`: everything in the agent's "omega" group, a stale tab, the
  // second window's tabs in the first, and Chrome's own restore of group 资料 intact.
  f.setup([
    [["https://mail.example/", "omega"], ["https://loose.example/x", "omega"], ["https://a.example/1", "omega"],
      ["https://stale.example/", null], ["https://b.example/1", "res"], ["https://a.example/2", "omega"],
      ["https://loose.example/y", "omega"], ["https://loose.example/z", "omega"], ["https://c.example/1", null]],
  ], { omega: { title: "omega", color: "cyan", collapsed: false }, res: { title: "资料", color: "blue", collapsed: true } });
  use(f);
  const original = new Set(f.tabs().map((t) => t.id));
  const chrome = f.chrome as { tabs: { move(id: number, p: object): Promise<void>; ungroup(ids: number | number[]): Promise<void> } };
  const touched: number[] = [];
  for (const name of ["move", "ungroup"] as const) {
    const real = chrome.tabs[name] as (...a: unknown[]) => Promise<void>;
    (chrome.tabs as Record<string, unknown>)[name] = async (id: number | number[], ...rest: unknown[]) => { touched.push(...[id].flat()); return real(id, ...rest); };
  }
  const result = await api.reconcile(SNAPSHOT);
  assert.deepEqual(shown(await api.snapshot()), shown(SNAPSHOT), f.log.join("\n"));
  assert.deepEqual(touched.filter((id) => original.has(id)), [], "no tab that was open before is moved or ungrouped");
  assert.deepEqual(f.tabs().filter((t) => original.has(t.id)), [], "every tab that was open before is closed");
  assert.deepEqual([result.created, result.closed], [8, 9]);
});

test("restore twice gives the same browser; the second opens it anew and closes the first's tabs", async () => {
  const f = fakeChrome();
  use(f);
  f.setup([[["about:blank", null]]]);
  await api.reconcile(SNAPSHOT);
  const once = await state();
  const result = await api.reconcile(SNAPSHOT);
  assert.equal(await state(), once);
  assert.deepEqual([result.created, result.closed], [8, 8]);
});

// What the browser has before each failing restore (B8r8 RB2): 3 windows, 7 tabs, a pinned tab,
// a collapsed group, a group in the second window, a window of one tab, and each window's active tab.
const RB = (f: FakeChrome) => f.setup([
  [["https://u.example/p1", null, true], ["https://u.example/g1", "team"], ["https://u.example/g2", "team"], ["https://u.example/l1", null, false, true]],
  [["https://u.example/w2g", "solo", false, true], ["https://u.example/w2l", null]],
  [["https://u.example/solo", null, false, true]],
], { team: { title: "Team", color: "red", collapsed: true }, solo: { title: "SoloGrp", color: "green", collapsed: false } });

// B8r8 RB1: Chrome refuses the third tab restore opens. The two opened are closed; nothing else changes.
test("RB1: a refusal after two new tabs closes those two, and the browser is as it was", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const before = await state();
  refuseCreate(f, 2);
  await assert.rejects(api.reconcile(SNAPSHOT), (err: Error) => {
    assert.match(err.message, /afraid I can't do that.*had opened 2 tab\(s\); all 2 are gone again; the tabs that were open before were not touched/);
    assert.doesNotMatch(err.message, /nothing was changed/);
    return true;
  });
  assert.equal(await state(), before);
});

// B8r8 RB2: the refusal comes in the second window, after a whole new window with a pinned tab,
// groups and an active tab. The old code had moved the user's tabs there and lost their pinning,
// groups, the one-tab window and the active tab.
test("RB2: a refusal in the second new window leaves every window, pinning, group and active tab as it was", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const before = await state();
  refuseCreate(f, 6);
  await assert.rejects(api.reconcile(SNAPSHOT), /had opened 7 tab\(s\); all 7 are gone again/);
  assert.equal(await state(), before);
});

// B8r8 RB3: one of the new tabs is closed by someone else before the refusal. Each of the others is
// still closed and checked; the one that is gone counts as gone, none is left behind.
test("RB3: a new tab closed early by someone else does not keep the others open", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const before = await state();
  const original = new Set(f.tabs().map((t) => t.id));
  const gone = f as FakeChrome & { removeTab(id: number): void };
  refuseCreate(f, 4, async () => { gone.removeTab(f.tabs().find((t) => !original.has(t.id))!.id); });
  await assert.rejects(api.reconcile(SNAPSHOT), /had opened 4 tab\(s\); all 4 are gone again/);
  assert.equal(await state(), before);
});

test("a new tab restore cannot close is named, and the error does not claim the browser is as it was", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const chrome = f.chrome as { tabs: { remove(id: number | number[]): Promise<void> } };
  const remove = chrome.tabs.remove;
  let stuck = 0;
  chrome.tabs.remove = async (id) => {
    if (!stuck) { stuck = [id].flat()[0]; throw new Error("tab is being dragged"); }
    return remove(id);
  };
  refuseCreate(f, 3);
  await assert.rejects(api.reconcile(SNAPSHOT), (err: Error) => {
    assert.match(err.message, /had opened 3 tab\(s\); 2 are gone again, 1 could not be closed \(Chrome tab IDs \d+\)/);
    return true;
  });
  assert.ok(f.tabs().some((t) => t.id === stuck), "the tab it could not close is still there, as the error says");
});

test("new windows that do not match the snapshot are closed again before any tab that was open before", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const before = await state();
  // A Chrome that ignores the group's color.
  const chrome = f.chrome as { tabGroups: { update(id: number, p: { color?: string }): Promise<unknown> } };
  const update = chrome.tabGroups.update;
  chrome.tabGroups.update = (id, p) => update(id, { ...p, color: p.color && "grey" });
  await assert.rejects(api.reconcile(SNAPSHOT), /do not match the snapshot: group "工作" is "工作"\/grey.*all 8 are gone again/);
  assert.equal(await state(), before);
});

test("a tab that was open before and will not close is named with what restore did", async () => {
  const f = fakeChrome();
  RB(f);
  use(f);
  const original = new Set(f.tabs().map((t) => t.id));
  const chrome = f.chrome as { tabs: { remove(id: number | number[]): Promise<void> } };
  const remove = chrome.tabs.remove;
  let closed = 0;
  chrome.tabs.remove = async (id) => {
    if ([id].flat().some((x) => original.has(x)) && ++closed === 3) throw new Error("tab is being dragged");
    return remove(id);
  };
  await assert.rejects(api.reconcile(SNAPSHOT), /opened the snapshot's 8 tab\(s\) in 2 new window\(s\) and checked them, then closing a tab that was open before failed \(tab is being dragged\): 2 of the 7 were closed, 5 are still open: /);
  assert.deepEqual(shown(await api.snapshot()).slice(-2), shown(SNAPSHOT), "the restored windows stay");
});
