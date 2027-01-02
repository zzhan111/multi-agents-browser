#!/usr/bin/env node
// Batch 4 item 13: a background tab with a phone viewport (390x844, DPR 3)
// screenshots at 1170x2532 and stays in the background. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-13-viewport-screenshot.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const user = await h.surface("CLI", "the-user");
  await user.call("open", { url: `${h.origin}/front`, front: true });
  await h.lookAway();
  for (const s of await h.surfaces("vs")) {
    await h.check(`item 13 (${s.name}): 1170x2532 from the background, five times`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/color`, viewport: "390x844", dpr: 3, mobile: true, touch: true });
      const focus = h.focused();
      const ms = [];
      for (const rgb of [[200, 0, 0], [0, 160, 0], [0, 0, 220], [250, 200, 0], [90, 0, 120]]) {
        await h.spy.evalIn(tabId, `document.querySelector("#block").style.background = "rgb(${rgb})"`);
        const shot = await s.shot(tab);
        assert.deepEqual([shot.png.width, shot.png.height], [1170, 2532]);
        assert.ok(shot.png.at(300, 300).every((v, k) => Math.abs(v - rgb[k]) <= 2), `fresh: ${shot.png.at(300, 300)}`);
        ms.push(shot.ms);
      }
      assert.equal(await h.spy.active(), "/front", "still in the background");
      assert.equal(h.focused(), focus);
      console.log(`  ${s.name}: 5 x 1170x2532, slowest ${Math.max(...ms)}ms, active tab /front`);
      await s.call("close", { tab });
    });
  }
});
