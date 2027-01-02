#!/usr/bin/env node
// Batch 4 item 5: the phone viewport survives a reload, a link within the site,
// another site (a new renderer) and a daemon restart, after which it is back
// before any command touches the tab. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-05-persist.mjs [dist]
import { assert, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const surfaces = await h.surfaces("keep");
  const tabs = new Map();
  for (const s of surfaces) {
    await h.check(`item 5 (${s.name}): 390 after reload, same-site link, another site`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page`, viewport: "390x844", dpr: 3, mobile: true, touch: true });
      const steps = [];
      const width = async (step, path) => {
        for (let i = 0; i < 50; i++) {
          const at = await h.spy.evalIn(tabId, "document.readyState === 'complete' ? location.href : ''").catch(() => "");
          if (at.endsWith(path)) break;
          await sleep(100);
        }
        const [v, first] = [await h.spy.view(tabId), await h.spy.evalIn(tabId, "window.first.innerWidth")];
        steps.push(`${step} ${v.innerWidth}`);
        assert.deepEqual([v.innerWidth, v.dpr, first], [390, 3, 390], step);
      };
      await width("open", "/page");
      await s.call("refresh", { tab });
      await width("reload", "/page");
      await s.call("click", { tab, selector: "#next", name: "Next page" });
      await width("link", "/next");
      await s.call("open", { tab, url: `${h.otherOrigin}/page` });
      await width("other site", "/page");
      assert.ok((await h.spy.evalIn(tabId, "location.hostname")) === "localhost");
      console.log(`  ${s.name}: innerWidth ${steps.join(", ")}`);
      tabs.set(s, { tab, tabId });
    });
  }
  await h.check("item 5 (CLI and MCP): a daemon restart restores it by itself, and status and reset still work", async () => {
    await h.stopDaemon();
    const gone = await h.spy.view(tabs.get(surfaces[0]).tabId);
    assert.notEqual(gone.innerWidth, 390, "control: Chrome drops the emulation with the daemon's session");
    await h.startDaemon();
    for (const s of surfaces) {
      const { tabId } = tabs.get(s);
      let v;
      for (let i = 0; i < 50 && (v = await h.spy.view(tabId)).innerWidth !== 390; i++) await sleep(100);
      assert.deepEqual([v.innerWidth, v.dpr, v.touch > 0], [390, 3, true], "restored before any command");
      // Tab short IDs belong to the daemon's lifetime; the target ID stays.
      const st = (await s.call("viewport", { tab: tabId, command: "status" })).viewport;
      assert.deepEqual([st.emulated, st.width, st.height, st.dpr, st.mobile, st.touch, st.page.innerWidth], [true, 390, 844, 3, true, true, 390]);
      await s.call("viewport", { tab: tabId, command: "reset" });
      assert.equal((await h.spy.view(tabId)).innerWidth, gone.innerWidth, "the session that set it can still reset it");
      console.log(`  ${s.name}: without daemon ${gone.innerWidth}, after restart ${v.innerWidth}, after reset ${gone.innerWidth}`);
    }
  });
});
