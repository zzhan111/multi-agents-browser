#!/usr/bin/env node
// Batch 4 item 1: `viewport 390x844 --dpr 3 --mobile --touch` gives a background
// tab a phone viewport: innerWidth 390, DPR 3, narrow media query, touch, and a
// 1170x2532 screenshot. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-01-viewport.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  for (const s of await h.surfaces("vp")) {
    await h.check(`item 1 (${s.name}): 390x844, DPR 3, mobile, touch, and a 1170x2532 screenshot`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page` });
      const before = await h.spy.view(tabId);
      assert.ok(before.innerWidth > 640 && !before.narrow, `control: desktop size first (${before.innerWidth})`);
      const set = await s.call("viewport", { tab, size: "390x844", dpr: 3, mobile: true, touch: true });
      const v = await h.spy.view(tabId);
      const { png, ms } = await s.shot(tab);
      console.log(`  ${s.name}: innerWidth ${before.innerWidth} -> ${v.innerWidth}, innerHeight ${v.innerHeight}, DPR ${v.dpr}, (max-width: 640px) ${v.narrow}, maxTouchPoints ${v.touch}, screenshot ${png.width}x${png.height} in ${ms}ms`);
      assert.deepEqual([v.innerWidth, v.innerHeight, v.dpr, v.narrow, v.coarse], [390, 844, 3, true, true]);
      assert.ok(v.touch > 0);
      assert.equal(v.ua, before.ua, "a plain size keeps the browser's user agent");
      assert.deepEqual([png.width, png.height], [1170, 2532]);
      assert.equal(set.viewport.page.innerWidth, 390, "the command reports what the page sees");
      await s.call("close", { tab });
    });
  }
});
