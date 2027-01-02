#!/usr/bin/env node
// Batch 4 item 7: on a background tab with a phone viewport, a click in the far
// corner hits its button, a covered button is refused (target_covered), and each
// of three scrolls has arrived when the command returns. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-07-input.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

// The build's own rule for error texts, so the check cannot drift from it.
const { errorInfoProblems } = await import(new URL("../packages/shared/dist/index.js", import.meta.url).href);

await runBatch4(async (h) => {
  for (const s of await h.surfaces("in")) {
    await h.check(`item 7 (${s.name}): click, covered click and three scrolls on a background phone-sized tab`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page`, viewport: "390x844", dpr: 3, mobile: true, touch: true });
      const front = await h.spy.active();
      assert.ok(!front.includes("/page"), `control: the tab is in the background (front: ${front})`);
      for (const n of [1, 2]) {
        await s.call("click", { tab, selector: "#corner", name: "Corner" });
        assert.equal(await h.spy.evalIn(tabId, "window.cornerClicks"), n);
      }
      const covered = await s.try("click", { tab, selector: "#covered", name: "Covered" });
      assert.deepEqual([covered.success, covered.code], [false, "target_covered"], JSON.stringify(covered));
      // Named the way it was asked for: the CLI clicks by ref, the MCP call by selector.
      assert.match(covered.error, s.name === "CLI" ? /^target_covered: ref \d+ is covered by <div#overlay>; nothing was clicked$/ : /^target_covered: selector "#covered" is covered by <div#overlay>; nothing was clicked$/);
      assert.deepEqual(errorInfoProblems(covered), []);
      assert.equal(await h.spy.evalIn(tabId, "window.coveredClicks ?? 0"), 0);
      await h.spy.evalIn(tabId, "scrollTo(0, 0)");
      const at = [];
      for (let i = 0; i < 3; i++) {
        await s.call("scroll", { tab, direction: "down", pixels: 600 });
        at.push(await h.spy.evalIn(tabId, "Math.round(scrollY)"));
      }
      console.log(`  ${s.name}: corner clicks 2, covered -> "${covered.error}", scrollY ${at.join(", ")}`);
      assert.deepEqual(at, [600, 1200, 1800], "each scroll has arrived, none is one step late");
      assert.equal(await h.spy.active(), front, "the active tab did not change");
      await s.call("close", { tab });
    });
  }
});
