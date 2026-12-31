#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 4 item 10: without --front nothing takes the foreground: open, snapshot,
// click, fill, press, scroll, screenshot, wait, eval on a background tab, and
// clicks on links and buttons that open a tab by themselves. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-10-background.mjs [dist]
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assert, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { everydayCommands } from "./lib/e2e-batch4-foreground.mjs";

await runBatch4(async (h) => {
  const user = await h.surface("CLI", "the-user");
  await user.call("open", { url: `${h.origin}/front`, front: true });
  await h.lookAway();
  const front = "/front";
  assert.equal(await h.spy.active(), front);
  const surfaces = await h.surfaces("bg");
  for (const s of surfaces) {
    await h.check(`item 10 (${s.name}): the everyday commands leave the foreground alone`, async () => {
      const { tab } = await s.call("open", { url: `${h.origin}/page` });
      assert.equal(await h.spy.active(), front, "open");
      const r = await everydayCommands(h, s, tab, front, { evalToo: true });
      console.log(`  ${s.name}: active tab stayed ${front} through open, ${r.done.join(", ")}; scrollY ${r.scrollY.join(", ")}`);
      await s.call("close", { tab });
    });

    await h.check(`item 10 (${s.name}): tabs the page opens by itself stay in the background`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/links` });
      const focus = h.focused();
      // By title as well: the address alone is listed, dropped and listed again while a page loads.
      const opened = async (by) => (await h.spy.pages()).filter((t) => t.url.endsWith(`/opened?by=${by}`) && t.title === "opened");
      for (const [id, name] of [["blank", "Blank link"], ["open", "Open button"], ["stopped", "Stopped link"]]) {
        const r = await s.call("click", { tab, selector: `#${id}`, name });
        assert.equal(r.openedTabs?.length, 1, `${id}: ${JSON.stringify(r)}`);
        assert.ok(r.openedTabs[0].url.endsWith(`/opened?by=${id}`));
        for (let i = 0; i < 50 && !(await opened(id)).length; i++) await sleep(100);
        assert.equal((await opened(id)).length, 1, `${id}: exactly one tab`);
        assert.equal(h.requests.find((q) => q.url === `/opened?by=${id}`).referer, `${h.origin}/links`, `${id}: the referrer is the page`);
        // It is this session's tab: usable by the ID the click returned.
        const snap = await s.call("snapshot", { tab: r.openedTabs[0].tab });
        assert.ok(snap);
        assert.equal(await h.spy.active(), front, `${id}: the active tab did not change`);
        assert.equal(h.focused(), focus);
        await s.call("close", { tab: r.openedTabs[0].tab });
      }
      // Opened after the click has returned.
      const late = await s.call("click", { tab, selector: "#late", name: "Late button" });
      for (let i = 0; i < 50 && !(await opened("late")).length; i++) await sleep(100);
      assert.equal((await opened("late")).length, 1, "a tab opened 600 ms later is caught as well");
      assert.equal(late.openedTabs, undefined, "the click had returned by then, so it cannot name the tab");
      const listed = await s.call("tab_list");
      assert.ok((listed.tabs ?? listed.result).some((t) => t.url.endsWith("/opened?by=late")), "tab list does");
      assert.equal(await h.spy.active(), front);
      // A download in a new tab: the file arrives, and the tab that would stay blank is gone again.
      const pagesBefore = (await h.spy.pages()).length;
      const onlyThose = async () => { for (let i = 0; i < 50 && (await h.spy.pages()).length !== pagesBefore; i++) await sleep(100); return (await h.spy.pages()).length === pagesBefore; };
      await s.call("click", { tab, selector: "#file", name: "File link" });
      const file = join(h.downloads, "file.bin");
      for (let i = 0; i < 50 && !existsSync(file); i++) await sleep(100);
      assert.equal(readFileSync(file, "utf8"), "file");
      rmSync(file);
      assert.ok(await onlyThose(), "no blank tab is left behind");
      const dir = join(h.home, `saved-${s.name}`);
      const { download } = await s.call("download", { tab, selector: "#file", name: "File link", dir });
      assert.equal(readFileSync(join(dir, "file.bin"), "utf8"), "file", JSON.stringify(download));
      rmSync(h.downloads, { recursive: true });
      assert.ok(await onlyThose(), "nor by the download command");
      // The tab that is gone does not hold up the next one's grouping.
      const t = performance.now();
      await s.call("close", { tab: (await s.call("open", { url: `${h.origin}/next` })).tab });
      assert.ok(performance.now() - t < 2500, `open and close took ${Math.round(performance.now() - t)}ms`);
      assert.equal(await h.spy.active(), front);
      // What the page decides stays the page's decision.
      const cancelled = await s.call("click", { tab, selector: "#cancelled", name: "Cancelled link" });
      assert.deepEqual([cancelled.openedTabs, (await opened("cancelled")).length, await h.spy.evalIn(tabId, "window.cancelled")], [undefined, 0, 1]);
      // Enter on a focused link is a click, too.
      await h.spy.evalIn(tabId, "document.querySelector('#blank').focus()");
      const pressed = await s.call("press", { tab, key: "Enter" });
      assert.equal(pressed.openedTabs?.length, 1, JSON.stringify(pressed));
      // And so is Space on a button.
      await h.spy.evalIn(tabId, "document.querySelector('#open').focus()");
      const spaced = await s.call("press", { tab, key: "Space" });
      assert.equal(spaced.openedTabs?.length, 1, JSON.stringify(spaced));
      assert.equal(await h.spy.active(), front);
      const same = await s.call("click", { tab, selector: "#same", name: "Same tab link" });
      assert.equal(same.openedTabs, undefined);
      for (let i = 0; i < 50 && !(await h.spy.evalIn(tabId, "location.pathname").catch(() => "")).endsWith("/next"); i++) await sleep(100);
      assert.equal(await h.spy.evalIn(tabId, "location.pathname"), "/next", "an ordinary link still navigates");
      console.log(`  ${s.name}: _blank link, window.open button, stopPropagation link, window.open after 600 ms, Enter on a link, Space on a button: each one background tab, active tab stayed ${front}`);
      for (const t of await h.spy.pages()) if (t.url.includes("/opened?")) await h.spy.send("Target.closeTarget", { targetId: t.targetId });
      await s.call("close", { tab });
    });
  }

  await h.check("item 10 (documented limits, #70): uninterceptable pop-ups and links change focus/active tab as documented", async () => {
    const [s] = surfaces;
    const { tab } = await s.call("open", { url: `${h.origin}/links` });
    const frontTab = (await h.spy.pages()).find((t) => t.url.endsWith(front));
    assert.ok(frontTab, "front tab exists");
    const restoreFront = async () => {
      await h.spy.send("Target.activateTarget", { targetId: frontTab.targetId });
      for (let i = 0; i < 20 && (await h.spy.active()) !== front; i++) await sleep(50);
      await h.lookAway();
    };

    // 1) Window-featured pop-ups open a real browser pop-up window with window.opener and steal window focus.
    for (const [id, name, features] of [["popup", "Popup button", "width=400,height=300"], ["feature", "Feature button", "popup"]]) {
      await restoreFront();
      const focusBefore = h.focused();
      const r = await s.call("click", { tab, selector: `#${id}`, name });
      let pop;
      for (let i = 0; i < 50 && !(pop = (await h.spy.pages()).find((t) => t.url.endsWith(`by=${id}`) && t.title === "opened")); i++) await sleep(100);
      assert.ok(pop, `${id}: the pop-up opened`);
      assert.equal(r.openedTabs, undefined, `${id}: unintercepted`);
      assert.equal(await h.spy.evalIn(pop.targetId, "!!window.opener"), true, `${id}: preserves window.opener`);
      const activeTabs = (await h.spy.active()).split(" | ");
      assert.ok(activeTabs.includes(`/opened?by=${id}`), `${id}: pop-up window active tab is /opened?by=${id}, got ${activeTabs.join(" | ")}`);
      assert.ok(activeTabs.includes(front), `${id}: main window kept ${front} active, got ${activeTabs.join(" | ")}`);
      let focusAfter = h.focused();
      if (focusBefore !== null) {
        for (let i = 0; i < 20 && focusAfter === focusBefore; i++) {
          await sleep(100);
          focusAfter = h.focused();
        }
        assert.notEqual(focusAfter, focusBefore, `${id}: pop-up window should take WM focus from ${focusBefore}`);
      }
      console.log(`  window.open(url, name, "${features}"): pop-up with opener; active=[${activeTabs.join(" | ")}]; focus=${focusBefore} -> ${focusAfter}`);
      await h.spy.send("Target.closeTarget", { targetId: pop.targetId });
      for (let i = 0; i < 30 && (await h.spy.pages()).some((t) => t.targetId === pop.targetId); i++) await sleep(50);
    }

    // 2) rel=opener link and form target=_blank open a foreground tab in the browser window, switching active tab away from /front.
    for (const [id, name, expectOpener, expectedPath] of [
      ["rel-opener", "Rel opener link", true, "/opened?by=rel-opener"],
      ["form-blank", "Form blank", false, "/opened?by=form"],
    ]) {
      await restoreFront();
      const focusBefore = h.focused();
      const r = await s.call("click", { tab, selector: `#${id}`, name });
      let opened;
      for (let i = 0; i < 50 && !(opened = (await h.spy.pages()).find((t) => t.url.endsWith(expectedPath) && t.title === "opened")); i++) await sleep(100);
      assert.ok(opened, `${id}: new tab opened`);
      assert.equal(r.openedTabs, undefined, `${id}: unintercepted`);
      if (expectOpener) {
        assert.equal(await h.spy.evalIn(opened.targetId, "!!window.opener"), true, `${id}: preserves window.opener`);
      }
      let activeAfter = await h.spy.active();
      for (let i = 0; i < 20 && activeAfter === front; i++) {
        await sleep(50);
        activeAfter = await h.spy.active();
      }
      assert.notEqual(activeAfter, front, `${id}: uninterceptable new tab should take browser foreground away from ${front}`);
      assert.ok(activeAfter.includes(expectedPath), `${id}: expected active tab ${expectedPath}, got ${activeAfter}`);
      const focusAfter = h.focused();
      console.log(`  ${id}: uninterceptable foreground tab; active=${front} -> ${activeAfter}; focus=${focusBefore} -> ${focusAfter}`);
      await h.spy.send("Target.closeTarget", { targetId: opened.targetId });
      for (let i = 0; i < 30 && (await h.spy.pages()).some((t) => t.targetId === opened.targetId); i++) await sleep(50);
    }

    await restoreFront();
    await s.call("close", { tab });
  });
});
