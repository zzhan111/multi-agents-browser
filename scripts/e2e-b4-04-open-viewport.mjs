#!/usr/bin/env node
// Batch 4 item 4: `open <url> --viewport 390x844 --mobile` is in effect before
// the page's first script runs; --device also sends the phone's user agent with
// the very first request; a wrong size opens no tab. A page loaded with touch on
// keeps `ontouchstart` after a reset until it is reloaded. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-04-open-viewport.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  for (const s of await h.surfaces("op")) {
    await h.check(`item 4 (${s.name}): the first load is already 390 wide; the first request already has the phone's user agent`, async () => {
      const a = await s.call("open", { url: `${h.origin}/page`, viewport: "390x844", mobile: true });
      const first = await h.spy.evalIn(a.tabId, "window.first");
      assert.deepEqual([first.innerWidth, first.innerHeight], [390, 844]);
      const b = await s.call("tab_new", { url: `${h.origin}/ua-first-${s.name}`, device: "pixel-8" });
      let sent;
      for (let i = 0; i < 50 && !(sent = h.requests.find((r) => r.path === `/ua-first-${s.name}`)); i++) await new Promise((r) => setTimeout(r, 100));
      assert.match(sent.ua, /Android 14; Pixel 8/);
      console.log(`  ${s.name}: innerWidth while loading ${first.innerWidth}; first request's user agent ${sent.ua}`);

      const count = (await h.spy.pages()).length;
      const bad = await s.try("open", { url: `${h.origin}/page`, viewport: "390" });
      assert.deepEqual([bad.success, bad.code], [false, "bad_request"], JSON.stringify(bad));
      const alone = await s.try("open", { url: `${h.origin}/page`, mobile: true });
      assert.deepEqual([alone.success, alone.code], [false, "bad_request"], JSON.stringify(alone));
      assert.equal((await h.spy.pages()).length, count, "nothing was opened");
      const touch = () => h.spy.evalIn(b.tabId, "[navigator.maxTouchPoints, 'ontouchstart' in window]");
      const states = [await touch()];
      await s.call("viewport", { tab: b.tab, command: "reset" });
      states.push(await touch());
      await s.call("refresh", { tab: b.tab });
      states.push(await touch());
      assert.deepEqual(states, [[5, true], [0, true], [0, false]], "documented: only a reload takes ontouchstart away");
      console.log(`  ${s.name}: [maxTouchPoints, 'ontouchstart' in window] with pixel-8, after reset, after refresh: ${JSON.stringify(states)}`);
      for (const { tab } of [a, b]) await s.call("close", { tab });
    });
  }
});
