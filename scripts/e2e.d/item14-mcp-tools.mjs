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
        const miss = await mcp.call("browser_click", { selector: "#nope", tab });
        assert.equal(miss.isError, true);
        assert.equal(JSON.parse(miss.text).code, "not_found");
        await mcp.call("browser_close", { tab });
      } finally {
        await mcp.close();
      }
      // CLI: route/unroute fail instead of printing a rule that does nothing.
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
