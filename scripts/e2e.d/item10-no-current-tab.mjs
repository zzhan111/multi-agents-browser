// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 2 item 10: a new session that never opened a tab does not land on the
// user's tabs. snapshot and click report no_current_tab ("open first"); the
// first tab and the user's tab are untouched. An explicit index still works.
import assert from "node:assert/strict";
import { servePages } from "./lib/helpers.mjs";
import { rawCdp, closeTabsOn } from "./lib/targeting.mjs";

export default async function ({ check, cli, sleep, CDP_PORT }) {
  const site = await servePages({
    "/": `<title>user tab</title><button id="mine" onclick="window.userClicks=(window.userClicks||0)+1">Mine</button>
<script>document.addEventListener("click", () => window.anyClicks = (window.anyClicks||0)+1, true);</script>`,
  });
  const raw = await rawCdp(CDP_PORT);
  const pageState = async (targetId) => JSON.parse((await raw.inTab(targetId, "Runtime.evaluate", {
    expression: "JSON.stringify({ url: location.href, userClicks: window.userClicks ?? 0, anyClicks: window.anyClicks ?? 0, injected: typeof window.buildDomTree })",
    returnByValue: true,
  })).result.result.value);
  try {
    await check("item 10: snapshot and click from a fresh session refuse instead of using the first tab", async () => {
      const userTarget = await raw.userTab(`${site.origin}/`);
      await sleep(800);
      const before = (await cli("observer10", ["tab", "list"])).data.tabs;
      const first = before[0].tabId;
      assert.ok(!before.some((t) => t.active), "no tab is a fresh session's current tab");
      const firstBefore = await pageState(first);
      const userBefore = await pageState(userTarget);

      const snap = await cli("fresh10", ["snapshot", "-i"], { allowFailure: true });
      assert.equal(snap.code, "no_current_tab");
      // No runnable command fits (the URL is the agent's choice), so the hint names it and the action stays empty.
      assert.equal(snap.action, "");
      assert.match(snap.hint, /ma-browser open <网址>/);
      const click = await cli("fresh10", ["click", "0"], { allowFailure: true });
      assert.equal(click.code, "no_current_tab");

      assert.deepEqual(await pageState(first), firstBefore, "the first tab did not change");
      assert.deepEqual(await pageState(userTarget), { ...userBefore, injected: "undefined" }, "the user's tab did not change");
      const after = (await cli("observer10", ["tab", "list"])).data.tabs;
      assert.deepEqual(after.map((t) => [t.tabId, t.url]), before.map((t) => [t.tabId, t.url]), "no tab was created, closed or navigated");

      // After open, the same session works on its own background tab.
      const opened = (await cli("fresh10", ["open", `${site.origin}/?own`])).data.tab;
      await sleep(500);
      assert.equal((await cli("fresh10", ["snapshot", "-i"])).data.tab, opened);
      await raw.send("Target.closeTarget", { targetId: userTarget });
    });

    await check("item 10: an explicit index selects or closes a tab from a session with no current tab", async () => {
      const keep = (await cli("opener10", ["open", `${site.origin}/?keep`])).data.tab;
      const drop = (await cli("opener10", ["open", `${site.origin}/?drop`])).data.tab;
      await sleep(500);
      const tabs = (await cli("observer10", ["tab", "list"])).data.tabs;
      const closed = await cli("idx-close10", ["tab", "close", String(tabs.findIndex((t) => t.tab === drop))]);
      assert.equal(closed.data.tab, drop);
      const after = (await cli("observer10", ["tab", "list"])).data.tabs;
      assert.ok(!after.some((t) => t.tab === drop) && after.some((t) => t.tab === keep), "only the indexed tab was closed");
      const selected = await cli("idx-select10", ["tab", String(after.findIndex((t) => t.tab === keep))]);
      assert.equal(selected.data.tab, keep);
      assert.equal((await cli("idx-select10", ["eval", "location.search"])).data.result, "?keep", "the selected tab is the session's current tab");
      const missing = await cli("idx-none10", ["tab", "99"], { allowFailure: true });
      assert.equal(missing.success, false);
      assert.match(missing.error, /Tab not found/);
    });
  } finally {
    await closeTabsOn(cli, [site.origin]);
    raw.close();
    site.close();
  }
}
