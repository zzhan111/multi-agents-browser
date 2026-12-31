// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 2 item 11: ma-browser does not answer dialogs on the user's tabs.
// A tab the user opened shows a confirm while an agent works on its own tab:
// the confirm stays open; the agent's own tab follows the old rules (dismiss
// by default, or what `dialog accept` armed), including confirms during load.
import assert from "node:assert/strict";
import { cliText, servePages } from "./lib/helpers.mjs";
import { rawCdp, refByName, closeTabsOn } from "./lib/targeting.mjs";

export default async function (ctx) {
  const { check, cli, sleep, CDP_PORT } = ctx;
  const site = await servePages({
    "/user": `<title>user confirm</title><script>setTimeout(() => { window.answer = confirm("Delete my draft?"); }, 1500);</script>`,
    "/later": `<title>later confirm</title><script>setTimeout(() => { window.answer = confirm("Later?"); }, 3000);</script>`,
    "/early": `<title>early</title><script>window.earlyAns = confirm("Early?")</script>`,
    "/agent": `<title>agent confirm</title><button id="ask" onclick="window.answers.push(confirm('Proceed?'))">Ask</button><script>window.answers = [];</script>`,
  });
  const raw = await rawCdp(CDP_PORT);
  try {
    await check("item 11: a confirm on the user's tab stays open while the agent works elsewhere", async () => {
      const userTarget = await raw.userTab(`${site.origin}/user`);
      const agentTab = (await cli("item11", ["open", `${site.origin}/agent`])).data.tab;
      await sleep(500);
      const ref = refByName(await cli("item11", ["snapshot", "-i", "--tab", agentTab]), "Ask");
      await sleep(1500); // the user's confirm is now showing

      await cli("item11", ["click", ref, "--tab", agentTab]);
      await cli("item11", ["dialog", "accept", "--tab", agentTab]);
      await cli("item11", ["click", ref, "--tab", agentTab]);
      assert.equal((await cli("item11", ["eval", "JSON.stringify(window.answers)", "--tab", agentTab])).data.result, "[false,true]",
        "the agent's own confirms: dismissed by default, accepted once armed");

      const userShort = (await cli("item11", ["tab", "list"])).data.tabs.find((t) => t.tabId === userTarget).tab;
      const blocked = await cli("item11", ["eval", "1", "--tab", userShort], { allowFailure: true });
      assert.equal(blocked.code, "dialog_open");
      assert.equal(await raw.dialogBlocks(userTarget), true, "the user's confirm is still open");
      await raw.send("Target.closeTarget", { targetId: userTarget });
    });

    await check("item 11: an agent command cancelled at its timeout no longer counts as working on the user's tab", async () => {
      const userTarget = await raw.userTab(`${site.origin}/later`);
      await sleep(500);
      const userShort = (await cli("item11", ["tab", "list"])).data.tabs.find((t) => t.tabId === userTarget).tab;
      // A 10 s wait on the user's tab times out after 1.5 s and is cancelled; the confirm opens at 3 s.
      const timedOut = await cliText(ctx, "item11c", ["wait", "10000", "--tab", userShort, "--json"], { BB_COMMAND_TIMEOUT_WAIT_MS: "1500" });
      assert.match(timedOut.stdout + timedOut.stderr, /timed out/);
      await sleep(2500);
      assert.equal((await cli("item11", ["eval", "1", "--tab", userShort], { allowFailure: true })).code, "dialog_open");
      assert.equal(await raw.dialogBlocks(userTarget), true, "the user's confirm is still open");
      await raw.send("Target.closeTarget", { targetId: userTarget });
    });

    await check("item 11: a confirm a page opens while loading in an agent tab is handled like any agent dialog", async () => {
      for (const args of [["open"], ["tab", "new"]]) {
        const t = performance.now();
        const tab = (await cli("item11", [...args, `${site.origin}/early`])).data.tab;
        const ms = Math.round(performance.now() - t);
        assert.ok(ms < 5000, `${args.join(" ")} took ${ms}ms`);
        assert.equal((await cli("item11", ["eval", "String(window.earlyAns)", "--tab", tab])).data.result, "false");
      }
    });
  } finally {
    await closeTabsOn(cli, [site.origin]);
    raw.close();
    site.close();
  }
}
