// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Batch 3 item 19: a wrong argument name or a missing tab never switches to or
// closes someone else's tab. Two "other people's" tabs are opened the way the
// user would (raw CDP), then one agent session (MCP and CLI, same session ID)
// opens its own tab and:
//   1. calls MCP tools with an unknown argument (tabId): refused, names it and `tab`, nothing runs
//   2. tab select without a tab (CLI and MCP): refused, points at tab list, no default to the first tab
//   3. tab close / close without a tab while the current tab is someone else's: refused, the tab stays
//   4. tab close without a tab while the current tab is its own: closed
// The two other tabs keep their target IDs and URLs throughout.
import assert from "node:assert/strict";
import { mcpClient, servePages } from "./lib/helpers.mjs";
import { rawCdp, closeTabsOn } from "./lib/targeting.mjs";

export default async function (ctx) {
  const { check, cli, sleep, CDP_PORT } = ctx;
  const SESSION = "agent-b3-19";
  const site = await servePages({
    "/other-a": "<title>other a</title>A",
    "/other-b": "<title>other b</title>B",
    "/own": "<title>own</title>own",
  });
  const raw = await rawCdp(CDP_PORT);
  try {
    await check("b3 item 19: wrong argument names and missing tabs never switch to or close other people's tabs", async () => {
      const otherIds = [await raw.userTab(`${site.origin}/other-a`), await raw.userTab(`${site.origin}/other-b`)];
      await sleep(800);
      const list = async () => (await cli(SESSION, ["tab", "list"])).data.tabs;
      // As a sorted set: tabs that earlier checks leave open can change the list order.
      const others = async () => (await list()).filter((t) => otherIds.includes(t.tabId)).map((t) => `${t.tabId} ${t.url}`).sort();
      const othersBefore = await others();
      assert.equal(othersBefore.length, 2, "both other tabs are listed");
      const [otherA] = (await list()).filter((t) => otherIds.includes(t.tabId)).map((t) => t.tab);
      /** The session's current tab (short ID), from its own tab list. */
      const current = async () => (await list()).find((t) => t.active)?.tab;
      const othersIntact = async (step) => assert.deepEqual(await others(), othersBefore, `${step}: other tabs neither closed nor navigated`);

      const mcp = await mcpClient(ctx, SESSION);
      try {
        const own = JSON.parse((await mcp.call("browser_open", { url: `${site.origin}/own` })).text).tab;
        await sleep(500);
        assert.equal(await current(), own);

        // 1. Unknown argument names: refused before anything runs.
        for (const [tool, args] of [
          ["browser_tab_select", { tabId: otherA }],
          ["browser_tab_close", { tabId: otherA }],
          ["browser_close", { tabId: otherA }],
          ["browser_snapshot", { tabId: otherA }],
        ]) {
          const r = await mcp.call(tool, args);
          assert.equal(r.isError, true, `${tool} { tabId } is refused`);
          const info = JSON.parse(r.text);
          assert.equal(info.code, "unknown_argument");
          assert.match(info.error, /"tabId" \(expected "tab"\)/, `${tool}: names the argument and the right name`);
          assert.match(info.hint, /`tabId` 应写作 `tab`/);
          assert.equal(await current(), own, `${tool}: the current tab did not move`);
          await othersIntact(`1 ${tool}`);
        }

        // 2. tab select without a tab: refused with tab list as the next step.
        const cliSelect = await cli(SESSION, ["tab", "select"], { allowFailure: true });
        assert.equal(cliSelect.success, false, "CLI tab select without a tab fails");
        assert.match(cliSelect.hint, /tab list/);
        assert.equal(cliSelect.action, "ma-browser tab list");
        const mcpSelect = await mcp.call("browser_tab_select", {});
        assert.equal(mcpSelect.isError, true, "MCP tab select without a tab fails");
        const selectInfo = JSON.parse(mcpSelect.text);
        assert.equal(selectInfo.code, "tab_required");
        assert.match(selectInfo.hint, /tab list/);
        assert.match(selectInfo.hint, /`tab`/);
        assert.equal(selectInfo.action, "ma-browser tab list");
        assert.equal(await current(), own, "2: no default to the first tab");
        await othersIntact("2");

        // 3. The current tab is someone else's (explicitly selected): a close without a tab is refused.
        assert.equal((await cli(SESSION, ["tab", "select", "--id", otherA])).data.tab, otherA);
        const refusals = [
          ["CLI tab close", await cli(SESSION, ["tab", "close"], { allowFailure: true })],
          ["CLI close", await cli(SESSION, ["close"], { allowFailure: true })],
          ["MCP browser_tab_close", JSON.parse((await mcp.call("browser_tab_close", {})).text)],
          ["MCP browser_close", JSON.parse((await mcp.call("browser_close", {})).text)],
        ];
        for (const [what, r] of refusals) {
          assert.equal(r.code, "not_own_tab", `${what}: ${JSON.stringify(r)}`);
          assert.match(r.error, /nothing was closed/, what);
        }
        assert.equal(await current(), otherA, "3: the other tab is still current and open");
        await othersIntact("3");

        // 4. The current tab is the session's own: a close without a tab closes it (CLI, then MCP).
        await cli(SESSION, ["tab", "select", "--id", own]);
        const closed = await cli(SESSION, ["tab", "close"]);
        assert.equal(closed.data.tab, own);
        assert.ok(!(await list()).some((t) => t.tab === own), "4: own tab closed");
        const mcpOwn = JSON.parse((await mcp.call("browser_tab_new", { url: `${site.origin}/own` })).text).tab;
        await sleep(300);
        assert.equal((await mcp.call("browser_tab_close", {})).isError, false, "MCP tab close of its own tab works");
        assert.ok(!(await list()).some((t) => t.tab === mcpOwn), "4: MCP's own tab closed");
        await othersIntact("4");
      } finally {
        await mcp.close();
      }
      for (const id of otherIds) await raw.send("Target.closeTarget", { targetId: id });
    });
  } finally {
    await closeTabsOn(cli, [site.origin]);
    raw.close();
    site.close();
  }
}
