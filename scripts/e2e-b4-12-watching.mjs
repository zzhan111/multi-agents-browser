#!/usr/bin/env node
// Batch 4 item 12: the user (here another CDP connection) switches to the test
// tab and away again while the agent works: every command still succeeds and
// does what it should. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-12-watching.mjs [dist]
import { assert, runBatch4, sleep } from "./lib/e2e-batch4.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

await runBatch4(async (h) => {
  const user = await h.surface("CLI", "the-user");
  const other = await user.call("open", { url: `${h.origin}/front`, front: true });
  for (const s of await h.surfaces("w")) {
    await h.check(`item 12 (${s.name}): commands go on while the user switches to the tab and away`, async () => {
      const { tab, tabId } = await s.call("open", { url: `${h.origin}/page` });
      let watching = true;
      let switches = 0;
      const seen = new Set();
      const user = (async () => {
        while (watching) {
          await h.spy.send("Target.activateTarget", { targetId: switches++ % 2 ? other.tabId : tabId });
          seen.add(await h.spy.active());
          await sleep(120);
        }
      })();
      try {
        let expected = 0;
        for (let i = 1; i <= 4; i++) {
          await s.call("snapshot", { tab });
          await s.call("click", { tab, selector: "#corner", name: "Corner" });
          await s.call("fill", { tab, selector: "#name", name: "Name", text: `round ${i}` });
          await s.call("press", { tab, key: "Backspace" });
          assert.equal(await h.spy.evalIn(tabId, "document.querySelector('#name').value"), "round ", `round ${i}`);
          await h.spy.evalIn(tabId, `scrollTo(0, ${expected})`);
          await s.call("scroll", { tab, direction: "down", pixels: 300 });
          assert.equal(await h.spy.evalIn(tabId, "Math.round(scrollY)"), (expected += 300), `round ${i}`);
          const { png } = await s.shot(tab);
          assert.ok(png.width > 0);
        }
        assert.equal(await h.spy.evalIn(tabId, "window.cornerClicks"), 4);
      } finally {
        watching = false;
        await user;
      }
      assert.ok(switches >= 6 && seen.size >= 2, `control: the user really switched (${switches} times, saw ${[...seen].join(", ")})`);
      console.log(`  ${s.name}: 24 commands succeeded while the front tab changed ${switches} times`);
      await h.spy.send("Target.activateTarget", { targetId: other.tabId });
      await s.call("close", { tab });
    });
  }
});
