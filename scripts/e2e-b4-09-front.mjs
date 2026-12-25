#!/usr/bin/env node
// Batch 4 item 9: `open <url> --front` brings the tab forward once, when it
// opens; no later command moves the active tab or the focused window. CLI and MCP.
// Usage: CHROMIUM=<chrome> [E2E_HEADED=1] node scripts/e2e-b4-09-front.mjs [dist]
import { assert, runBatch4 } from "./lib/e2e-batch4.mjs";
import { everydayCommands } from "./lib/e2e-batch4-foreground.mjs";

await runBatch4(async (h) => {
  for (const s of await h.surfaces("fr")) {
    await h.check(`item 9 (${s.name}): --front activates the tab once, nothing afterwards does`, async () => {
      const before = await h.spy.active();
      const back = await s.call("open", { url: `${h.origin}/next` });
      assert.equal(await h.spy.active(), before, "control: a plain open stays in the background");
      const { tab } = await s.call("open", { url: `${h.origin}/page?${s.name}`, front: true });
      const front = await h.spy.active();
      assert.equal(front, `/page?${s.name}`, "--front brought it forward");
      const own = await everydayCommands(h, s, tab, front);

      // The user moves on to another tab: the same commands must not take them back.
      const users = (await h.spy.send("Target.getTargets")).targetInfos.find((t) => t.targetId === back.tabId);
      await h.spy.send("Target.activateTarget", { targetId: users.targetId });
      await h.lookAway();
      assert.equal(await h.spy.active(), "/next");
      await everydayCommands(h, s, tab, "/next");
      console.log(`  ${s.name}: active ${before} -> ${front} on --front; unchanged by ${own.done.join(", ")}; again after the user switched to /next; focused window ${h.focused() ?? "not checked here"}`);
      await s.call("close", { tab });
      await s.call("close", { tab: back.tab });
    });
  }
});
