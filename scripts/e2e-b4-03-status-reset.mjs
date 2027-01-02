#!/usr/bin/env node
// Batch 4 item 3: `viewport status` reports the settings and what the page
// really sees; `viewport reset` brings width, user agent and screenshot size
// back to what they were. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-03-status-reset.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  for (const s of await h.surfaces("st")) {
    await h.check(`item 3 (${s.name}): status tells the truth and reset restores width, user agent and screenshot size`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page` });
      const before = { view: await h.spy.view(tabId), shot: (await s.shot(tab)).png };
      const none = (await s.call("viewport", { tab, command: "status" })).viewport;
      assert.deepEqual([none.emulated, none.page.innerWidth], [false, before.view.innerWidth]);

      await s.call("viewport", { tab, device: "iphone-15" });
      const st = (await s.call("viewport", { tab, command: "status" })).viewport;
      const v = await h.spy.view(tabId);
      assert.deepEqual([st.emulated, st.device, st.width, st.height, st.dpr, st.mobile, st.touch], [true, "iphone-15", 393, 852, 3, true, true]);
      assert.deepEqual([st.page.innerWidth, st.page.innerHeight, st.page.devicePixelRatio, st.page.maxTouchPoints, st.page.userAgent], [v.innerWidth, v.innerHeight, v.dpr, v.touch, v.ua]);
      // Without arguments it reads, never changes.
      assert.deepEqual((await s.call("viewport", { tab })).viewport, st);

      await s.call("viewport", { tab, command: "reset" });
      const after = { view: await h.spy.view(tabId), shot: (await s.shot(tab)).png };
      assert.deepEqual(after.view, before.view, "everything the page sees is back");
      assert.deepEqual([after.shot.width, after.shot.height], [before.shot.width, before.shot.height]);
      assert.equal((await s.call("viewport", { tab, command: "status" })).viewport.emulated, false);
      // The window follows the screen up to a frame later: what a command returns, and what
      // the page sees right after it, must already be the new size, every time.
      for (let i = 0; i < 10; i++) {
        for (const [args, width] of [[{ size: "390x844", dpr: 3, mobile: true }, 390], [{ command: "reset" }, before.view.innerWidth]]) {
          const r = await s.call("viewport", { tab, ...args });
          assert.deepEqual([r.viewport.page.innerWidth, (await h.spy.view(tabId)).innerWidth], [width, width], `round ${i}: ${JSON.stringify(args)}`);
        }
      }
      console.log(`  ${s.name}: ${before.view.innerWidth} -> ${st.page.innerWidth} (status) -> ${after.view.innerWidth}, screenshot ${after.shot.width}x${after.shot.height} as before, user agent restored`);
      await s.call("close", { tab });
    });
  }
});
