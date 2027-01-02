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
type Model = { fakeChrome(): FakeChrome; shown(s: Pick<TabSnapshot, "windows" | "groups">): string[][]; seedSnapshot(): TabSnapshot };
// The same model of Chrome the stand-in browser (scripts/lib/fake-browser.mjs) serves.
let fakeChrome: Model["fakeChrome"];
let shown: Model["shown"];

type Api = { snapshot(): Promise<Pick<TabSnapshot, "windows" | "groups">>; reconcile(s: TabSnapshot): Promise<{ targets: Array<Array<string | null>>; closed: number }> };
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

// B8r7 item 4: Chrome refuses some URLs only when the tab is opened. The tabs restore opened and
// moved before that are put back, and the user's tabs stay as they were.
test("restore that Chrome refuses halfway leaves the browser as it was", async () => {
  const f = fakeChrome();
  f.setup([
    [["https://mail.example/", null, true], ["https://a.example/1", "work"], ["https://user.example/", null]],
    [["https://c.example/1", null], ["https://loose.example/x", null], ["https://user.example/2", null]],
  ], { work: { title: "工作", color: "red", collapsed: false } });
  const chrome = f.chrome as { tabs: { create(p: { url: string }): Promise<unknown> } };
  const create = chrome.tabs.create;
  chrome.tabs.create = async (p) => {
    if (p.url === "https://loose.example/y") throw new Error("I'm sorry. I'm afraid I can't do that.");
    return create(p);
  };
  (globalThis as { chrome?: unknown }).chrome = f.chrome;
  const before = shown(await api.snapshot());
  await assert.rejects(api.reconcile(SNAPSHOT), /afraid I can't do that.*nothing was changed: the 2 tab\(s\) opened/);
  assert.ok(f.log.includes("create https://a.example/2"), `it had opened tabs before the refusal:\n${f.log.join("\n")}`);
  assert.deepEqual(shown(await api.snapshot()), before, f.log.join("\n"));
});
