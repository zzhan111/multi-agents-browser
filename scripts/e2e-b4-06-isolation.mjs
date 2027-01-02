#!/usr/bin/env node
// Batch 4 item 6: a phone viewport stays on its own tab and ends when the tab
// changes hands: another session's tab never changes, a released or taken-over
// tab carries nothing over, and a tab that is not the caller's is refused.
// CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-06-isolation.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const as = await h.surfaces("a");
  const bs = await h.surfaces("b");
  for (const [i, a] of as.entries()) {
    const b = bs[i];
    await h.check(`item 6 (${a.name}): only the target tab changes, and nothing is left after a release`, async () => {
      const mine = await a.call("open", { url: `${h.origin}/page` });
      const theirs = await b.call("open", { url: `${h.origin}/page` });
      const desktop = await h.spy.view(theirs.tabId);
      await a.call("tab_claim", { tab: mine.tab });
      await a.call("viewport", { tab: mine.tab, device: "iphone-14" });
      assert.equal((await h.spy.view(mine.tabId)).innerWidth, 390);
      assert.deepEqual(await h.spy.view(theirs.tabId), desktop, "the other session's tab is as before");
      const next = await b.call("open", { url: `${h.origin}/page` });
      assert.deepEqual(await h.spy.view(next.tabId), desktop, "nor does a new tab get it");

      const refused = await a.try("viewport", { tab: theirs.tab, size: "390x844" });
      assert.deepEqual([refused.success, refused.code], [false, "permission"], JSON.stringify(refused));
      assert.deepEqual(await h.spy.view(theirs.tabId), desktop);

      await a.call("tab_release", { tab: mine.tab });
      const released = await h.spy.view(mine.tabId);
      await b.call("tab_claim", { tab: mine.tab });
      const taken = await h.spy.view(mine.tabId);
      const st = (await b.call("viewport", { tab: mine.tab, command: "status" })).viewport;
      assert.deepEqual([released, taken], [desktop, desktop], "released: width, touch and user agent are the browser's own");
      assert.equal(st.emulated, false);

      // Taken over without a release: the same. A released `mine` to the user, so it uses a new tab of its own.
      await b.call("tab_release", { tab: mine.tab });
      const again = await a.call("open", { url: `${h.origin}/page` });
      await a.call("viewport", { tab: again.tab, size: "390x844", touch: true });
      await b.call("tab_claim", { tab: again.tab });
      assert.deepEqual(await h.spy.view(again.tabId), desktop, "claimed by another session: nothing left");
      console.log(`  ${a.name}: A 390, B ${desktop.innerWidth} throughout; after release ${released.innerWidth}, after takeover ${taken.innerWidth}, user agent ${taken.ua === desktop.ua ? "restored" : taken.ua}`);
      await b.call("tab_claim", { tab: mine.tab });
      await b.call("close", { tab: mine.tab });
      await b.call("close", { tab: again.tab });
      await b.call("close", { tab: next.tab });
      await b.call("close", { tab: theirs.tab });
    });
  }
});
