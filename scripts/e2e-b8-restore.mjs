#!/usr/bin/env node
// Batch 8: the user's tabs come back as they were.
//   item 3  tab snapshot records windows, order, groups (name, color, collapsed),
//           tabs in no group and pinned tabs; mode restart saves one first
//   item 5  mode restart rebuilds the browser from it and compares: no difference
//   item 4  after SIGTERM and a fresh start, tab restore rebuilds it: the tabs in
//           no group stay in none, the colors come back; the restored tabs belong
//           to no agent session (its expiry closes none of them)
//   item 8  a group the agent made goes away when it releases its tabs, and out of
//           Chrome's saved tab groups; the user's own group stays
// The layout is made and read with chrome.* through an observer connection, as the
// user's own clicks would, never through the daemon under test. CLI and MCP.
// Usage: [E2E_HEADED=1] node scripts/e2e-b8-restore.mjs [dist]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assert, connectSpy, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { savedGroupTitles } from "./lib/saved-tab-groups.mjs";
import { ownGroup, useOwnTmpdir, useTestGuard } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();
// Chromium keeps org.chromium.Chromium.* folders in TMPDIR, and item 4 ends it with SIGTERM.
useOwnTmpdir();
// Refuses and records any connection to the user's browsers' ports and any use of the real
// systemctl, and drops XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS; the last check fails on one.
const guardClean = await useTestGuard();

/** Per window, left to right: "path [pinned] group/color[/collapsed] | none", read with chrome.* directly. */
const LAYOUT = `(async () => {
  const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]));
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
  return wins.map((w) => w.tabs.sort((a, b) => a.index - b.index).map((t) => {
    const g = groups.get(t.groupId);
    const url = (t.url || t.pendingUrl).replace(/^https?:\\/\\/[^/]+/, "");
    return url + (t.pinned ? " pinned" : "") + " " + (g ? g.title + "/" + g.color + (g.collapsed ? "/collapsed" : "") : "none");
  })).sort((a, b) => b.length - a.length);
})()`;

await runBatch4(async (h) => {
  const u = (p) => `${h.origin}/b8/${p}`;
  const layout = () => h.spy.inExtension(LAYOUT);
  const [cli, mcp] = await h.surfaces("b8");
  const pid = () => readFileSync(join(h.home, "browser", "browser-pid"), "utf8").trim();
  /** The observer follows the browser across a restart. */
  const respy = async () => {
    h.spy.close();
    for (let i = 0; i < 50; i++) {
      try { h.spy = await connectSpy(Number(readFileSync(join(h.home, "browser", "cdp-port"), "utf8"))); return; } catch { await sleep(200); }
    }
    throw new Error("could not connect to the restarted browser");
  };

  // What the user has: a pinned tab, two colored groups (one collapsed), three tabs in
  // no group (one between the groups), and a second window with a group of its own.
  await h.spy.inExtension(`(async () => {
    const [w] = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
    const blank = w.tabs.map((t) => t.id);
    const mk = (url, windowId = w.id) => chrome.tabs.create({ windowId, url, active: false });
    const pin = await mk(${JSON.stringify(u("mail"))});
    await chrome.tabs.update(pin.id, { pinned: true });
    const a1 = await mk(${JSON.stringify(u("a1"))}), a2 = await mk(${JSON.stringify(u("a2"))});
    await mk(${JSON.stringify(u("loose-x"))});
    const b1 = await mk(${JSON.stringify(u("b1"))});
    await mk(${JSON.stringify(u("loose-y"))});
    const g1 = await chrome.tabs.group({ tabIds: [a1.id, a2.id] });
    await chrome.tabGroups.update(g1, { title: "工作", color: "red" });
    const g2 = await chrome.tabs.group({ tabIds: [b1.id] });
    await chrome.tabGroups.update(g2, { title: "资料", color: "blue", collapsed: true });
    await chrome.tabs.remove(blank);
    const w2 = await chrome.windows.create({ url: ${JSON.stringify(u("loose-z"))}, focused: false });
    const c1 = await mk(${JSON.stringify(u("c1"))}, w2.id);
    const g3 = await chrome.tabs.group({ tabIds: [c1.id], createProperties: { windowId: w2.id } });
    await chrome.tabGroups.update(g3, { title: "其他窗口", color: "green" });
  })()`);
  const expected = [
    ["/b8/mail pinned none", "/b8/a1 工作/red", "/b8/a2 工作/red", "/b8/loose-x none", "/b8/b1 资料/blue/collapsed", "/b8/loose-y none"],
    ["/b8/loose-z none", "/b8/c1 其他窗口/green"],
  ];
  assert.deepEqual(await layout(), expected, "the user's layout is in place");

  let saved;
  await h.check("item 3 (CLI and MCP): tab snapshot records windows, order, groups, tabs in no group and pinned tabs", async () => {
    const viaCli = await cli.raw(["tab", "snapshot"]);
    const viaMcp = await mcp.call("tab_snapshot", {});
    for (const r of [viaCli, viaMcp]) {
      assert.equal(r.success, true, JSON.stringify(r));
      assert.deepEqual(r.snapshotCounts, { windows: 2, tabs: 8, groups: 3 });
      assert.ok(r.snapshotFile.startsWith(join(h.home, "backups", "")), r.snapshotFile);
    }
    saved = viaCli.snapshotFile;
    const snap = JSON.parse(readFileSync(saved, "utf8"));
    const main = snap.windows.find((w) => w.tabs.length === 6);
    assert.deepEqual(main.tabs.map((t) => [t.url.replace(h.origin, ""), t.pinned, t.group === null ? null : snap.groups[t.group].title]), [
      ["/b8/mail", true, null], ["/b8/a1", false, "工作"], ["/b8/a2", false, "工作"], ["/b8/loose-x", false, null], ["/b8/b1", false, "资料"], ["/b8/loose-y", false, null],
    ]);
    assert.deepEqual(snap.groups.map((g) => [g.title, g.color, g.collapsed]).sort(), [["其他窗口", "green", false], ["工作", "red", false], ["资料", "blue", true]]);
    console.log(`  ${saved}: ${main.tabs.length} + ${snap.windows.length - 1} window(s), groups ${snap.groups.map((g) => `${g.title}/${g.color}`).join(", ")}`);
  });

  await h.check("items 3 and 5: mode restart saves a snapshot first, restarts, puts everything back and reports no difference", async () => {
    const before = pid();
    const r = await cli.raw(["mode", "restart"]);
    assert.equal(r.restarted, true, JSON.stringify(r));
    assert.notEqual(pid(), before, "a new browser process");
    await respy();
    assert.ok(existsSync(r.snapshotBefore) && existsSync(r.snapshotAfter), JSON.stringify(r));
    assert.ok(readFileSync(r.snapshotBefore, "utf8").includes("/b8/loose-x"));
    assert.deepEqual(r.restartReport.differences, [], JSON.stringify(r.restartReport));
    assert.equal(r.restartReport.identical, true);
    assert.ok(r.restartReport.pageState.length >= 1, "page state is listed apart");
    assert.deepEqual(await layout(), expected);
    console.log(`  pid ${before} -> ${pid()}; report: ${JSON.stringify(r.restartReport.counts)}, ${r.restartReport.differences.length} differences`);
  });

  await h.check("item 4 (MCP): after SIGTERM and a fresh browser, tab restore rebuilds the layout; the restored tabs are no session's", async () => {
    await h.stopDaemon();
    // Only this run's browser: the pid leads its own process group and its command line names
    // this run's home (its profile). A pid that passed to another process is never signalled.
    const browser = Number(pid());
    const stat = readFileSync(`/proc/${browser}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
    assert.ok(Number(stat[2]) === browser && ownGroup(browser, h.home), `pid ${browser} is not this run's browser leading its own group (group ${stat[2]}, every process of it naming ${h.home}: ${ownGroup(browser, h.home)}); not ended`);
    process.kill(-browser, "SIGTERM");
    for (let i = 0; i < 50; i++) { try { process.kill(Number(pid()), 0); await sleep(100); } catch { break; } }
    // A browser that does not restore its session: only the restore command brings the tabs back.
    await h.startDaemon({ MA_BROWSER_RESTORE_SESSION: "0", BB_SESSION_IDLE_HOURS: String(8 / 3600) });
    await respy();
    const restorer = await h.surface("MCP", "b8-restorer");
    // Chromium reopens pinned tabs at startup even so; groups and the rest are gone.
    const fresh = (await layout()).flat();
    assert.ok(fresh.length < 8 && fresh.every((l) => l.endsWith(" none")), `a fresh browser: ${fresh}`);
    const r = await restorer.call("tab_snapshot", { command: "restore", file: saved });
    assert.deepEqual(r.snapshotReport.differences, [], JSON.stringify(r.snapshotReport));
    assert.deepEqual(await layout(), expected, "groups, colors, tabs in no group, pinned tab, second window");
    console.log(`  restored: ${JSON.stringify(r.restored)}`);
    await restorer.close();
    // The restoring session expires (8 s); a tab it had opened would close with it.
    const t0 = Date.now();
    while (Date.now() - t0 < 14_000) {
      await cli.raw(["tab", "list"]); // another session stays active
      await sleep(1000);
    }
    assert.deepEqual(await layout(), expected, "nothing closed when the restoring session expired");
  });

  await h.check("item 8: the agent's group goes away (and out of saved tab groups) when it releases its tabs; the user's stays", async () => {
    const agent = await h.surface("CLI", "b8-agent");
    const tabs = [await agent.call("open", { url: u("agent-1"), group: "B8AGENTGROUP" }), await agent.call("open", { url: u("agent-2"), group: "B8AGENTGROUP" })];
    await h.spy.inExtension(`(async () => {
      const t = await chrome.tabs.create({ url: ${JSON.stringify(u("user-own"))}, active: false });
      const g = await chrome.tabs.group({ tabIds: [t.id] });
      await chrome.tabGroups.update(g, { title: "B8USERGROUP", color: "purple" });
    })()`);
    const titles = async () => (await h.spy.inExtension("chrome.tabGroups.query({})")).map((g) => g.title).sort();
    assert.deepEqual((await titles()).filter((t) => t.startsWith("B8")), ["B8AGENTGROUP", "B8USERGROUP"]);
    const profile = join(h.home, "browser", "profile");
    for (let i = 0; i < 50 && savedGroupTitles(profile, ["B8AGENTGROUP"]).length === 0; i++) await sleep(100);
    assert.deepEqual(savedGroupTitles(profile, ["B8AGENTGROUP", "B8USERGROUP"]), ["B8AGENTGROUP", "B8USERGROUP"], "control: Chrome saves every open group");
    for (const t of tabs) assert.equal((await agent.call("tab_release", { tab: t.tab })).released, true);
    assert.deepEqual((await titles()).filter((t) => t.startsWith("B8")), ["B8USERGROUP"], "the agent's group is gone");
    for (let i = 0; i < 50 && savedGroupTitles(profile, ["B8AGENTGROUP"]).length; i++) await sleep(100);
    assert.deepEqual(savedGroupTitles(profile, ["B8AGENTGROUP", "B8USERGROUP"]), ["B8USERGROUP"], "and no longer among the saved tab groups");
    const pages = (await layout()).flat();
    assert.ok(pages.includes("/b8/agent-1 none") && pages.includes("/b8/agent-2 none"), `released tabs stay open, in no group: ${pages}`);
  });

  await h.check("no process of this run connected to the user's browsers' ports or ran the real systemctl (scripts/lib/test-guard.mjs)", () => guardClean());
}, { ownBrowser: true });
