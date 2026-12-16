// Batch 2 item 14: MCP tools do what their names say. No history tool, click
// and fill take a CSS selector, route/unroute are gone (and refuse on the CLI).
import assert from "node:assert/strict";
import { mcpClient, servePages, cliText } from "./lib/helpers.mjs";

const form = `<title>form14</title><input id="name"><button id="go" onclick="window.clicks=(window.clicks||0)+1; document.getElementById('out').textContent=document.getElementById('name').value">Go</button><p id="out"></p>`;

export default async function (ctx) {
  const { check, cli } = ctx;
  const pages = await servePages({ "/form": form });
  try {
    await check("item 14: MCP tool list is honest; click/fill accept selectors; route does not pretend", async () => {
      const mcp = await mcpClient(ctx, "item14-mcp");
      try {
        const tools = (await mcp.client.listTools()).tools;
        const names = tools.map((t) => t.name);
        assert.ok(!names.some((n) => /history/.test(n)), `no history tool: ${names.join(",")}`);
        const net = tools.find((t) => t.name === "browser_network");
        assert.deepEqual(net.inputSchema.properties.networkCommand.enum, ["requests", "clear"], "no route/unroute");
        for (const t of ["browser_click", "browser_hover", "browser_fill", "browser_type"]) {
          assert.ok(tools.find((x) => x.name === t).inputSchema.properties.selector, `${t} takes selector`);
        }

        const tab = JSON.parse((await mcp.call("browser_open", { url: `${pages.origin}/form` })).text).tab;
        await ctx.sleep(500);
        assert.equal((await mcp.call("browser_fill", { selector: "#name", value: "via-value", tab })).isError, false);
        assert.equal((await mcp.call("browser_click", { selector: "#go", tab })).isError, false);
        const state = await cli("item14", ["eval", "[window.clicks, document.getElementById('out').textContent]", "--tab", tab]);
        assert.deepEqual(state.data.result, [1, "via-value"], "selector fill and click happened exactly once");
        assert.equal((await mcp.call("browser_fill", { selector: "#name", text: "via-text", tab })).isError, false);
        assert.equal((await cli("item14", ["eval", "document.getElementById('name').value", "--tab", tab])).data.result, "via-text");
        // Refs as the compact snapshot writes them (@N) work in every tool.
        const snap = (await mcp.call("browser_snapshot", { tab })).text;
        const at = (re) => snap.match(re)?.[1];
        const input = at(/(@\d+) textbox/);
        const button = at(/(@\d+) button "Go"/);
        assert.ok(input && button, snap);
        assert.equal((await mcp.call("browser_fill", { ref: input, value: "live", tab })).isError, false);
        assert.equal((await mcp.call("browser_click", { ref: button, tab })).isError, false);
        assert.equal((await cli("item14", ["eval", "window.clicks", "--tab", tab])).data.result, 2, "@ref click landed once");
        // get reads live state: the typed value, and real HTML.
        assert.match((await mcp.call("browser_get", { attribute: "value", ref: input, tab })).text, /\nlive\n/);
        assert.match((await mcp.call("browser_get", { attribute: "html", ref: button, tab })).text, /<button id="go"/);
        assert.match((await mcp.call("browser_get", { attribute: "text", ref: button, tab })).text, /\nGo\n/);
        // Frame switching never reached snapshot/eval/click: no tool, and the CLI says so.
        assert.ok(!names.includes("browser_frame") && !names.includes("browser_frame_main"));
        const frame = await cli("item14", ["frame", "iframe", "--tab", tab], { allowFailure: true });
        assert.equal(frame.success, false);
        assert.equal(frame.code, "unsupported");
        const miss = await mcp.call("browser_click", { selector: "#nope", tab });
        assert.equal(miss.isError, true);
        assert.equal(JSON.parse(miss.text).code, "not_found");
        await mcp.call("browser_close", { tab });
      } finally {
        await mcp.close();
      }
      // CLI: route/unroute fail instead of printing a rule that does nothing.
      // The session closed its tab above, and a session needs a current tab (item 10).
      await cli("item14", ["open", ctx.origin + "/form"]);
      for (const sub of [["route", "*x*", "--abort"], ["unroute"]]) {
        const r = await cliText(ctx, "item14", ["network", ...sub]);
        assert.notEqual(r.code, 0, `network ${sub[0]} exits non-zero`);
        assert.doesNotMatch(r.stdout, /已添加拦截规则|已移除/);
        assert.match(r.stderr, /not supported/);
      }
    });
  } finally {
    pages.close();
  }
}
