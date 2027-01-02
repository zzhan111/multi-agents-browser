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
import "./lib/own-namespaces.mjs";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, connectSpy, HEADED as headed, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { savedGroupTitles } from "./lib/saved-tab-groups.mjs";
import { ownGroup, useOwnTmpdir, useTestGuard } from "./lib/e2e-sessions-harness.mjs";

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

  /** history.length of each /b8/ tab, by path. */
  const histories = async () => {
    const out = {};
    for (const t of await h.spy.pages()) if (t.url.includes("/b8/")) out[t.url.replace(h.origin, "")] = await h.spy.evalIn(t.targetId, "history.length");
    return out;
  };
  /** Each window's tab count and state (normal, maximized, ...), largest first. */
  const windowStates = () => h.spy.inExtension(`chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }).then((ws) => ws.sort((a, b) => b.tabs.length - a.tabs.length).map((w) => w.tabs.length + " tabs " + w.state))`);
  /** Back and forward history in one tab of each window, and the main window maximized. */
  const prepare = async () => {
    for (const t of await h.spy.pages()) {
      if (/\/b8\/(loose-x|c1)$/.test(t.url)) await h.spy.evalIn(t.targetId, `history.pushState({ n: 1 }, ""), history.pushState({ n: 2 }, ""), history.length`);
    }
    await h.spy.inExtension(`chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }).then((ws) => chrome.windows.update(ws.find((w) => w.tabs.length === 6).id, { state: "maximized" }))`).catch(() => {});
    await sleep(500);
    return { history: await histories(), windows: await windowStates() };
  };

  await h.check("items 3 and 5: mode restart saves a snapshot first, and Chrome's own session restore brings every tab back with its history and each window with its state; nothing is reopened", async () => {
    const was = await prepare();
    assert.equal(was.history["/b8/loose-x"], 3, JSON.stringify(was.history));
    const before = pid();
    const r = await cli.raw(["mode", "restart"]);
    assert.equal(r.restarted, true, JSON.stringify(r));
    assert.notEqual(pid(), before, "a new browser process");
    await respy();
    assert.ok(existsSync(r.snapshotBefore) && existsSync(r.snapshotAfter), JSON.stringify(r));
    assert.ok(readFileSync(r.snapshotBefore, "utf8").includes("/b8/loose-x"));
    assert.deepEqual(r.restartReport.differences, [], JSON.stringify(r.restartReport));
    assert.equal(r.restartReport.identical, true);
    assert.equal(r.restartReport.restoredBy, "chrome", JSON.stringify(r.restartReport));
    // Headless Chromium 158 brings every window of its own session restore back maximized (checked
    // on a bare profile); headed on Xvfb, each window keeps its state. Headless, the report must say so.
    const normals = was.windows.filter((w) => w.endsWith(" normal")).length;
    if (headed || normals === 0) {
      assert.deepEqual([r.restartReport.lost, r.restartReport.confirm], [undefined, undefined], JSON.stringify(r.restartReport));
    } else {
      assert.equal(r.restartReport.lost.length, normals, JSON.stringify(r.restartReport));
      assert.ok(r.restartReport.lost.every((l) => /^窗口 \d+ 原来是 normal，现在是 maximized$/.test(l)), JSON.stringify(r.restartReport.lost));
      assert.match(r.restartReport.confirm, /窗口的状态变了/);
    }
    assert.ok(r.restartReport.pageState.length >= 1, "page state is listed apart");
    assert.deepEqual(await layout(), expected);
    assert.deepEqual(await histories(), was.history, "every tab keeps its back and forward history");
    const states = await windowStates();
    assert.deepEqual(states, headed ? was.windows : was.windows.map((w) => w.replace(/ normal$/, " maximized")), "every window keeps its state (headless: comes back maximized, as reported)");
    console.log(`  pid ${before} -> ${pid()}; restored by ${r.restartReport.restoredBy}; history ${JSON.stringify(was.history)}; windows ${JSON.stringify(was.windows)}`);
  });

  await h.check("items 3 and 5: when Chrome's own restore misses a tab, restart reopens the tabs from the snapshot and lists the history and window state that cost", async () => {
    const was = await prepare();
    const before = pid();
    const port = Number(readFileSync(join(h.home, "browser", "cdp-port"), "utf8"));
    const restart = cli.raw(["mode", "restart"]);
    // As the new browser restores its session, close /b8/loose-y: Chrome's own restore then misses it.
    let closed = null;
    for (const deadline = Date.now() + 30_000; !closed && Date.now() < deadline; await sleep(20)) {
      if (pid() === before) continue;
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((x) => x.json(), () => []);
      const victim = list.find((t) => t.type === "page" && t.url.endsWith("/b8/loose-y"));
      if (victim && (await fetch(`http://127.0.0.1:${port}/json/close/${victim.id}`).then((x) => x.ok, () => false))) closed = victim.url;
    }
    const r = await restart;
    assert.ok(closed, "the test closed a tab Chrome had restored");
    assert.equal(r.restarted, true, JSON.stringify(r));
    await respy();
    assert.equal(r.restartReport.restoredBy, "snapshot", JSON.stringify(r.restartReport));
    assert.ok(r.restartReport.chromeDifferences.some((d) => d.includes("少了标签") && d.endsWith("/b8/loose-y")), JSON.stringify(r.restartReport));
    assert.deepEqual(r.restartReport.differences, [], "the fallback put every tab back");
    assert.match(r.restartReport.lost[0], /按快照重开了 8 个标签：它们的前进\/后退历史没有了/);
    const lostStates = was.windows.some((w) => !w.endsWith(" normal"));
    if (lostStates) assert.ok(r.restartReport.lost.some((l) => /原来是 maximized，现在是 normal/.test(l)), JSON.stringify(r.restartReport.lost));
    assert.match(r.restartReport.confirm, /请确认/);
    assert.deepEqual(await layout(), expected);
    const now = await histories();
    assert.deepEqual([now["/b8/loose-x"], now["/b8/c1"]], [1, 1], `the history is gone, as the report says: ${JSON.stringify(now)}`);
    console.log(`  closed ${closed}; restored by ${r.restartReport.restoredBy}; lost ${JSON.stringify(r.restartReport.lost)}; windows before ${JSON.stringify(was.windows)}`);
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

  await h.check("B8r6 allow-list (CLI and MCP): file: and chrome-extension: tabs are in the snapshot and come back after mode restart; a blob: tab makes mode restart refuse, naming it, and the browser stays as it was", async () => {
    const waitLayout = async (ok, what) => {
      for (let i = 0; i < 100; i++) { const l = await layout(); if (ok(l.flat())) return l; await sleep(100); }
      throw new Error(`${what}: ${JSON.stringify(await layout())}`);
    };
    const local = join(h.home, "local-notes.html");
    writeFileSync(local, "<title>local notes</title><p>a file of the user's</p>");
    const fileUrl = pathToFileURL(local).href;
    const extUrl = await h.spy.inExtension(`chrome.runtime.getURL("manifest.json")`);
    assert.match(extUrl, /^chrome-extension:\/\/[a-p]{32}\/manifest\.json$/);
    await h.spy.inExtension(`Promise.all([chrome.tabs.create({ url: ${JSON.stringify(fileUrl)}, active: false }), chrome.tabs.create({ url: ${JSON.stringify(extUrl)}, active: false })])`);
    const before = await waitLayout((l) => l.some((t) => t.startsWith(fileUrl)) && l.some((t) => t.startsWith(extUrl)), "the file: and chrome-extension: tabs did not open");
    const viaMcp = await mcp.call("tab_snapshot", {});
    const snap = readFileSync(viaMcp.snapshotFile, "utf8");
    assert.ok(snap.includes(fileUrl) && snap.includes(extUrl), "both are in the snapshot");
    const pidBefore = pid();
    const r = await cli.raw(["mode", "restart"]);
    assert.equal(r.restarted, true, JSON.stringify(r));
    assert.notEqual(pid(), pidBefore, "a new browser process");
    await respy();
    assert.deepEqual(r.restartReport.differences, [], JSON.stringify(r.restartReport));
    assert.deepEqual(await layout(), before, "the file: and chrome-extension: tabs came back where they were");
    console.log(`  restored ${fileUrl} and ${extUrl}; pid ${pidBefore} -> ${pid()}, 0 differences`);

    // A blob: tab: restore could not open it again, so the restart is refused before anything changes.
    await h.spy.inExtension(`chrome.tabs.create({ url: ${JSON.stringify(u("blob-host"))}, active: false })`);
    await waitLayout((l) => l.some((t) => t.startsWith("/b8/blob-host")), "the blob host did not open");
    const host = (await h.spy.pages()).find((t) => t.url.endsWith("/b8/blob-host"));
    await h.spy.evalIn(host.targetId, `location.href = URL.createObjectURL(new Blob(["<title>Export</title><p>blob</p>"], { type: "text/html" })), true`);
    const withBlob = await waitLayout((l) => l.some((t) => t.startsWith("blob:")), "the tab did not reach its blob: URL");
    for (let i = 0; i < 50 && !(await h.spy.pages()).some((t) => t.url.startsWith("blob:") && t.title === "Export"); i++) await sleep(100);
    const kept = pid();
    const blobTab = (await cli.raw(["tab", "list"])).tabs?.find((t) => String(t.url).startsWith("blob:"));
    assert.ok(blobTab, "tab list shows the blob: tab");
    for (const [name, run] of [["CLI", () => cli.raw(["mode", "restart"])], ["MCP", () => mcp.try("mode", { mode: "restart" })]]) {
      const refused = await run();
      const text = JSON.stringify(refused);
      assert.equal(refused.success, false, `${name}: ${text}`);
      assert.match(text, /unrestorable_tabs|could not be opened again/, `${name}: ${text}`);
      assert.ok(text.includes(`tab ${blobTab.tab ?? blobTab.shortId}`) && text.includes("Export") && text.includes("(blob:)"), `${name} names the tab, its title and scheme: ${text}`);
      assert.match(text, /先关掉这些标签，再重启/, `${name}: ${text}`);
      assert.equal(pid(), kept, `${name}: the browser was not restarted`);
      assert.deepEqual(await layout(), withBlob, `${name}: the browser shows what it showed`);
      console.log(`  ${name} refused: ${refused.error ?? text.slice(0, 200)}`);
    }
  });

  await h.check("B8r7 item 4 (CLI and MCP): the 7 snapshots that got past a69515f's check are refused, and no tab changes", async () => {
    // The blob: tab of the check before would make every snapshot here unusable on its own.
    for (const t of (await h.spy.pages()).filter((p) => p.url.startsWith("blob:"))) await h.spy.send("Target.closeTarget", { targetId: t.targetId });
    for (let i = 0; i < 50 && (await h.spy.pages()).some((p) => p.url.startsWith("blob:")); i++) await sleep(100);
    const taken = await cli.raw(["tab", "snapshot"]);
    const good = JSON.parse(readFileSync(taken.snapshotFile, "utf8"));
    const main = good.windows.findIndex((w) => w.tabs.length === Math.max(...good.windows.map((x) => x.tabs.length)));
    const url = (t) => ({ ...t, url: u("ok-1") });
    const bad = {
      "new_04 popup with a group": (s) => { s.groups = [s.groups[0]]; s.windows = [{ type: "popup", state: "normal", focused: true, tabs: [{ ...url(s.windows[main].tabs[0]), active: true, pinned: false, group: 0 }] }]; },
      "new_07 chrome://": (s) => { s.windows[main].tabs.splice(1, 0, { url: "chrome://", title: "x", pinned: false, active: false, group: null }); },
      "new_08 chrome://quit": (s) => { s.windows[main].tabs.splice(1, 0, { url: "chrome://quit", title: "x", pinned: false, active: false, group: null }); },
      "new_09 chrome://inducebrowsercrashforrealz": (s) => { s.windows[main].tabs.splice(1, 0, { url: "chrome://inducebrowsercrashforrealz", title: "x", pinned: false, active: false, group: null }); },
      "new_01 unpinned before pinned": (s) => { s.windows[main].tabs.push({ url: u("late-pin"), title: "x", pinned: true, active: false, group: null }); },
      "new_02 popup with two tabs": (s) => { s.windows.push({ type: "popup", state: "normal", focused: false, tabs: [{ url: u("p1"), title: "p1", pinned: false, active: true, group: null }, { url: u("p2"), title: "p2", pinned: false, active: false, group: null }] }); },
      "new_06 chrome:settings": (s) => { s.windows[main].tabs.splice(1, 0, { url: "chrome:settings", title: "x", pinned: false, active: false, group: null }); },
    };
    const pages = async () => (await h.spy.pages()).map((t) => t.url).sort();
    const [layoutBefore, pagesBefore, kept] = [await layout(), await pages(), pid()];
    for (const [what, change] of Object.entries(bad)) {
      const s = structuredClone(good);
      change(s);
      const file = join(h.home, `bad-${what.split(" ")[0]}.json`);
      writeFileSync(file, JSON.stringify(s));
      for (const [name, run] of [["CLI", () => cli.raw(["tab", "restore", file])], ["MCP", () => mcp.try("tab_snapshot", { command: "restore", file })]]) {
        const r = await run();
        assert.equal(r.success, false, `${what} via ${name}: ${JSON.stringify(r)}`);
        assert.match(JSON.stringify(r), /not (a )?usable/, `${what} via ${name}: ${JSON.stringify(r)}`);
        assert.deepEqual([await layout(), await pages(), pid()], [layoutBefore, pagesBefore, kept], `${what} via ${name}: no tab changed`);
      }
      console.log(`  ${what}: refused (CLI and MCP), ${pagesBefore.length} tabs as they were`);
    }
  });

  await h.check("no process of this run connected to the user's browsers' ports or ran the real systemctl (scripts/lib/test-guard.mjs)", () => guardClean());
}, { ownBrowser: true, windowSize: null });
